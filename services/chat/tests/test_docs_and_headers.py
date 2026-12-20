"""The API-docs surface and the response header set (docs/deploy-azure.md §11Z).

Two things are proven here, and they are the two that were measured broken on the live desk on
2026-12-20: ``/docs``, ``/redoc`` and ``/openapi.json`` answered 200 to an anonymous caller, and no
response carried a security header.

Offline by construction: the app object is real, ``app.state.db`` is a stand-in, and no request
leaves the process.

    cd services/chat
    python -m pytest tests/test_docs_and_headers.py -q
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import Config
from app.main import SECURITY_HEADERS, create_app

ROOT = Path(__file__).resolve().parents[1]  # services/chat


class FakeDb:
    """Enough of ``Database`` for ``GET /api/health``, which asks only for ``health()``."""

    def health(self) -> dict:
        return {"ok": True, "dbname": "accofinder"}

    def close(self) -> None:  # pragma: no cover - the lifespan is not entered here
        pass


def build(env: dict) -> TestClient:
    app = create_app(Config(env, ROOT))
    app.state.db = FakeDb()
    return TestClient(app)


DEV = {"CF_INTERNAL_SECRET": "docs-fixture-token"}
PROD = {"CF_ENV": "production", "CF_INTERNAL_SECRET": "docs-fixture-token"}

DOC_PATHS = ["/docs", "/redoc", "/openapi.json"]


# ------------------------------------------------------------------------ the docs gate
@pytest.mark.parametrize("path", DOC_PATHS)
def test_an_anonymous_caller_on_production_does_not_get_the_api_map(path: str) -> None:
    """The finding: all three answered 200 on the live desk. Each must now be an ordinary 404."""
    client = build(PROD)
    res = client.get(path)
    assert res.status_code == 404, (path, res.status_code)
    assert "x-internal-token" not in res.text.lower()


@pytest.mark.parametrize("path", DOC_PATHS)
def test_the_local_desk_still_serves_its_own_api_map(path: str) -> None:
    """Development loses nothing: the same code with a ``.test`` cookie domain keeps the surface."""
    client = build(DEV)
    res = client.get(path)
    assert res.status_code == 200, (path, res.status_code)


def test_the_switch_overrides_the_environment_either_way() -> None:
    """``CF_CHAT_DOCS`` is the documented escape hatch, so it has to beat both defaults."""
    assert build(dict(PROD, CF_CHAT_DOCS="true")).get("/openapi.json").status_code == 200
    assert build(dict(DEV, CF_CHAT_DOCS="false")).get("/openapi.json").status_code == 404


def test_docs_are_off_when_CF_ENV_is_simply_absent_on_a_real_host() -> None:
    """A forgotten ``CF_ENV`` must not be the case that opens something.

    The desk that set no ``CF_ENV`` but runs on the production cookie domain is the whole reason
    ``is_production`` infers from the domain instead of defaulting to development.
    """
    client = build({"CF_COOKIE_DOMAIN": ".accofinder.com", "CF_INTERNAL_SECRET": "docs-fixture-token"})
    assert client.get("/openapi.json").status_code == 404


# ------------------------------------------------------------------------ the header set
def test_every_response_carries_the_header_set() -> None:
    client = build(DEV)
    res = client.get("/api/health")
    assert res.status_code == 200
    for name, value in SECURITY_HEADERS.items():
        assert res.headers.get(name) == value, name


def test_the_headers_travel_on_an_error_response_too() -> None:
    """A 404 is still a response from this desk, and it is the one an attacker reads first."""
    res = build(DEV).get("/no-such-path-qa")
    assert res.status_code == 404
    assert res.headers.get("x-frame-options") == "DENY"
    assert res.headers.get("content-security-policy") == SECURITY_HEADERS["content-security-policy"]


def test_strict_transport_security_is_a_production_only_header() -> None:
    assert build(PROD).get("/api/health").headers.get("strict-transport-security") == "max-age=86400"
    assert "strict-transport-security" not in build(DEV).get("/api/health").headers


def test_the_policy_is_frame_base_form_and_object_only_on_purpose() -> None:
    """Tripwire, not a defect list: ``app/api/pages.py`` ships inline ``<script>``.

    A ``script-src``/``default-src`` added to this policy would break the passkey and CSRF wiring on
    the chat sign-in page. Anyone who audits those templates and wants the stricter policy updates
    this case deliberately, with the audit behind it, rather than discovering it from a broken login.
    """
    policy = SECURITY_HEADERS["content-security-policy"]
    assert "script-src" not in policy and "default-src" not in policy
    assert "frame-ancestors 'none'" in policy
