"""Tests for the unified Classic/Artemis backend entry point.

Run with:  cd server && python -m pytest ../tests/test_unified_backend.py -v
"""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

import main
import mainartemis


class BrokerStub(BaseHTTPRequestHandler):
    """Minimal broker stand-in exposing both Classic and Artemis paths."""

    def do_GET(self):
        auth = self.headers.get("authorization")
        origin = self.headers.get("origin")
        referer = self.headers.get("referer")
        with self.server.lock:
            self.server.calls.append({
                "method": "GET",
                "path": self.path,
                "auth": auth,
                "origin": origin,
                "referer": referer,
                "payload": None,
            })
        if self.path.startswith("/api/jolokia/read/"):
            self._json({
                "status": 200,
                "value": {"auth": auth, "origin": origin, "referer": referer},
            })
        else:
            self.send_error(404)

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        payload = json.loads(raw.decode() or "{}")
        auth = self.headers.get("authorization")
        origin = self.headers.get("origin")
        referer = self.headers.get("referer")
        with self.server.lock:
            self.server.calls.append({
                "method": "POST",
                "path": self.path,
                "auth": auth,
                "origin": origin,
                "referer": referer,
                "payload": payload,
            })
        if self.path == "/console/jolokia":
            time.sleep(0.01)
            mbean = payload.get("mbean", "")
            operation = payload.get("operation", "")
            if payload.get("type") == "read" and "org.apache.activemq.artemis:broker=" in mbean:
                value = {
                    "ConnectionCount": 2,
                    "TotalMessagesAdded": 5,
                    "TotalMessagesAcknowledged": 3,
                    "Version": "2.40.0",
                    "AcceptorsAsJSON": json.dumps([
                        {"name": "tcp", "params": {"scheme": "tcp", "host": "0.0.0.0", "port": 61616}},
                    ]),
                }
            elif operation.startswith("listQueues"):
                value = json.dumps({"data": self.server.queues, "count": len(self.server.queues)})
            elif operation.startswith("listConsumers"):
                value = json.dumps({"data": self.server.consumers, "count": len(self.server.consumers)})
            elif operation.startswith("listAddresses"):
                value = json.dumps({"data": self.server.addresses, "count": len(self.server.addresses)})
            else:
                value = True
            self._json({"status": 200, "value": value})
        else:
            self.send_error(404)

    def _json(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


@pytest.fixture()
def broker():
    server = ThreadingHTTPServer(("127.0.0.1", 0), BrokerStub)
    server.calls = []
    server.queues = []
    server.consumers = []
    server.addresses = []
    server.lock = threading.Lock()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.1)
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    yield server, base_url
    server.shutdown()
    server.server_close()


@pytest.fixture(autouse=True)
def reset_detection():
    main.app.reset_detection()
    mainartemis._topic_counter_baselines.clear()
    yield
    main.app.reset_detection()
    mainartemis._topic_counter_baselines.clear()


@pytest.fixture()
def artemis(broker, monkeypatch):
    server, base_url = broker
    monkeypatch.setattr(mainartemis, "ARTEMIS_JOLOKIA_URL", f"{base_url}/console/jolokia")
    return server, base_url


def test_explicit_artemis_mode_routes_and_translates_requests(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    client = TestClient(main.app)
    response = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic YXJ0ZW1pczpwYXNz"},
    )
    assert response.status_code == 200
    value = response.json()["value"]
    assert value["CurrentConnectionsCount"] == 2
    assert value["TotalEnqueueCount"] == 5
    assert value["TotalDequeueCount"] == 3
    assert value["BrokerVersion"] == "2.40.0"
    assert value["BrokerType"] == "Artemis"
    assert value["TransportConnectors"] == {"tcp": "tcp://0.0.0.0:61616"}

    call = server.calls[-1]
    assert call["method"] == "POST"
    assert call["path"] == "/console/jolokia"
    assert call["auth"] == "Basic YXJ0ZW1pczpwYXNz"
    assert call["origin"] == "http://localhost"
    assert call["payload"]["mbean"].startswith("org.apache.activemq.artemis:broker=")


def test_artemis_rejects_missing_authorization_locally(artemis, monkeypatch):
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server, _ = artemis
    client = TestClient(main.app)
    response = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
    )
    assert response.status_code == 401
    assert server.calls == []


