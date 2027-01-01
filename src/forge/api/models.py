"""Models API: search/import/upload/generate, versions and transforms, parts, slicing, profiles."""
from __future__ import annotations

import asyncio
import contextlib
import re
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

from ..models.errors import ModelsError

router = APIRouter()

MAX_UPLOAD = 256 * 1024 * 1024


def get_services(request: Request) -> Any:
    from forge.app import services  # app.py builds the services; imported lazily
    return services(request)


@contextlib.contextmanager
def errors():
    """Map models-area exceptions to HTTP errors."""
    try:
        yield
    except ModelsError as exc:
        raise HTTPException(exc.status, str(exc)) from exc


class ImportBody(BaseModel):
    source: str | None = None
    id: str | int | None = None
    file_index: int | None = None
    url: str | None = None


class GenerateBody(BaseModel):
    prompt: str | None = None
    engine: str | None = None
    script: str | None = None
    title: str | None = None


class TransformBody(BaseModel):
    ops: list[dict]


class SliceBody(BaseModel):
    profile: str | None = None
    overrides: dict | None = None
    parts: list[str] | None = None


async def save_upload(file: UploadFile, dest: Path, limit: int) -> int:
    size = 0
    with open(dest, "wb") as f:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > limit:
                raise HTTPException(413, f"file too large (limit {limit // (1024 * 1024)} MB)")
            f.write(chunk)
    if not size:
        raise HTTPException(422, "empty file")
    return size


# ---- search and import ---------------------------------------------------------------------------

@router.get("/models/search")
async def search(q: str = Query(..., min_length=1), source: str = "all", limit: int = Query(20, ge=1, le=100),
                 svc=Depends(get_services)):
    with errors():
        return await svc.library.sources.search(q, source, limit)


@router.get("/models/search/{source}/{source_id}")
async def source_detail(source: str, source_id: str, svc=Depends(get_services)):
    with errors():
        return await svc.library.sources.detail(source, source_id)


@router.post("/models/import")
async def import_model(body: ImportBody, svc=Depends(get_services)):
    with errors():
        if body.url:
            return await svc.library.import_url(body.url, body.file_index)
        if body.source and body.id is not None:
            return await svc.library.import_source(body.source, str(body.id), body.file_index)
    raise HTTPException(422, "give {source, id} or {url}")


@router.post("/models/upload")
async def upload_model(file: UploadFile = File(...), svc=Depends(get_services), file_index: int | None = None):
    lib = svc.library
    with tempfile.TemporaryDirectory(prefix="forge-up-", dir=lib.tmp) as tmp:
        path = Path(tmp) / "upload.bin"
        await save_upload(file, path, MAX_UPLOAD)
        with errors():
            return await lib.import_file(path, file.filename or "upload.stl", source="upload", file_index=file_index)


@router.post("/models/generate")
async def generate_model(body: GenerateBody, svc=Depends(get_services)):
    with errors():
        return await svc.library.generate(body.prompt, engine=body.engine, script=body.script, title=body.title)


# ---- library ----------------------------------------------------------------------------------------

@router.get("/models")
async def list_models(svc=Depends(get_services)):
    return await asyncio.to_thread(svc.library.list)


@router.get("/models/{model_id}")
async def get_model(model_id: str, svc=Depends(get_services)):
    with errors():
        return svc.library.get(model_id)


@router.delete("/models/{model_id}")
async def delete_model(model_id: str, svc=Depends(get_services)):
    with errors():
        await svc.library.delete(model_id)
    return {"ok": True}


@router.get("/models/{model_id}/glb")
async def model_glb(model_id: str, svc=Depends(get_services)):
    with errors():
        path = await asyncio.to_thread(svc.library.glb_path, model_id)
    return FileResponse(path, media_type="model/gltf-binary", filename=f"{model_id}.glb")


@router.get("/models/{model_id}/stl")
async def model_stl(model_id: str, svc=Depends(get_services)):
    with errors():
        meta = svc.library.get(model_id)
        path = await asyncio.to_thread(svc.library.stl_path, model_id)
    return FileResponse(path, media_type="model/stl", filename=f"{_safe(meta.get('title')) or model_id}.stl")


@router.get("/models/{model_id}/thumb.png")
async def model_thumb(model_id: str, svc=Depends(get_services)):
    with errors():
        path = await asyncio.to_thread(svc.library.thumb_path, model_id)
    return FileResponse(path, media_type="image/png")


@router.post("/models/{model_id}/transform")
async def transform_model(model_id: str, body: TransformBody, svc=Depends(get_services)):
    with errors():
        return await svc.library.transform(model_id, body.ops)


@router.post("/models/{model_id}/undo")
async def undo_model(model_id: str, svc=Depends(get_services)):
    with errors():
        return await svc.library.undo(model_id)


@router.get("/models/{model_id}/analysis")
async def model_analysis(model_id: str, svc=Depends(get_services)):
    with errors():
        return await svc.library.analysis(model_id)


@router.post("/models/{model_id}/parts/explain", status_code=202)
async def explain_parts(model_id: str, svc=Depends(get_services)):
    with errors():
        svc.library.get(model_id)
    svc.library.spawn(svc.library.explain_parts(model_id))
    return {"accepted": True, "model_id": model_id}


@router.post("/models/{model_id}/slice")
async def slice_model(model_id: str, body: SliceBody | None = None, wait: bool = False, svc=Depends(get_services)):
    body = body or SliceBody()
    with errors():
        if wait:
            return await svc.slicer.slice(model_id, body.profile, body.overrides, body.parts)
        svc.slicer.check(model_id, body.profile, body.overrides, body.parts)
    svc.slicer.start_slice(model_id, body.profile, body.overrides, body.parts)
    return JSONResponse({"accepted": True, "model_id": model_id, "profile": body.profile}, status_code=202)


@router.get("/profiles")
async def profiles(svc=Depends(get_services)):
    return await asyncio.to_thread(svc.slicer.profiles)


def _safe(name: str | None) -> str:
    return re.sub(r"[^\w .()-]+", "_", name or "").strip()[:80]
