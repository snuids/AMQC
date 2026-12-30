"""Tests for the per-request Jolokia session.

Run with:  python -m pytest tests/test_jolokia_session.py -v
"""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

import main as amqc


class StubJolokia(BaseHTTPRequestHandler):
    """Minimal Jolokia stand-in: echoes the Authorization header it received."""

    seen = []
    lock = threading.Lock()

    def do_GET(self):
        self._reply()

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        self.rfile.read(length)
        self._reply()

    def _reply(self):
        auth = self.headers.get("authorization")
        referer = self.headers.get("referer")
        origin = self.headers.get("origin")
        with StubJolokia.lock:
            StubJolokia.seen.append((auth, referer, origin))
        time.sleep(0.05)  # widen any interleaving window
        body = json.dumps({
            "status": 200,
            "value": {"auth": auth, "referer": referer, "origin": origin},
        }).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture(scope="module")
def stub():
    server = ThreadingHTTPServer(("127.0.0.1", 8161), StubJolokia)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.2)
    yield server
    server.shutdown()
    server.server_close()


@pytest.fixture()
def client(stub):
    StubJolokia.seen.clear()
    return TestClient(amqc.app)


def test_authorization_is_forwarded(client):
    r = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic dXNlcjpwYXNz"},
    )
    assert r.status_code == 200
    assert r.json()["value"]["auth"] == "Basic dXNlcjpwYXNz"


def test_cors_headers_use_the_broker_console_origin(client):
    client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic aaa"},
    )
    auth, referer, origin = StubJolokia.seen[-1]
    # ActiveMQ 6.3.3 only accepts the origins listed in jolokia-access.xml,
    # which ships with the broker console address on port 8161.
    assert referer == "http://localhost:8161"
    assert origin == "http://localhost:8161"


def test_post_forwards_authorization_and_cors(client):
    r = client.post(
        "/api/jolokia",
        headers={"authorization": "Basic bbb"},
        json={"type": "read", "mbean": "org.apache.activemq:type=Broker,brokerName=localhost"},
    )
    assert r.status_code == 200
    assert r.json()["value"]["auth"] == "Basic bbb"


@pytest.mark.parametrize("headers", [
    {},
    {"authorization": ""},
    {"authorization": "Basic "},
    {"authorization": "Bearer not-basic"},
])
def test_missing_or_invalid_authorization_is_rejected_locally(client, headers):
    r = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers=headers,
    )
    assert r.status_code == 401
    assert StubJolokia.seen == [], "the request must not reach Jolokia"


def test_post_without_authorization_is_rejected_locally(client):
    r = client.post(
        "/api/jolokia",
        json={"type": "read", "mbean": "org.apache.activemq:type=Broker,brokerName=localhost"},
    )
    assert r.status_code == 401
    assert StubJolokia.seen == []


def test_message_endpoint_requires_authorization(client):
    url = "/api/message/queue?type=queue&Origin=test&ID=1"
    r = client.post(url, content="hello")
    assert r.status_code == 401
    assert StubJolokia.seen == []

    r = client.post(url, content="hello", headers={"authorization": "Basic bmsg"})
    assert r.status_code == 200
    auth, referer, origin = StubJolokia.seen[-1]
    assert auth == "Basic bmsg"
    assert referer == "http://localhost:8161"
    assert origin == "http://localhost:8161"


def test_sessions_are_distinct_and_closed(stub):
    """Two requests must not share a session, and each one must be closed."""
    opened, closed = [], []
    original = amqc.requests.Session

    class Tracking(original):
        def __init__(self, *a, **kw):
            super().__init__(*a, **kw)
            opened.append(self)

        def close(self):
            closed.append(self)
            super().close()

    amqc.requests.Session = Tracking
    try:
        c = TestClient(amqc.app)
        c.get("/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
              headers={"authorization": "Basic one"})
        c.get("/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
              headers={"authorization": "Basic two"})
    finally:
        amqc.requests.Session = original

    assert len(opened) == 2, "each request must open its own session"
    assert len(closed) == 2, "each session must be closed"
    assert opened[0] is not opened[1]


def test_concurrent_sessions_do_not_share_credentials(stub):
    """The session factory is safe to use from several threads at once."""
    results = {}
    errors = []

    def worker(token):
        class Req:
            headers = {"authorization": token}
        try:
            with amqc.jolokia_session(Req()) as s:
                time.sleep(0.02)
                results[token] = s.headers["authorization"]
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(f"Basic t{ i }",)) for i in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    for token, seen in results.items():
        assert seen == token, f"session leaked credentials: {seen} instead of {token}"


def test_token_is_not_logged(client, capsys):
    secret = "Basic c2VjcmV0LXRva2VuLXRoYXQtbXVzdC1ub3QtbGVhaw=="
    r = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": secret},
    )
    assert r.status_code == 200
    out, err = capsys.readouterr()
    assert secret not in out and secret not in err, "the Authorization header leaked into the logs"
