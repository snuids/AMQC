#v6.3.4
from fastapi import FastAPI

from fastapi.staticfiles import StaticFiles
from fastapi import Request
from fastapi.responses import JSONResponse

from contextlib import contextmanager
from starlette.concurrency import run_in_threadpool

import requests
import json
import os
import threading
import time

import common
import mainartemis

PREFIX = os.getenv("AMQC_PREFIX", "")
CLASSIC_JOLOKIA_URL = os.getenv("CLASSIC_JOLOKIA_URL", "http://localhost:8161").rstrip("/")
BROKER_DETECTION_TIMEOUT = float(os.getenv("AMQC_DETECTION_TIMEOUT", "3"))

classic_app = FastAPI()

# Mount static files - use /opt/static in Docker, ../ locally
static_dir = "/opt/static" if os.path.exists("/opt/static") else "../"
classic_app.mount(f"{PREFIX}/AMQC", StaticFiles(directory=static_dir), name="static")

# ActiveMQ 6.3.3 enforces strict Jolokia CORS: the request must carry an
# Origin/Referer listed in conf/jolokia-access.xml. The stock list includes
# http://localhost:8161 (the broker's own console address).
JOLOKIA_ORIGIN = "http://localhost:8161"

basic_authorization = common.basic_authorization
common.install_auth_guard(classic_app, PREFIX)
common.install_static_cache_control(classic_app, PREFIX)


@contextmanager
def jolokia_session(req: Request):
    """Open a Classic-scoped session for one request (see common.py)."""
    with common.jolokia_session(req, JOLOKIA_ORIGIN) as session:
        yield session


def parse_response(response):
    """Return parsed JSON or a JSONResponse with the upstream HTTP status code."""
    content_type = response.headers.get("content-type", "")
    if "application/json" in content_type:
        return response.json()
    return JSONResponse(
        status_code=response.status_code,
        content={"error": response.text}
    )


# Reading all attributes of a connection MBean calls getWireFormatInfo(), which
# throws a NullPointerException for transports without WireFormatInfo (STOMP,
# WS, ...). Read the safe attributes explicitly instead.
CONNECTION_ATTRIBUTES = [
    "Slow", "Blocked", "Connected", "Active", "RemoteAddress", "ClientId",
    "ConnectionId", "DispatchQueueSize", "UserName", "Consumers", "Producers",
    "ActiveTransactionCount", "OldestActiveTransactionDuration",
    "FaultTolerantConnection", "Manageable", "NetworkConnection",
    "ConnectedTimestamp",
]


def read_connection_view(req:Request, view_type):
    """Read a connection view, working around the ActiveMQ wildcard NPE."""
    mbean = (
        "org.apache.activemq:type=Broker,brokerName=localhost,"
        "connector=clientConnectors,connectorName=*,"
        f"connectionViewType={view_type},connectionName=*"
    )
    with jolokia_session(req) as s:
        response = s.get(f"{CLASSIC_JOLOKIA_URL}/api/jolokia/read/{mbean}")
        result = parse_response(response)

        if not isinstance(result, JSONResponse) and result.get("status", 200) < 400:
            return result

        error_type = result.get("error_type", "") if isinstance(result, dict) else ""
        if error_type not in (
            "java.lang.NullPointerException",
            "javax.management.InstanceNotFoundException",
        ):
            return result

        # Find the individual connection MBeans, then read each one with the
        # attribute list that excludes the broken WireFormatInfo getter.
        search_response = s.get(f"{CLASSIC_JOLOKIA_URL}/api/jolokia/search/{mbean}")
        search_result = parse_response(search_response)
        names = search_result.get("value", []) if isinstance(search_result, dict) else []

        connections = {}
        for name in names:
            response = s.post(
                f"{CLASSIC_JOLOKIA_URL}/api/jolokia",
                json={"type": "read", "mbean": name, "attribute": CONNECTION_ATTRIBUTES},
            )
            connection = parse_response(response)
            if isinstance(connection, dict) and connection.get("status") == 200:
                connections[name] = connection.get("value", {})

    return {
        "request": {"mbean": mbean, "type": "read"},
        "value": connections,
        "status": 200,
        "timestamp": int(time.time()),
    }


@classic_app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost")
async def req1(request:Request ):
    url=f"{CLASSIC_JOLOKIA_URL}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost"
    with jolokia_session(request) as s:
        response = s.get(url)
        return parse_response(response)

@classic_app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,connector=clientConnectors,connectorName=*,connectionViewType=clientId,connectionName=*")
async def req2(request:Request ):
    return read_connection_view(request, "clientId")

@classic_app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,connectionViewType=remoteAddress,connector=clientConnectors,connectorName=*,connectionName=*")
async def req3(request:Request ):
    return read_connection_view(request, "remoteAddress")

@classic_app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Queue,destinationName=*")
async def req4(request:Request ):
    with jolokia_session(request) as s:
        response = s.get(f"{CLASSIC_JOLOKIA_URL}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Queue,destinationName=*")
        return parse_response(response)

@classic_app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=*")
async def req5(request:Request ):
    with jolokia_session(request) as s:
        response = s.get(f"{CLASSIC_JOLOKIA_URL}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=*")
        return parse_response(response)


