"""Print projects API: a multi-file model planned and tracked item by item (see forge.projects)."""
from __future__ import annotations

import contextlib
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from ..models.errors import ModelsError

router = APIRouter()


def get_services(request: Request) -> Any:
    from forge.app import services  # app.py builds the services; imported lazily
    return services(request)


def get_projects(svc=Depends(get_services)) -> Any:
    projects = getattr(svc, "projects", None)
    if projects is None:
        raise HTTPException(503, "projects are not available")
    return projects


@contextlib.contextmanager
def errors():
    try:
        yield
    except ModelsError as exc:
        raise HTTPException(exc.status, str(exc)) from exc


class CreateBody(BaseModel):
    source: str | None = None
    id: str | int | None = None
    files: list[int | str] | str | None = None
    quantity: dict[str, int] | None = None
    title: str | None = None
    notes: str | None = None
    model_ids: list[str] | None = None


class ItemPatch(BaseModel):
    status: str | None = None
    quantity: int | None = None
    note: str | None = None
    done_count: int | None = None


@router.get("/projects")
async def list_projects(projects=Depends(get_projects)):
    return projects.list()


@router.post("/projects")
async def create_project(body: CreateBody, wait: bool = False, projects=Depends(get_projects)):
    """{source, id, files?: [index | name] | "all", quantity?: {name: n}} imports every chosen file
    (in the background unless ?wait=1); {title, model_ids} uses models already in the library."""
    with errors():
        if body.model_ids:
            return await projects.create_from_library(body.model_ids, body.title, body.notes or "", body.quantity)
        if body.source and body.id is not None:
            return await projects.create_from_source(body.source, str(body.id), body.files, body.quantity,
                                                     body.title, body.notes or "", wait=wait)
    raise HTTPException(422, "give {source, id, files?} or {title, model_ids}")


@router.get("/projects/{project_id}")
async def get_project(project_id: str, projects=Depends(get_projects)):
    with errors():
        return projects.get(project_id)


@router.patch("/projects/{project_id}/items/{n}")
async def update_item(project_id: str, n: int, body: ItemPatch, projects=Depends(get_projects)):
    with errors():
        return projects.update_item(project_id, n, body.model_dump(exclude_none=True))


@router.delete("/projects/{project_id}")
async def delete_project(project_id: str, projects=Depends(get_projects)):
    """Forgets the project; its models stay in the library."""
    with errors():
        projects.delete(project_id)
    return {"ok": True}
