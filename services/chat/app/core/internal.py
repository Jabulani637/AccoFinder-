"""The shared-secret question, asked without raising (CONTRACTS §8).

``app/api/internal.py`` turns a bad ``X-Internal-Token`` into a 401, which is right for the
machine routes. The probes cannot do that: ``GET /api/health`` is what Azure's health check and
the deploy workflow poll, and a token mistake must not turn a live process into a failed probe.
What those routes need is a yes/no answer that decides *how much* to say, so the comparison lives
here, once, in constant time.
"""

from __future__ import annotations

import hmac
import logging
from typing import Any

log = logging.getLogger("chat.internal")


def is_internal_caller(request: Any) -> bool:
    """True when ``X-Internal-Token`` matches this service's shared secret.

    An unset secret answers ``False`` rather than accepting anything — on a deployed app the
    config value is forced empty whenever it is still the development default, which locks the
    internal surface instead of leaving it open to whoever read the repository.
    """
    expected = getattr(request.app.state.config, "internal_secret", "") or ""
    given = request.headers.get("x-internal-token", "") or ""
    if not expected or not given:
        return False
    return hmac.compare_digest(given.encode("utf-8"), expected.encode("utf-8"))
