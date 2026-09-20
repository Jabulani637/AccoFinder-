"""Stdout logging in the platform format: ``[service] LEVEL msg`` (CONVENTIONS.md)."""

from __future__ import annotations

import logging
import sys

FORMAT = "[%(service)s] %(levelname)s %(message)s"


class ServiceLogFormatter(logging.Formatter):
    """Formats records as ``[chat] INFO message`` and keeps uvicorn readable."""

    def __init__(self, service: str) -> None:
        super().__init__(FORMAT.replace("%(service)s", service))


class Logger:
    """Configures the root logger once per process."""

    @staticmethod
    def configure(service: str, level: str = "INFO") -> logging.Logger:
        root = logging.getLogger()
        if not any(getattr(h, "_acco_service", None) == service for h in root.handlers):
            for handler in list(root.handlers):
                root.removeHandler(handler)
            handler = logging.StreamHandler(sys.stdout)
            handler.setFormatter(ServiceLogFormatter(service))
            handler._acco_service = service  # type: ignore[attr-defined]
            root.addHandler(handler)
        root.setLevel(getattr(logging, level.upper(), logging.INFO))
        return logging.getLogger(service)

    @staticmethod
    def get(name: str) -> logging.Logger:
        return logging.getLogger(name)