def test_auto_detection_selects_artemis(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "auto")
    monkeypatch.setattr(main, "CLASSIC_JOLOKIA_URL", "http://127.0.0.1:1")
    monkeypatch.setattr(main, "BROKER_DETECTION_TIMEOUT", 0.5)
    client = TestClient(main.app)
    response = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic YXV0bzpwYXNz"},
    )
    assert response.status_code == 200
    assert response.json()["value"]["BrokerVersion"] == "2.40.0"
    # The probe identifies Artemis, then the actual request uses the Artemis
    # route (broker read + listQueues for durable subscription metadata).
    assert len(server.calls) == 3
    assert all(call["path"] == "/console/jolokia" for call in server.calls)
    assert main.app._detected == "artemis"


def test_explicit_classic_mode_routes_to_classic(artemis, monkeypatch):
    server, base_url = artemis
    monkeypatch.setenv("AMQC_BROKER", "classic")
    monkeypatch.setattr(main, "CLASSIC_JOLOKIA_URL", base_url)
    client = TestClient(main.app)
    response = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic Y2xhc3NpYzpwYXNz"},
    )
    assert response.status_code == 200
    assert response.json()["value"]["auth"] == "Basic Y2xhc3NpYzpwYXNz"
    call = server.calls[-1]
    assert call["method"] == "GET"
    assert call["path"].startswith("/api/jolokia/read/")
    assert call["origin"] == "http://localhost:8161"
    assert call["referer"] == "http://localhost:8161"


def test_auto_detection_prefers_classic_when_it_answers(artemis, monkeypatch):
    server, base_url = artemis
    monkeypatch.setenv("AMQC_BROKER", "auto")
    monkeypatch.setattr(main, "CLASSIC_JOLOKIA_URL", base_url)
    monkeypatch.setattr(main, "BROKER_DETECTION_TIMEOUT", 0.5)
    assert main.detect_broker("Basic dGVzdDpwYXNz") == "classic"
    client = TestClient(main.app)
    response = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic dGVzdDpwYXNz"},
    )
    assert response.status_code == 200
    assert response.json()["value"]["auth"] == "Basic dGVzdDpwYXNz"
    assert main.app._detected == "classic"


def test_broker_info_exposes_durable_topic_subscribers(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server.queues = [
        {
            "name": "client1.sub1", "address": "active.topic",
            "routingType": "MULTICAST", "durable": "true", "consumerCount": "1",
        },
        {
            "name": "client2.sub2", "address": "offline.topic",
            "routingType": "MULTICAST", "durable": "true", "consumerCount": "0",
        },
        {
            "name": "temporary", "address": "nondurable.topic",
            "routingType": "MULTICAST", "durable": "false", "consumerCount": "0",
        },
        {
            "name": "anycast.queue", "address": "anycast.queue",
            "routingType": "ANYCAST", "durable": "true", "consumerCount": "0",
        },
    ]
    server.consumers = [
        {"id": "42", "clientID": "client1", "queue": "client1.sub1"},
    ]
    client = TestClient(main.app)
    response = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost",
        headers={"authorization": "Basic YWRtaW46YWRtaW4="},
    )
    assert response.status_code == 200
    value = response.json()["value"]
    active = value["DurableTopicSubscribers"]
    inactive = value["InactiveDurableTopicSubscribers"]
    assert len(active) == 1
    assert len(inactive) == 1
    assert "destinationName=active.topic" in active[0]["objectName"]
    assert "destinationName=offline.topic" in inactive[0]["objectName"]
    all_names = " ".join(entry["objectName"] for entry in active + inactive)
    assert "nondurable.topic" not in all_names
    assert "anycast.queue" not in all_names


