"""Shared helpers for the ActiveMQ Classic and Artemis backends."""
import os
from contextlib import contextmanager

import requests
from fastapi import HTTPException
from fastapi.responses import JSONResponse

PREFIX = os.getenv("AMQC_PREFIX", "")


def basic_authorization_header(header):
    """Return a valid Basic Authorization header value, or None."""
    auth = (header or "").strip()
    if not auth.lower().startswith("basic ") or not auth[6:].strip():
        return None
    return auth


def basic_authorization(req):
    """Return the request's Basic credentials, or None when they are missing."""
    return basic_authorization_header(req.headers.get("authorization"))


def install_auth_guard(app, prefix=PREFIX):
    """Refuse broker API calls that do not carry explicit Basic credentials.

    The broker behind the proxy already rejects anonymous calls, but the proxy
    must not rely on it: a missing header must never reach Jolokia (possibly
    with credentials left over from a previous request). Keep the refusal
    local so no request reaches the broker without credentials.
    """

    @app.middleware("http")
    async def require_api_authorization(request, call_next):
        if request.url.path.startswith(f"{prefix}/api/") and basic_authorization(request) is None:
            return JSONResponse(
                status_code=401,
                content={"detail": "Authorization header required"},
            )
        return await call_next(request)

    return app


def install_static_cache_control(app, prefix=PREFIX):
    """Force browsers to revalidate the UI assets on every load.

    Static files keep the same URL across releases; without Cache-Control a
    browser can keep running an older JavaScript bundle after an upgrade.
    """

    @app.middleware("http")
    async def revalidate_static_assets(request, call_next):
        response = await call_next(request)
        if not request.url.path.startswith(f"{prefix}/api/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    return app


@contextmanager
def jolokia_session(req, origin):
    """Open a session scoped to a single request, closed when it ends.

    The session used to be a module-level global reused by every call, and its
    headers were rewritten with the credentials of the request being served. A
    request arriving without an Authorization header could therefore be
    forwarded to Jolokia with the token of the previous user, and the broker's
    cookies were shared the same way. A session per request also releases its
    sockets when the response is built.
    """
    auth = basic_authorization(req)
    if auth is None:
        raise HTTPException(status_code=401, detail="Authorization header required")
    with requests.Session() as session:
        session.headers.update({
            "referer": origin,
            "origin": origin,
            "authorization": auth,
        })
        yield session
