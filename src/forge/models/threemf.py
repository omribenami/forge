"""Minimal 3MF reader/writer (stdlib only, no lxml).

Reads every build item as one named body, resolving components, item/component transforms and
the production extension (`p:path`, used by Bambu Studio / OrcaSlicer files that keep meshes in
3D/Objects/*.model). Mesh blocks are parsed with regexes into numpy, which is ~10x faster than
walking millions of XML elements.
"""
from __future__ import annotations

import io
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from xml.sax.saxutils import quoteattr

import numpy as np

CORE_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD_NS = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"

_BLOCK = re.compile(rb"<((?:[\w.-]+:)?)(vertices|triangles)\b[^>]*?(?:/>|>(.*?)</\1\2\s*>)", re.S)
_VATTR = re.compile(rb"\b([xyz])\s*=\s*[\"']([^\"']+)[\"']")
_TATTR = re.compile(rb"\b(v[123])\s*=\s*[\"']([^\"']+)[\"']")
_UNITS = {"micron": 0.001, "millimeter": 1.0, "centimeter": 10.0, "inch": 25.4, "foot": 304.8, "meter": 1000.0}


class ThreeMFError(ValueError):
    pass


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _matrix(attr: str | None, scale: float = 1.0) -> np.ndarray:
    """3MF transform (row-vector 4x3, 12 numbers) -> 4x4 column-vector matrix; the translation is
    converted from the file's unit to millimetres."""
    m = np.eye(4)
    if not attr:
        return m
    vals = [float(v) for v in attr.split()]
    if len(vals) != 12:
        raise ThreeMFError(f"bad transform {attr!r}")
    a = np.array(vals).reshape(4, 3)
    m[:3, :3] = a[:3].T
    m[:3, 3] = a[3] * scale
    return m


def _parse_values(block: bytes, attr_re: re.Pattern, names: tuple[bytes, ...], dtype) -> np.ndarray:
    pairs = attr_re.findall(block)
    if not pairs:
        return np.zeros((0, 3), dtype=dtype)
    keys = np.array([p[0] for p in pairs])
    vals = np.array([p[1] for p in pairs]).astype(np.float64)
    if len(keys) % 3 == 0 and (keys[0::3] == names[0]).all() and (keys[1::3] == names[1]).all() \
            and (keys[2::3] == names[2]).all():
        return vals.reshape(-1, 3).astype(dtype)
    # attributes in an unusual order: place each by name
    n = int((keys == names[0]).sum())
    out = np.zeros((n, 3), dtype=np.float64)
    for col, name in enumerate(names):
        sel = vals[keys == name]
        if len(sel) != n:
            raise ThreeMFError("vertex/triangle attributes are incomplete")
        out[:, col] = sel
    return out.astype(dtype)


class _ModelFile:
    def __init__(self, xml: bytes):
        self.blocks: list[bytes] = []

        def stash(m: re.Match) -> bytes:
            self.blocks.append(m.group(3) or b"")
            return b"<%s%s ref=\"%d\"/>" % (m.group(1), m.group(2), len(self.blocks) - 1)

        skeleton = _BLOCK.sub(stash, xml)
        try:
            self.root = ET.fromstring(skeleton)
        except ET.ParseError as exc:
            raise ThreeMFError(f"invalid 3MF XML: {exc}") from exc
        self.scale = _UNITS.get(self.root.get("unit", "millimeter"), 1.0)
        self.objects = {}
        for res in self.root:
            if _local(res.tag) != "resources":
                continue
            for obj in res:
                if _local(obj.tag) == "object":
                    self.objects[obj.get("id")] = obj

    def mesh(self, obj) -> tuple[np.ndarray, np.ndarray] | None:
        for child in obj:
            if _local(child.tag) != "mesh":
                continue
            verts = faces = None
            for part in child:
                tag, ref = _local(part.tag), part.get("ref")
                if ref is None:
                    continue
                block = self.blocks[int(ref)]
                if tag == "vertices":
                    verts = _parse_values(block, _VATTR, (b"x", b"y", b"z"), np.float64) * self.scale
                elif tag == "triangles":
                    faces = _parse_values(block, _TATTR, (b"v1", b"v2", b"v3"), np.int64)
            if verts is None or faces is None or not len(faces):
                return None
            if faces.min() < 0 or faces.max() >= len(verts):
                raise ThreeMFError("triangle index out of range")
            return verts, faces
        return None


