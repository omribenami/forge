// Procedural mock assets for the HUD dev server: multi-part GLB models (mm, Z up, one node per
// part named p0..pN, like the real backend) and a sliced-looking toolpath.bin + layers.
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// ---------------------------------------------------------------- geometry helpers

function prep(geo) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  g.deleteAttribute('uv');
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  return g;
}

function merge(list) {
  return mergeGeometries(list.map(prep), false);
}

/** Gear outline points. internal=true gives a ring-gear hole (teeth pointing inward). */
function gearPoints(teeth, module, internal = false) {
  const rp = (module * teeth) / 2;
  const ra = internal ? rp - module : rp + module;
  const rr = internal ? rp + 1.25 * module : rp - 1.25 * module;
  const step = (Math.PI * 2) / teeth;
  const prof = [[rr, 0], [rr, 0.12], [rr, 0.24], [(rr + ra) / 2 + (ra - rr) * 0.12, 0.31], [ra, 0.38],
    [ra, 0.5], [ra, 0.62], [(rr + ra) / 2 + (ra - rr) * 0.12, 0.69], [rr, 0.76], [rr, 0.88]];
  const pts = [];
  for (let i = 0; i < teeth; i++) {
    for (const [r, f] of prof) {
      const a = (i + f) * step;
      pts.push(new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r));
    }
  }
  return pts;
}

function circlePath(r, cx = 0, cy = 0, seg = 48, hole = true) {
  const p = new THREE.Path();
  for (let i = 0; i <= seg; i++) {
    const a = (hole ? -1 : 1) * (i / seg) * Math.PI * 2;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) p.moveTo(x, y); else p.lineTo(x, y);
  }
  return p;
}

function circleShape(r, seg = 64) {
  const s = new THREE.Shape();
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    if (i === 0) s.moveTo(Math.cos(a) * r, Math.sin(a) * r); else s.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  return s;
}

function extrude(shape, z0, h) {
  const g = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false, curveSegments: 24 });
  g.translate(0, 0, z0);
  return g;
}

function gear(teeth, module, z0, h, boreR, x = 0, y = 0, spokesHoles = 0) {
  const s = new THREE.Shape(gearPoints(teeth, module));
  if (boreR) s.holes.push(circlePath(boreR));
  if (spokesHoles) {
    const rp = (module * teeth) / 2;
    const rr = (rp - 1.25 * module + boreR) / 2;
    for (let i = 0; i < spokesHoles; i++) {
      const a = (i / spokesHoles) * Math.PI * 2;
      s.holes.push(circlePath((rp - boreR) * 0.18, Math.cos(a) * rr, Math.sin(a) * rr, 24));
    }
  }
  const g = extrude(s, z0, h);
  g.translate(x, y, 0);
  return g;
}

function cylZ(r, z0, h, x = 0, y = 0, seg = 40) {
  const g = new THREE.CylinderGeometry(r, r, h, seg);
  g.rotateX(Math.PI / 2);
  g.translate(x, y, z0 + h / 2);
  return g;
}

function boxAt(sx, sy, sz, x, y, z0) {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  g.translate(x, y, z0 + sz / 2);
  return g;
}

function meshVolumeCm3(geo) {
  const p = geo.getAttribute('position');
  let v = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i < p.count; i += 3) {
    a.fromBufferAttribute(p, i); b.fromBufferAttribute(p, i + 1); c.fromBufferAttribute(p, i + 2);
    v += a.dot(b.clone().cross(c)) / 6;
  }
  return Math.abs(v) / 1000;
}

// ---------------------------------------------------------------- GLB writer

