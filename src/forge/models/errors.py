"""Errors raised by the models area; `status` is the HTTP status the API maps them to."""
from __future__ import annotations


class ModelsError(Exception):
    status = 400


class NotFound(ModelsError, KeyError):
    status = 404

    def __str__(self) -> str:  # KeyError would repr() the message
        return str(self.args[0]) if self.args else "not found"


class InvalidRequest(ModelsError, ValueError):
    status = 422


class Conflict(ModelsError):
    status = 409


class Unavailable(ModelsError):
    """A tool or service is not installed/configured (slicer, openscad, AI, a model source)."""
    status = 503


class UpstreamError(ModelsError):
    """A remote site or an external program failed."""
    status = 502
