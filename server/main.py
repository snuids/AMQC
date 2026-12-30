#v6.3.4
from fastapi import FastAPI

from fastapi.staticfiles import StaticFiles
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from contextlib import contextmanager

import requests
import json
import os
import time

PREFIX = os.getenv("AMQC_PREFIX", "")

app = FastAPI()

# Mount static files - use /opt/static in Docker, ../ locally
static_dir = "/opt/static" if os.path.exists("/opt/static") else "../"
app.mount(f"{PREFIX}/AMQC", StaticFiles(directory=static_dir), name="static")

# ActiveMQ 6.3.3 enforces strict Jolokia CORS: the request must carry an
# Origin/Referer listed in conf/jolokia-access.xml. The stock list includes
# http://localhost:8161 (the broker's own console address).
JOLOKIA_ORIGIN = "http://localhost:8161"


def basic_authorization(req: Request):
    """Return the request's Basic credentials, or None when they are missing."""
    auth = (req.headers.get("authorization") or "").strip()
    if not auth.lower().startswith("basic ") or not auth[6:].strip():
        return None
    return auth


@app.middleware("http")
async def require_api_authorization(request: Request, call_next):
    """Refuse broker API calls that do not carry explicit Basic credentials.

    The broker behind the proxy already rejects anonymous calls, but the proxy
    must not rely on it: a missing header used to inherit the previous caller's
    credentials from the shared session. Keep the refusal local so no request
    reaches Jolokia without credentials.
    """
    if request.url.path.startswith(f"{PREFIX}/api/") and basic_authorization(request) is None:
        return JSONResponse(
            status_code=401,
            content={"detail": "Authorization header required"},
        )
    return await call_next(request)


@contextmanager
def jolokia_session(req: Request):
    """Open a session scoped to a single request, closed when it ends.

    The session used to be a module-level global reused by every call, and its
    headers were rewritten with the credentials of the request being served. The
    handlers are async, so uvicorn runs them from a single event loop, one after
    the other: the header set by one request was still there for the next one.
    A request arriving without an Authorization header was therefore forwarded
    to Jolokia with the token of the previous user, and the broker's cookies were
    shared the same way. A session per request also releases its sockets when
    the response is built.
    """
    auth = basic_authorization(req)
    if auth is None:
        raise HTTPException(status_code=401, detail="Authorization header required")
    with requests.Session() as session:
        session.headers.update({
            "referer": JOLOKIA_ORIGIN,
            "origin": JOLOKIA_ORIGIN,
            "authorization": auth,
        })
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
        response = s.get(f"http://localhost:8161/api/jolokia/read/{mbean}")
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
        search_response = s.get(f"http://localhost:8161/api/jolokia/search/{mbean}")
        search_result = parse_response(search_response)
        names = search_result.get("value", []) if isinstance(search_result, dict) else []

        connections = {}
        for name in names:
            response = s.post(
                "http://localhost:8161/api/jolokia",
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


@app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost")
async def req1(request:Request ):
    url="http://localhost:8161/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost"
    with jolokia_session(request) as s:
        response = s.get(url)
        return parse_response(response)

@app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,connector=clientConnectors,connectorName=*,connectionViewType=clientId,connectionName=*")
async def req2(request:Request ):
    return read_connection_view(request, "clientId")

@app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,connectionViewType=remoteAddress,connector=clientConnectors,connectorName=*,connectionName=*")
async def req3(request:Request ):
    return read_connection_view(request, "remoteAddress")

@app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Queue,destinationName=*")
async def req4(request:Request ):
    with jolokia_session(request) as s:
        response = s.get("http://localhost:8161/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Queue,destinationName=*")
        return parse_response(response)

@app.get(f"{PREFIX}/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=*")
async def req5(request:Request ):
    with jolokia_session(request) as s:
        response = s.get("http://localhost:8161/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=*")
        return parse_response(response)


@app.post(f"{PREFIX}/api/jolokia")
async def jolpost(request:Request ):
    body = await request.json()

    # ActiveMQ 6.3+ exposes both purge() and purge(long) on destination MBeans.
    # Jolokia rejects the bare "purge" the frontend historically sent because
    # the operation is overloaded, so use the explicit no-argument signature.
    if body.get("type") == "exec" and body.get("operation") == "purge":
        body["operation"] = "purge()"

    with jolokia_session(request) as s:
        response = s.post("http://localhost:8161/api/jolokia", data=json.dumps(body))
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

@app.post(f"{PREFIX}/api/message/{{target}}")
async def jolmessage(request:Request, target, type, Origin, ID ):
    body = await request.body()
    url = f"http://localhost:8161/api/message/{target}?type={type}&Origin={Origin}&ID={ID}"
    with jolokia_session(request) as s:
        response = s.post(url, data=body.decode("utf-8"))
        return {"result": response.text}