/** parts: [{id, geometry}] → GLB ArrayBuffer (root node "world" with one child node per part). */
export function writeGLB(parts) {
  const json = {
    asset: { version: '2.0', generator: 'forge-hud-mock' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'world', children: [] }],
    meshes: [], accessors: [], bufferViews: [], buffers: [],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.7, 0.75, 0.8, 1], metallicFactor: 0.1, roughnessFactor: 0.6 } }],
  };
  const chunks = [];
  let offset = 0;
  const addView = (arr, target) => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = (4 - (bytes.byteLength % 4)) % 4;
    json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target });
    chunks.push(bytes);
    if (pad) chunks.push(new Uint8Array(pad));
    offset += bytes.byteLength + pad;
    return json.bufferViews.length - 1;
  };
  for (const part of parts) {
    const g = part.geometry;
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    const posArr = new Float32Array(pos.array);
    const norArr = new Float32Array(nor.array);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < posArr.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], posArr[i + k]);
        max[k] = Math.max(max[k], posArr[i + k]);
      }
    }
    const pv = addView(posArr, 34962);
    json.accessors.push({ bufferView: pv, componentType: 5126, count: pos.count, type: 'VEC3', min, max });
    const pa = json.accessors.length - 1;
    const nv = addView(norArr, 34962);
    json.accessors.push({ bufferView: nv, componentType: 5126, count: nor.count, type: 'VEC3' });
    const na = json.accessors.length - 1;
    json.meshes.push({ name: part.id, primitives: [{ attributes: { POSITION: pa, NORMAL: na }, material: 0 }] });
    json.nodes.push({ name: part.id, mesh: json.meshes.length - 1 });
    json.nodes[0].children.push(json.nodes.length - 1);
  }
  json.buffers.push({ byteLength: offset });
  let jsonText = JSON.stringify(json);
  while (Buffer.byteLength(jsonText) % 4) jsonText += ' ';
  const jsonBytes = Buffer.from(jsonText);
  const bin = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  const total = 12 + 8 + jsonBytes.length + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBytes.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBytes.copy(out, 20);
  const o = 20 + jsonBytes.length;
  out.writeUInt32LE(bin.length, o);
  out.writeUInt32LE(0x004e4942, o + 4);
  bin.copy(out, o + 8);
  return out;
}

function partRecord(id, geo, info) {
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const c = bb.getCenter(new THREE.Vector3());
  const ex = new THREE.Vector3(...info.explode).normalize();
  return {
    id,
    name: info.name,
    description: info.description,
    function: info.function,
    print_notes: info.print_notes,
    color: info.color,
    bbox_mm: { min: bb.min.toArray().map(r2), max: bb.max.toArray().map(r2) },
    centroid: c.toArray().map(r2),
    volume_cm3: r2(meshVolumeCm3(geo)),
    explode: ex.toArray().map((v) => Math.round(v * 1000) / 1000),
  };
}
const r2 = (v) => Math.round(v * 100) / 100;

// ---------------------------------------------------------------- models

