"""Typed application errors → the platform JSON error shape (CONTRACTS §4).

Every failure raised by services/repositories is an :class:`ApiError`; the handler
in ``app.main`` renders it as ``{"error": {"code": ..., "message": ...}}``.
"""

from __future__ import annotations

from http import HTTPStatus


class ApiError(Exception):
    """An error with an HTTP status and a stable machine-readable code."""

    def __init__(self, code: str, message: str, status: int = HTTPStatus.BAD_REQUEST) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = int(status)

    def to_dict(self) -> dict[str, object]:
        return {"error": {"code": self.code, "message": self.message}}

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return f"ApiError(status={self.status}, code={self.code!r}, message={self.message!r})"


class AuthError(ApiError):
    def __init__(self, message: str = "Not authenticated", code: str = "unauthorized") -> None:
        super().__init__(code, message, HTTPStatus.UNAUTHORIZED)


class ForbiddenError(ApiError):
    def __init__(self, message: str = "Forbidden", code: str = "forbidden") -> None:
        super().__init__(code, message, HTTPStatus.FORBIDDEN)


class NotFoundError(ApiError):
    def __init__(self, message: str = "Not found", code: str = "not_found") -> None:
        super().__init__(code, message, HTTPStatus.NOT_FOUND)


class ValidationError(ApiError):
    def __init__(self, message: str, code: str = "invalid_request") -> None:
        super().__init__(code, message, HTTPStatus.BAD_REQUEST)


class UnprocessableError(ApiError):
    """Well-formed request the server understands but refuses (HTTP 422).

    Used by ``POST /internal/messages``, whose caller (CONTRACTS-style internal route) is
    written against ``422`` for a malformed body / sender-not-a-participant — the generic
    ``RequestValidationError`` handler in ``app.main`` renders as ``400``, so this route
    validates manually and raises 422 explicitly.
    """

    def __init__(self, message: str, code: str = "unprocessable") -> None:
        super().__init__(code, message, HTTPStatus.UNPROCESSABLE_ENTITY)


class DbError(ApiError):
    def __init__(self, message: str = "Database unavailable", code: str = "db_error") -> None:
        super().__init__(code, message, HTTPStatus.SERVICE_UNAVAILABLE)


class IdentityError(ApiError):
    """CONTRACTS §1: the account service could not be reached / answered badly.

    Rendered as a friendly 503 ``identity_unavailable`` rather than an unhandled crash.
    """

    def __init__(self, message: str = "Identity service unavailable",
                 code: str = "identity_unavailable") -> None:
        super().__init__(code, message, HTTPStatus.SERVICE_UNAVAILABLE)