@classic_app.post(f"{PREFIX}/api/jolokia")
async def jolpost(request:Request ):
    body = await request.json()

    # ActiveMQ 6.3+ exposes both purge() and purge(long) on destination MBeans.
    # Jolokia rejects the bare "purge" the frontend historically sent because
    # the operation is overloaded, so use the explicit no-argument signature.
    if body.get("type") == "exec" and body.get("operation") == "purge":
        body["operation"] = "purge()"

    with jolokia_session(request) as s:
        response = s.post(f"{CLASSIC_JOLOKIA_URL}/api/jolokia", data=json.dumps(body))
        result = parse_response(response)

    # A connection with no consumers has no consumer MBeans. Treat that as an
    # empty destination list instead of surfacing a 404 in the details pane.
    if (isinstance(result, dict)
            and body.get("type") == "read"
            and "endpoint=Consumer" in body.get("mbean", "")
            and result.get("error_type") == "javax.management.InstanceNotFoundException"):
        return {
            "request": result.get("request", body),
            "value": {},
            "status": 200,
            "timestamp": int(time.time()),
        }

    return result

@classic_app.post(f"{PREFIX}/api/message/{{target}}")
async def jolmessage(request:Request, target, type, Origin, ID ):
    body = await request.body()
    url = f"{CLASSIC_JOLOKIA_URL}/api/message/{target}?type={type}&Origin={Origin}&ID={ID}"
    with jolokia_session(request) as s:
        response = s.post(url, data=body.decode("utf-8"))
        return {"result": response.text}


# ---------------------------------------------------------------------------
# Unified broker selection (Classic or Artemis)
# ---------------------------------------------------------------------------

def detect_broker(auth: str):
    """Probe the configured Classic and Artemis Jolokia endpoints.

    Returns "classic", "artemis" or None. An endpoint that answers with a
    Jolokia JSON payload identifies the broker. A 401/403 answer still shows
    that the endpoint exists (e.g. wrong credentials); it is only used as a
    fallback when the other broker could not be positively identified.
    """
    classic_headers = {
        "authorization": auth,
        "referer": JOLOKIA_ORIGIN,
        "origin": JOLOKIA_ORIGIN,
    }
    classic_ambig = False
    try:
        response = requests.get(
            f"{CLASSIC_JOLOKIA_URL}/api/jolokia/read/"
            "org.apache.activemq:type=Broker,brokerName=localhost",
            headers=classic_headers,
            timeout=BROKER_DETECTION_TIMEOUT,
        )
        if response.status_code < 400:
            try:
                body = response.json()
            except ValueError:
                body = None
            if isinstance(body, dict) and ("status" in body or "value" in body):
                return "classic"
        elif response.status_code in (401, 403):
            classic_ambig = True
    except requests.RequestException:
        pass

    artemis_headers = {
        "authorization": auth,
        "referer": mainartemis.ARTEMIS_JOLOKIA_ORIGIN,
        "origin": mainartemis.ARTEMIS_JOLOKIA_ORIGIN,
        "content-type": "application/json",
    }
    artemis_ambig = False
    try:
        response = requests.post(
            mainartemis.ARTEMIS_JOLOKIA_URL,
            data=json.dumps({"type": "read", "mbean": mainartemis.broker_mbean()}),
            headers=artemis_headers,
            timeout=BROKER_DETECTION_TIMEOUT,
        )
        if response.status_code < 400:
            try:
                body = response.json()
            except ValueError:
                body = None
            if isinstance(body, dict) and "status" in body:
                return "artemis"
        elif response.status_code in (401, 403):
            artemis_ambig = True
    except requests.RequestException:
        pass

    if classic_ambig:
        return "classic"
    if artemis_ambig:
        return "artemis"
    return None


def _scope_header(scope, name: str):
    target = name.lower().encode("latin-1")
    for key, value in scope.get("headers", []):
        if key.lower() == target:
            return value.decode("latin-1")
    return ""


class BrokerDispatch:
    """ASGI dispatcher choosing the Classic or Artemis backend.

    AMQC_BROKER controls the choice:
      auto     detect the broker on the first authenticated API request
      classic  always use ActiveMQ Classic (server/main.py routes)
      artemis  always use Apache ActiveMQ Artemis (server/mainartemis.py routes)
    """

    def __init__(self, classic, artemis):
        self.classic = classic
        self.artemis = artemis
        self._detected = None
        self._lock = threading.Lock()

    def reset_detection(self):
        with self._lock:
            self._detected = None

    @staticmethod
    def mode():
        raw = (os.getenv("AMQC_BROKER", "auto") or "auto").strip().lower()
        if raw in ("classic", "activemq", "active-mq"):
            return "classic"
        if raw == "artemis":
            return "artemis"
        return "auto"

    async def _select(self, auth):
        mode = self.mode()
        if mode == "classic":
            return self.classic
        if mode == "artemis":
            return self.artemis
        if self._detected == "classic":
            return self.classic
        if self._detected == "artemis":
            return self.artemis

        def detect():
            with self._lock:
                if self._detected:
                    return self._detected
                found = detect_broker(auth)
                if found:
                    self._detected = found
                return found

        found = await run_in_threadpool(detect)
        if found == "classic":
            return self.classic
        if found == "artemis":
            return self.artemis
        return None

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.classic(scope, receive, send)
            return

        path = scope.get("path", "")
        if path.startswith(f"{PREFIX}/api/"):
            auth = common.basic_authorization_header(_scope_header(scope, "authorization"))
            if auth is None:
                response = JSONResponse(
                    status_code=401,
                    content={"detail": "Authorization header required"},
                )
                await response(scope, receive, send)
                return

            target = await self._select(auth)
            if target is None:
                response = JSONResponse(
                    status_code=502,
                    content={
                        "detail": "Unable to detect broker type; set AMQC_BROKER=classic or AMQC_BROKER=artemis"
                    },
                )
                await response(scope, receive, send)
                return
            await target(scope, receive, send)
            return

        # Static files and non-API routes are shared by both backends.
        await self.classic(scope, receive, send)


app = BrokerDispatch(classic_app, mainartemis.app)