export function planetaryGearbox() {
  const m = 1.5;
  const planetR = (m * 12) / 2 + (m * 12) / 2; // sun rp + planet rp = 18
  const defs = [];

  // p0 housing: floor + ring gear wall + 4 mounting ears
  {
    const floor = circleShape(34); floor.holes.push(circlePath(5));
    const ring = circleShape(34); ring.holes.push(new THREE.Path(gearPoints(36, m, true).reverse()));
    const ears = [];
    for (let i = 0; i < 4; i++) {
      const a = Math.PI / 4 + (i * Math.PI) / 2;
      const ear = circleShape(6, 32); ear.holes.push(circlePath(2.2, 0, 0, 24));
      const g = extrude(ear, 0, 3);
      g.translate(Math.cos(a) * 38, Math.sin(a) * 38, 0);
      ears.push(g, boxAt(10, 10, 3, Math.cos(a) * 33, Math.sin(a) * 33, 0));
    }
    defs.push(['p0', merge([extrude(floor, 0, 3), extrude(ring, 3, 16), ...ears]), {
      name: 'Housing', function: 'Ring gear + structural shell',
      description: 'Fixed outer shell. Its 36 internal teeth form the ring gear the planets roll against; the four ears bolt the gearbox to the frame.',
      print_notes: 'Print upright, no supports. 4 walls for the teeth; 25% gyroid infill.',
      color: '#5aa9ff', explode: [0, 0, -1],
    }]);
  }
  // p1 sun gear
  defs.push(['p1', gear(12, m, 4, 10, 2.6), {
    name: 'Sun gear', function: 'Input stage — driven by the motor shaft',
    description: '12-tooth central gear keyed to the input shaft. Drives the three planets; ratio 1:4 overall (36/12 + 1).',
    print_notes: 'PETG or nylon for wear. 0.12 mm layers for clean tooth flanks.',
    color: '#ffb347', explode: [0, 0, 1],
  }]);
  // p2 input shaft
  defs.push(['p2', merge([cylZ(2.5, -14, 28), boxAt(1.2, 5.6, 8, 2.2, 0, 5), cylZ(6, -14, 2.5, 0, 0, 6)]), {
    name: 'Input shaft', function: 'Couples the motor to the sun gear',
    description: '5 mm shaft with a flat key that locks the sun gear; the hex collar seats in the motor coupler.',
    print_notes: 'Print lying down for strength along the axis, or use a steel 5 mm rod.',
    color: '#c0c8d8', explode: [0, 0, -1],
  }]);
  // p3..p5 planets
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + Math.PI / 6;
    const x = Math.cos(a) * planetR, y = Math.sin(a) * planetR;
    defs.push([`p${3 + i}`, gear(12, m, 4, 10, 2.05, x, y), {
      name: `Planet gear ${String.fromCharCode(65 + i)}`, function: 'Transfers torque from sun to carrier',
      description: 'One of three identical 12-tooth planets. Each spins on a carrier pin while orbiting the sun inside the ring gear.',
      print_notes: 'Print all three in one batch; ream the bore to 4 mm.',
      color: ['#7cf2c9', '#7cf2c9', '#7cf2c9'][i], explode: [Math.cos(a), Math.sin(a), 0.25],
    }]);
  }
  // p6 carrier: plate + 3 pins + hub
  {
    const plate = circleShape(24);
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2 + Math.PI / 6 + Math.PI / 3;
      plate.holes.push(circlePath(3.2, Math.cos(a) * 15, Math.sin(a) * 15, 24));
    }
    const pins = [];
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2 + Math.PI / 6;
      pins.push(cylZ(1.9, 4, 10.5, Math.cos(a) * planetR, Math.sin(a) * planetR, 20));
    }
    defs.push(['p6', merge([extrude(plate, 14.5, 3.5), ...pins, cylZ(7, 18, 4)]), {
      name: 'Planet carrier', function: 'Output stage — collects the planets\' orbit',
      description: 'Holds the planet pins. As the planets orbit, the carrier turns 4x slower than the sun with 4x the torque.',
      print_notes: 'Pins carry the load: 100% infill around them (modifier mesh) or use 4 mm steel dowels.',
      color: '#b48cff', explode: [0, 0, 1],
    }]);
  }
  // p7 cover with bolt holes
  {
    const cover = circleShape(34); cover.holes.push(circlePath(7.6));
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      cover.holes.push(circlePath(1.7, Math.cos(a) * 30.5, Math.sin(a) * 30.5, 16));
    }
    defs.push(['p7', extrude(cover, 19, 3), {
      name: 'Cover plate', function: 'Closes the housing, retains the carrier',
      description: 'Bolts onto the housing rim and keeps the carrier axially in place. The centre bore is the carrier hub bearing surface.',
      print_notes: 'Flat side down; ironing on the top surface for a clean finish.',
      color: '#5aa9ff', explode: [0, 0, 1],
    }]);
  }
  // p8 bolts
  {
    const bolts = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const x = Math.cos(a) * 30.5, y = Math.sin(a) * 30.5;
      bolts.push(cylZ(1.5, 13, 9, x, y, 12), cylZ(2.8, 22, 2.2, x, y, 6));
    }
    defs.push(['p8', merge(bolts), {
      name: 'M3 bolts ×6', function: 'Fasten the cover to the housing',
      description: 'Six M3×10 socket screws threading into heat-set inserts in the housing rim.',
      print_notes: 'Not printed — use M3×10 steel screws and M3 heat-set inserts.',
      color: '#e8eef8', explode: [0, 0, 1],
    }]);
  }
  // p9 output shaft
  defs.push(['p9', merge([cylZ(4, 22, 20), boxAt(2, 8.4, 12, 3.4, 0, 28), cylZ(6.5, 22, 2)]), {
    name: 'Output shaft', function: 'Delivers the reduced-speed torque',
    description: '8 mm keyed output, press-fit into the carrier hub. 4:1 reduction relative to the input shaft.',
    print_notes: 'Print vertically with a 5 mm brim, or machine from aluminium for heavy loads.',
    color: '#ff7a8a', explode: [0, 0, 1],
  }]);

  const parts = defs.map(([id, geo, info]) => ({ id, geometry: geo, record: partRecord(id, geo, info) }));
  return finishModel(parts);
}

