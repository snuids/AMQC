#!/usr/bin/env python3
"""Apply AMQC-specific settings to an Artemis broker instance."""
from pathlib import Path
import sys


def add_websocket_acceptor(broker_xml: Path):
    text = broker_xml.read_text()
    if 'name="stomp-ws"' in text:
        return
    marker = "      </acceptors>"
    if marker not in text:
        raise SystemExit(f"acceptors block not found in {broker_xml}")
    acceptor = (
        '         <acceptor name="stomp-ws">'
        "tcp://0.0.0.0:61614?protocols=STOMP"
        "</acceptor>\n"
    )
    broker_xml.write_text(text.replace(marker, acceptor + marker, 1))


def allow_localhost_cors(jolokia_xml: Path):
    text = jolokia_xml.read_text()
    for origin in ("*://localhost*", "*://127.0.0.1*"):
        if origin in text:
            continue
        marker = "</cors>"
        if marker not in text:
            raise SystemExit(f"cors block not found in {jolokia_xml}")
        pos = text.index(marker)
        line_start = text.rfind("\n", 0, pos) + 1
        indent = text[line_start:pos]
        line = f"{indent}    <allow-origin>{origin}</allow-origin>\n"
        text = text[:line_start] + line + text[line_start:]
    jolokia_xml.write_text(text)


def main():
    if len(sys.argv) != 2:
        raise SystemExit(f"usage: {sys.argv[0]} <artemis-etc-dir>")
    etc = Path(sys.argv[1])
    add_websocket_acceptor(etc / "broker.xml")
    allow_localhost_cors(etc / "jolokia-access.xml")


if __name__ == "__main__":
    main()