def read_3mf(src: bytes | str | Path) -> list[tuple[str, np.ndarray, np.ndarray]]:
    """-> [(name, vertices (n,3) mm, faces (m,3))], one entry per build item."""
    data = Path(src).read_bytes() if isinstance(src, (str, Path)) else src
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise ThreeMFError("not a 3MF (zip) file") from exc
    names = {n.lower().lstrip("/"): n for n in zf.namelist()}
    root_name = None
    if "_rels/.rels" in names:
        rels = zf.read(names["_rels/.rels"]).decode("utf-8", "replace")
        m = re.search(r'Target="([^"]+)"[^>]*Type="[^"]*3dmodel"|Type="[^"]*3dmodel"[^>]*Target="([^"]+)"', rels)
        if m:
            root_name = (m.group(1) or m.group(2)).lstrip("/").lower()
    if root_name not in names:
        root_name = next((k for k in names if k.endswith(".model") and k.startswith("3d/3dmodel")), None) \
            or next((k for k in names if k.endswith(".model")), None)
    if root_name is None:
        raise ThreeMFError("3MF has no 3D model part")

    cache: dict[str, _ModelFile] = {}

    def model_file(path: str) -> _ModelFile:
        key = path.lstrip("/").lower()
        if key not in cache:
            if key not in names:
                raise ThreeMFError(f"3MF references missing part {path}")
            info = zf.getinfo(names[key])
            if info.file_size > 1_500_000_000:
                raise ThreeMFError("3MF model part is too large")
            cache[key] = _ModelFile(zf.read(info))
        return cache[key]

    bodies: list[tuple[str, np.ndarray, np.ndarray]] = []

    def collect(mf: _ModelFile, obj_id: str, matrix: np.ndarray, out_v: list, out_f: list, depth: int) -> str:
        if depth > 16:
            raise ThreeMFError("3MF component nesting too deep")
        obj = mf.objects.get(obj_id)
        if obj is None:
            raise ThreeMFError(f"3MF references missing object {obj_id}")
        mesh = mf.mesh(obj)
        if mesh is not None:
            v, f = mesh
            v = v @ matrix[:3, :3].T + matrix[:3, 3]
            offset = sum(len(x) for x in out_v)
            out_v.append(v)
            out_f.append(f + offset)
        for child in obj:
            if _local(child.tag) != "components":
                continue
            for comp in child:
                if _local(comp.tag) != "component":
                    continue
                path = comp.get(f"{{{PROD_NS}}}path")
                sub = model_file(path) if path else mf
                collect(sub, comp.get("objectid"), matrix @ _matrix(comp.get("transform"), mf.scale), out_v, out_f,
                        depth + 1)
        return obj.get("name") or ""

    root = model_file(root_name)
    items = []
    for el in root.root:
        if _local(el.tag) == "build":
            items = [(i.get("objectid"), i.get("transform"), i.get(f"{{{PROD_NS}}}path"))
                     for i in el if _local(i.tag) == "item"]
    if not items:  # no build section: every object that is not a component of another
        used = {c.get("objectid") for o in root.objects.values() for comps in o
                if _local(comps.tag) == "components" for c in comps}
        items = [(oid, None, None) for oid in root.objects if oid not in used]
    for n, (oid, transform, path) in enumerate(items):
        mf = model_file(path) if path else root
        verts: list = []
        faces: list = []
        name = collect(mf, oid, _matrix(transform, root.scale), verts, faces, 0)
        if verts:
            bodies.append((name or f"Object {n + 1}", np.concatenate(verts), np.concatenate(faces)))
    if not bodies:
        raise ThreeMFError("3MF contains no meshes")
    return bodies


_CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
    '</Types>'
)
_RELS = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" '
    'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
    '</Relationships>'
)


def write_3mf(bodies: list[tuple[str, np.ndarray, np.ndarray]], dst: str | Path) -> None:
    """One object + build item per body; coordinates in millimetres."""
    out = io.StringIO()
    out.write('<?xml version="1.0" encoding="UTF-8"?>\n')
    out.write(f'<model unit="millimeter" xml:lang="en-US" xmlns="{CORE_NS}">\n<resources>\n')
    for i, (name, verts, faces) in enumerate(bodies, 1):
        out.write(f'<object id="{i}" type="model" name={quoteattr(str(name))}><mesh><vertices>\n')
        out.write("".join(f'<vertex x="{x:.6g}" y="{y:.6g}" z="{z:.6g}"/>\n'
                          for x, y, z in np.asarray(verts, dtype=np.float64).tolist()))
        out.write("</vertices><triangles>\n")
        out.write("".join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>\n'
                          for a, b, c in np.asarray(faces, dtype=np.int64).tolist()))
        out.write("</triangles></mesh></object>\n")
    out.write("</resources>\n<build>\n")
    out.write("".join(f'<item objectid="{i}"/>\n' for i in range(1, len(bodies) + 1)))
    out.write("</build>\n</model>\n")
    tmp = Path(str(dst) + ".tmp")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as zf:
        zf.writestr("[Content_Types].xml", _CONTENT_TYPES)
        zf.writestr("_rels/.rels", _RELS)
        zf.writestr("3D/3dmodel.model", out.getvalue())
    tmp.replace(dst)