export function bitHolder() {
  const body = new THREE.Shape();
  const W = 96, D = 30, R = 6;
  body.moveTo(-W / 2 + R, -D / 2); body.lineTo(W / 2 - R, -D / 2);
  body.absarc(W / 2 - R, -D / 2 + R, R, -Math.PI / 2, 0); body.lineTo(W / 2, D / 2 - R);
  body.absarc(W / 2 - R, D / 2 - R, R, 0, Math.PI / 2); body.lineTo(-W / 2 + R, D / 2);
  body.absarc(-W / 2 + R, D / 2 - R, R, Math.PI / 2, Math.PI); body.lineTo(-W / 2, -D / 2 + R);
  body.absarc(-W / 2 + R, -D / 2 + R, R, Math.PI, Math.PI * 1.5);
  const top = body.clone();
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 7; c++) {
      const hx = -36 + c * 12, hy = r === 0 ? -6 : 6;
      const hp = new THREE.Path();
      for (let k = 0; k <= 6; k++) {
        const a = -(k / 6) * Math.PI * 2 + Math.PI / 6;
        if (k === 0) hp.moveTo(hx + Math.cos(a) * 3.8, hy + Math.sin(a) * 3.8); else hp.lineTo(hx + Math.cos(a) * 3.8, hy + Math.sin(a) * 3.8);
      }
      top.holes.push(hp);
    }
  }
  const bodyGeo = merge([extrude(body, 0, 4), extrude(top, 4, 14)]);
  const magnets = merge([cylZ(5, -3.2, 3, -30, 0, 32), cylZ(5, -3.2, 3, 30, 0, 32)]);
  const parts = [
    { id: 'p0', geometry: bodyGeo, record: partRecord('p0', bodyGeo, {
      name: 'Holder body', function: 'Holds 14 hex bits upright',
      description: 'Rounded block with 14 hex sockets (6.35 mm bits + 0.25 mm clearance).',
      print_notes: 'No supports. 0.2 mm layers; 3 walls so the sockets stay crisp.',
      color: '#5aa9ff', explode: [0, 0, 1] }) },
    { id: 'p1', geometry: magnets, record: partRecord('p1', magnets, {
      name: 'Magnets ×2', function: 'Stick the holder to the tool wall',
      description: '10×3 mm neodymium disc magnets glued into the base pockets.',
      print_notes: 'Not printed. Pause at layer 16 to drop them in, or glue afterwards.',
      color: '#c0c8d8', explode: [0, 0, -1] }) },
  ];
  return finishModel(parts);
}

export function knob(ridges = 18) {
  const m = 1.2;
  const grip = new THREE.Shape(gearPoints(ridges, m * 1.6)); grip.holes.push(circlePath(3.1, 0, 0, 32));
  const bodyGeo = merge([extrude(grip, 0, 16)]);
  const cap = merge([cylZ(13, 16, 2.4, 0, 0, 64), cylZ(1.2, 18.2, 1, 9.5, 0, 12)]);
  const parts = [
    { id: 'p0', geometry: bodyGeo, record: partRecord('p0', bodyGeo, {
      name: 'Grip body', function: 'Knurled grip that turns the shaft',
      description: `${ridges} rounded ridges for grip; D-bore for a 6 mm potentiometer shaft.`,
      print_notes: 'Print upright; 0.16 mm layers for smooth ridges.',
      color: '#5aa9ff', explode: [0, 0, -1] }) },
    { id: 'p1', geometry: cap, record: partRecord('p1', cap, {
      name: 'Indicator cap', function: 'Shows the knob position',
      description: 'Press-fit top cap with a raised pointer dot.',
      print_notes: 'Print in a contrasting colour.',
      color: '#ffb347', explode: [0, 0, 1] }) },
  ];
  return finishModel(parts);
}

function finishModel(parts) {
  const bb = new THREE.Box3();
  let tris = 0, vol = 0;
  for (const p of parts) {
    p.geometry.computeBoundingBox();
    bb.union(p.geometry.boundingBox);
    tris += p.geometry.getAttribute('position').count / 3;
    vol += p.record.volume_cm3;
  }
  const size = bb.getSize(new THREE.Vector3());
  return {
    glb: writeGLB(parts),
    parts: parts.map((p) => p.record),
    bbox: { x: r2(size.x), y: r2(size.y), z: r2(size.z) },
    triangles: tris,
    volume_cm3: r2(vol),
  };
}

// ---------------------------------------------------------------- toolpath