def test_artemis_offline_durable_subscriber_returns_queue_stats(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server.queues = [
        {
            "name": "client2.sub2", "address": "offline.topic",
            "routingType": "MULTICAST", "durable": "true",
            "consumerCount": "0", "filter": "lpc LIKE '0%'",
            "messagesAdded": "10", "messagesAcked": "7",
            "messagesDelivered": "8", "messageCount": "3",
            "messagesKilled": "1",
        },
    ]
    server.consumers = []
    client = TestClient(main.app)
    response = client.post(
        "/api/jolokia",
        headers={"authorization": "Basic YWRtaW46YWRtaW4="},
        json={
            "type": "read",
            "mbean": (
                "org.apache.activemq:type=Broker,brokerName=localhost,"
                "destinationType=Topic,destinationName=offline.topic,"
                "endpoint=Consumer,clientId=client2,consumerId=Durable(sub2)"
            ),
        },
    )
    assert response.status_code == 200
    value = response.json()["value"]
    assert value["DestinationName"] == "offline.topic"
    assert value["Selector"] == "lpc LIKE '0%'"
    assert value["EnqueueCounter"] == 10
    assert value["DequeueCounter"] == 7
    assert value["DispatchedCounter"] == 8
    assert value["MessageCount"] == 3
    assert value["ConsumerCount"] == 0
    assert value["DiscardedCount"] == 1
    assert value["Durable"] is True
    assert value["DestinationQueue"] is False


def test_artemis_active_durable_subscriber_returns_queue_stats(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server.queues = [
        {
            "name": "client1.sub1", "address": "active.topic",
            "routingType": "MULTICAST", "durable": "true",
            "consumerCount": "1", "filter": "flight_number = 'AF345'",
            "messagesAdded": "5", "messagesAcked": "4",
            "messagesDelivered": "5", "messageCount": "1",
            "messagesKilled": "0",
        },
    ]
    server.consumers = [
        {
            "id": "42", "clientID": "client1", "queue": "client1.sub1",
            "address": "active.topic", "messagesDelivered": "5",
            "messagesAcknowledged": "4",
        },
    ]
    client = TestClient(main.app)
    response = client.post(
        "/api/jolokia",
        headers={"authorization": "Basic YWRtaW46YWRtaW4="},
        json={
            "type": "read",
            "mbean": (
                "org.apache.activemq:type=Broker,brokerName=localhost,"
                "destinationType=Topic,destinationName=active.topic,"
                "endpoint=Consumer,clientId=client1,consumerId=Durable(42)"
            ),
        },
    )
    assert response.status_code == 200
    value = response.json()["value"]
    assert value["DestinationName"] == "active.topic"
    assert value["Selector"] == "flight_number = 'AF345'"
    assert value["EnqueueCounter"] == 5
    assert value["DequeueCounter"] == 4
    assert value["DispatchedCounter"] == 5
    assert value["MessageCount"] == 1
    assert value["ConsumerCount"] == 1
    assert value["Durable"] is True


def test_topic_and_queue_counters_are_numeric(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server.addresses = [
        {
            "name": "unused.topic",
            "routingTypes": json.dumps(["MULTICAST"]),
            "queueCount": "0",
            "routedMessageCount": "4",
            "unroutedMessageCount": "7",
        },
        {
            "name": "activemq.notifications",
            "routingTypes": json.dumps(["MULTICAST"]),
            "queueCount": "0",
            "routedMessageCount": "0",
            "unroutedMessageCount": "0",
        },
    ]
    server.queues = [
        {
            "name": "demoQueue", "address": "demoQueue",
            "routingType": "ANYCAST", "durable": "true",
            "consumerCount": "0", "messageCount": "0",
            "messagesAdded": "3", "messagesAcked": "2",
            "messagesExpired": "1", "messagesKilled": "5",
        },
    ]
    client = TestClient(main.app)
    headers = {"authorization": "Basic YWRtaW46YWRtaW4="}
    topics = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=*",
        headers=headers,
    ).json()["value"]
    assert [topic["Name"] for topic in topics.values()] == ["unused.topic"]
    topic = next(iter(topics.values()))
    assert topic["ConsumerCount"] == 0
    assert isinstance(topic["ConsumerCount"], int)
    assert topic["DequeueCount"] == 4
    assert topic["BlockedSends"] == 7
    assert topic["Subscriptions"] == []

    queues = client.get(
        "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Queue,destinationName=*",
        headers=headers,
    ).json()["value"]
    queue = next(iter(queues.values()))
    assert queue["QueueSize"] == 0
    assert queue["ConsumerCount"] == 0
    assert queue["EnqueueCount"] == 3
    assert queue["DequeueCount"] == 2
    assert queue["ExpiredCount"] == 1
    assert queue["BlockedSends"] == 5
    for key in ("QueueSize", "ConsumerCount", "EnqueueCount", "DequeueCount", "ExpiredCount", "BlockedSends"):
        assert isinstance(queue[key], int)


def test_artemis_topic_reset_resets_queues_and_address_counter_baseline(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server.addresses = [
        {
            "name": "topic.reset",
            "routingTypes": json.dumps(["MULTICAST"]),
            "queueCount": "1",
            "routedMessageCount": "10",
            "unroutedMessageCount": "3",
        },
    ]
    server.queues = [
        {
            "name": "sub1", "address": "topic.reset",
            "routingType": "MULTICAST", "durable": "true",
            "consumerCount": "0", "messageCount": "5",
            "messagesAdded": "10", "messagesAcked": "5",
            "messagesExpired": "1", "messagesKilled": "2",
        },
    ]
    client = TestClient(main.app)
    headers = {"authorization": "Basic YWRtaW46YWRtaW4="}

    def read_topic():
        topics = client.get(
            "/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=*",
            headers=headers,
        ).json()["value"]
        return next(iter(topics.values()))

    before = read_topic()
    assert before["DequeueCount"] == 10
    assert before["BlockedSends"] == 3
    assert before["messagesExpired"] == 1

    response = client.post(
        "/api/jolokia",
        headers=headers,
        json={
            "type": "exec",
            "mbean": (
                "org.apache.activemq:type=Broker,brokerName=localhost,"
                "destinationType=Topic,destinationName=topic.reset"
            ),
            "operation": "resetStatistics",
        },
    )
    assert response.status_code == 200

    reset_calls = [
        call for call in server.calls
        if call["payload"] and call["payload"].get("operation", "").startswith("resetMessages")
    ]
    assert len(reset_calls) == 4
    mbean = reset_calls[0]["payload"]["mbean"]
    assert 'address="topic.reset"' in mbean
    assert 'queue="sub1"' in mbean
    assert 'routing-type="multicast"' in mbean

    # Queue counters are reset on the broker while address counters are not.
    server.queues[0].update(messagesAdded="0", messagesAcked="0", messagesExpired="0", messagesKilled="0")
    after = read_topic()
    assert after["DequeueCount"] == 0
    assert after["BlockedSends"] == 0
    assert after["messagesExpired"] == 0

    # Messages routed after the reset are counted from the new baseline.
    server.addresses[0]["routedMessageCount"] = "12"
    server.addresses[0]["unroutedMessageCount"] = "4"
    later = read_topic()
    assert later["DequeueCount"] == 2
    assert later["BlockedSends"] == 1


def test_artemis_queue_reset_uses_real_queue_address_and_routing_type(artemis, monkeypatch):
    server, _ = artemis
    monkeypatch.setenv("AMQC_BROKER", "artemis")
    server.queues = [
        {
            "name": "orders-q", "address": "orders-address",
            "routingType": "ANYCAST", "durable": "true", "consumerCount": "0",
            "messagesAdded": "4", "messagesAcked": "2",
        },
    ]
    client = TestClient(main.app)
    headers = {"authorization": "Basic YWRtaW46YWRtaW4="}
    response = client.post(
        "/api/jolokia",
        headers=headers,
        json={
            "type": "exec",
            "mbean": (
                "org.apache.activemq:type=Broker,brokerName=localhost,"
                "destinationType=Queue,destinationName=orders-q"
            ),
            "operation": "resetStatistics",
        },
    )
    assert response.status_code == 200
    reset_calls = [
        call for call in server.calls
        if call["payload"] and call["payload"].get("operation", "").startswith("resetMessages")
    ]
    assert len(reset_calls) == 4
    mbean = reset_calls[0]["payload"]["mbean"]
    assert 'address="orders-address"' in mbean
    assert 'queue="orders-q"' in mbean
    assert 'routing-type="anycast"' in mbean


def test_static_assets_require_revalidation(artemis, monkeypatch):
    monkeypatch.setenv("AMQC_BROKER", "classic")
    client = TestClient(main.app)
    response = client.get("/AMQC/index.html")
    assert response.status_code == 200
    assert response.headers.get("cache-control") == "no-cache"
