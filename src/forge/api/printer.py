"""Printer control and print jobs (mounted under /api). Refusals come back as PrinterError, which
the app turns into {"detail": ...} with the error's HTTP status (409 busy/offline, 400 bad value,
404 unknown G-code)."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from ..app import services

router = APIRouter(tags=["printer"])


class ConnectBody(BaseModel):
    port: str | None = None
    baud: int | None = None


class GcodeBody(BaseModel):
    lines: list[str] = Field(min_length=1, max_length=1000)


class HomeBody(BaseModel):
    axes: str = "XYZ"


class JogBody(BaseModel):
    x: float | None = None
    y: float | None = None
    z: float | None = None
    feed: float | None = None


class TemperatureBody(BaseModel):
    hotend: float | None = None
    bed: float | None = None


class PercentBody(BaseModel):
    percent: float


class BabystepBody(BaseModel):
    z_mm: float


class JobBody(BaseModel):
    gcode_id: str = Field(min_length=1)


class ReasonBody(BaseModel):
    reason: str | None = Field(default=None, max_length=300)


@router.get("/printer")
async def printer_state(request: Request) -> dict[str, Any]:
    return services(request).printer.state()


@router.post("/printer/connect")
async def printer_connect(request: Request, body: ConnectBody | None = None) -> dict[str, Any]:
    body = body or ConnectBody()
    return await services(request).printer.connect(body.port, body.baud)


@router.post("/printer/disconnect")
async def printer_disconnect(request: Request) -> dict[str, Any]:
    return await services(request).printer.disconnect()


@router.post("/printer/gcode")
async def printer_gcode(request: Request, body: GcodeBody) -> dict[str, Any]:
    return {"ok": True, "results": await services(request).printer.send_gcode(body.lines)}


@router.post("/printer/home")
async def printer_home(request: Request, body: HomeBody | None = None) -> dict[str, Any]:
    printer = services(request).printer
    await printer.home((body or HomeBody()).axes)
    return printer.state()


@router.post("/printer/jog")
async def printer_jog(request: Request, body: JogBody) -> dict[str, Any]:
    printer = services(request).printer
    await printer.jog(body.x, body.y, body.z, body.feed)
    return printer.state()


@router.post("/printer/temperature")
async def printer_temperature(request: Request, body: TemperatureBody) -> dict[str, Any]:
    printer = services(request).printer
    await printer.set_temperature(body.hotend, body.bed)
    return printer.state()


@router.post("/printer/fan")
async def printer_fan(request: Request, body: PercentBody) -> dict[str, Any]:
    printer = services(request).printer
    await printer.set_fan(body.percent)
    return printer.state()


@router.post("/printer/speed")
async def printer_speed(request: Request, body: PercentBody) -> dict[str, Any]:
    printer = services(request).printer
    await printer.set_speed(body.percent)
    return printer.state()


@router.post("/printer/flow")
async def printer_flow(request: Request, body: PercentBody) -> dict[str, Any]:
    printer = services(request).printer
    await printer.set_flow(body.percent)
    return printer.state()


@router.post("/printer/babystep")
async def printer_babystep(request: Request, body: BabystepBody) -> dict[str, Any]:
    printer = services(request).printer
    await printer.babystep(body.z_mm)
    return printer.state()


@router.post("/printer/emergency_stop")
async def printer_emergency_stop(request: Request) -> dict[str, Any]:
    printer = services(request).printer
    await printer.emergency_stop()
    return printer.state()


@router.post("/jobs")
async def start_job(request: Request, body: JobBody) -> dict[str, Any]:
    return await services(request).jobs.start_job(body.gcode_id)


@router.get("/jobs/current")
async def current_job(request: Request) -> dict[str, Any] | None:
    return services(request).jobs.current()


@router.get("/jobs")
async def job_history(request: Request, limit: int = Query(50, ge=1, le=200)) -> list[dict[str, Any]]:
    return services(request).jobs.history(limit)


@router.post("/jobs/current/pause")
async def pause_job(request: Request, body: ReasonBody | None = None) -> dict[str, Any]:
    return await services(request).jobs.pause((body or ReasonBody()).reason)


@router.post("/jobs/current/resume")
async def resume_job(request: Request) -> dict[str, Any]:
    return await services(request).jobs.resume()


@router.post("/jobs/current/cancel")
async def cancel_job(request: Request, body: ReasonBody | None = None) -> dict[str, Any]:
    return await services(request).jobs.cancel((body or ReasonBody()).reason)