/** A sliced-looking spur gear: walls, holes, infill, solid layers, skirt. Returns {bin, layers, meta}. */
export function gearToolpath() {
  const cx = 117.5, cy = 117.5;
  const teeth = 24, m = 2.5;
  const rp = (m * teeth) / 2, rr = rp - 1.25 * m;
  const boreR = 8, holeR = 4.6, holeRing = 18.5, holes = 6;
  const lh = 0.2, nLayers = 60, ew = 0.45;
  const segs = [];
  const layers = [];
  let line = 40;
  const loop = (pts, z, type) => {
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      segs.push(a[0], a[1], z, b[0], b[1], z, type);
    }
  };
  const circle = (r, x, y, n) => Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return [x + Math.cos(a) * r, y + Math.sin(a) * r];
  });
  const gearOutline = (inset) => gearPoints(teeth, m).map((v) => {
    const r = v.length();
    const k = (r - inset) / r;
    return [cx + v.x * k, cy + v.y * k];
  });
  // holes: [x, y, r] — infill must stay out of these (grown by the wall width)
  const holeList = [[cx, cy, boreR]];
  for (let i = 0; i < holes; i++) {
    const a = (i / holes) * Math.PI * 2;
    holeList.push([cx + Math.cos(a) * holeRing, cy + Math.sin(a) * holeRing, holeR]);
  }
  const infillLines = (z, spacing, angle, type) => {
    const outerR = rr - ew * 2.2;
    const dir = [Math.cos(angle), Math.sin(angle)], nrm = [-dir[1], dir[0]];
    let flip = false;
    for (let d = -outerR; d <= outerR; d += spacing) {
      const half = Math.sqrt(Math.max(0, outerR * outerR - d * d));
      // interval along the line inside the outer circle, minus holes
      let ivs = [[-half, half]];
      for (const [hx, hy, hr] of holeList) {
        const ox = hx - cx, oy = hy - cy;
        const dn = ox * nrm[0] + oy * nrm[1];
        const R = hr + ew * 2.2;
        if (Math.abs(dn - d) >= R) continue;
        const t0 = ox * dir[0] + oy * dir[1];
        const w = Math.sqrt(R * R - (dn - d) * (dn - d));
        const cut = [t0 - w, t0 + w];
        ivs = ivs.flatMap(([a, b]) => {
          if (cut[1] <= a || cut[0] >= b) return [[a, b]];
          const out = [];
          if (cut[0] > a) out.push([a, cut[0]]);
          if (cut[1] < b) out.push([cut[1], b]);
          return out;
        });
      }
      if (flip) ivs.reverse();
      for (const [a0, b0] of ivs) {
        if (b0 - a0 < 0.6) continue;
        const [a, b] = flip ? [b0, a0] : [a0, b0];
        const px = cx + nrm[0] * d, py = cy + nrm[1] * d;
        segs.push(px + dir[0] * a, py + dir[1] * a, z, px + dir[0] * b, py + dir[1] * b, z, type);
      }
      flip = !flip;
    }
  };
  for (let L = 0; L < nLayers; L++) {
    const z = Math.round((lh * (L + 1)) * 1000) / 1000;
    const segStart = segs.length / 7;
    if (L === 0) {
      loop(circle(rp + 9, cx, cy, 120), z, 7);
      loop(circle(rp + 9.45, cx, cy, 120), z, 7);
    }
    loop(gearOutline(ew * 1.5), z, 2);
    loop(gearOutline(ew * 0.5), z, 1);
    for (const [hx, hy, hr] of holeList) {
      loop(circle(hr + ew * 1.5, hx, hy, hr > 6 ? 64 : 40), z, 2);
      loop(circle(hr + ew * 0.5, hx, hy, hr > 6 ? 64 : 40), z, 1);
    }
    const ang = (L % 2 ? -1 : 1) * Math.PI / 4;
    if (L < 3) infillLines(z, ew, ang, 4);
    else if (L >= nLayers - 1) infillLines(z, ew, ang, 5);
    else if (L >= nLayers - 4) infillLines(z, ew, ang, 4);
    else infillLines(z, 2.4, ang, L % 7 === 3 ? 8 : 3);
    const segCount = segs.length / 7 - segStart;
    layers.push({ z, line_start: line, line_end: line + segCount + 6, seg_start: segStart, seg_count: segCount });
    line += segCount + 8;
  }
  const bin = Buffer.from(new Float32Array(segs).buffer);
  let fil = 0;
  for (let i = 0; i < segs.length; i += 7) fil += Math.hypot(segs[i + 3] - segs[i], segs[i + 4] - segs[i + 1]) * 0.033;
  const R = rp + 9.45 + m;
  return {
    bin, layers,
    meta: {
      line_count: line + 20, layer_count: nLayers, max_z: layers[layers.length - 1].z,
      bbox: { min: [r2(cx - R), r2(cy - R), 0.2], max: [r2(cx + R), r2(cy + R), layers[layers.length - 1].z] },
      filament_mm: r2(fil), filament_g: r2(fil * 0.00298), size_bytes: (line + 20) * 31,
      segments: segs.length / 7,
    },
  };
}
