"""G-code API: list, upload, delete, the file itself, its layer table and toolpath."""
from __future__ import annotations

import contextlib
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from ..models.errors import ModelsError
from ..models.gcode import GcodeInUse, GcodeNotFound
from .models import get_services, save_upload

router = APIRouter()

MAX_UPLOAD = 1024 * 1024 * 1024
GCODE_EXTS = (".gcode", ".gco", ".g", ".gc")


@contextlib.contextmanager
def errors(gcode_id: str = ""):
    try:
        yield
    except GcodeNotFound as exc:
        raise HTTPException(404, f"G-code {gcode_id or exc} not found") from exc
    except GcodeInUse as exc:
        raise HTTPException(409, "this G-code is being printed") from exc
    except ModelsError as exc:
        raise HTTPException(exc.status, str(exc)) from exc


@router.get("/gcode")
async def list_gcode(svc=Depends(get_services)):
    return svc.gcode.list()


@router.post("/gcode/upload")
async def upload_gcode(file: UploadFile = File(...), svc=Depends(get_services)):
    name = file.filename or "upload.gcode"
    if Path(name).suffix.lower() == ".bgcode":
        raise HTTPException(422, "binary G-code (.bgcode) is not supported; export plain G-code")
    if Path(name).suffix.lower() not in GCODE_EXTS:
        raise HTTPException(422, "upload a .gcode file")
    tmp_root = svc.config.data / "tmp"
    tmp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="forge-gup-", dir=tmp_root) as tmp:
        path = Path(tmp) / "upload.gcode"
        await save_upload(file, path, MAX_UPLOAD)
        with open(path, "rb") as f:
            head = f.read(4096)
        if head.startswith(b"GCDE") or b"\x00" in head:
            raise HTTPException(422, "this is not a plain-text G-code file")
        return await svc.gcode.add_file_async(path, name, move=True)


@router.get("/gcode/{gcode_id}")
async def get_gcode(gcode_id: str, svc=Depends(get_services)):
    with errors(gcode_id):
        return svc.gcode.get(gcode_id)


@router.delete("/gcode/{gcode_id}")
async def delete_gcode(gcode_id: str, svc=Depends(get_services)):
    with errors(gcode_id):
        svc.gcode.delete(gcode_id)
    return {"ok": True}


@router.get("/gcode/{gcode_id}/file")
async def gcode_file(gcode_id: str, svc=Depends(get_services)):
    with errors(gcode_id):
        meta = svc.gcode.get(gcode_id)
        path = svc.gcode.path(gcode_id)
    return FileResponse(path, media_type="text/x-gcode", filename=meta.get("name") or f"{gcode_id}.gcode")


@router.get("/gcode/{gcode_id}/layers")
async def gcode_layers(gcode_id: str, svc=Depends(get_services)):
    with errors(gcode_id):
        return svc.gcode.layers(gcode_id)


@router.get("/gcode/{gcode_id}/toolpath.bin")
async def gcode_toolpath(gcode_id: str, svc=Depends(get_services)):
    with errors(gcode_id):
        svc.gcode.get(gcode_id)
        path = svc.gcode.toolpath_path(gcode_id)
    if not path.exists():
        raise HTTPException(404, "toolpath missing")
    return FileResponse(path, media_type="application/octet-stream")
