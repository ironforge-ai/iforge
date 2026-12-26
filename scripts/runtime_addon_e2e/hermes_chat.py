"""Drives Hermes's dashboard chat gateway (platform `tui`) inside its container, over JSON-RPC.

Run by `hermes_chat` of common.sh as `python3 - STEP...` with the image's own interpreter. Each
step is a message, `/new` (another conversation), `/compress`, or `rpc:{"method":..,"params":..}`
for any other method of this conversation. Prints what each step answered.
"""

from __future__ import annotations

import json
import queue
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from typing import Any

LIMIT = 90


class Gateway:
    def __init__(self) -> None:
        self.process = subprocess.Popen(
            [sys.executable, "-m", "tui_gateway.entry"],
            cwd="/opt/hermes",
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.inbox: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.requests = 0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.process.stdout:
            try:
                self.inbox.put(json.loads(line))
            except ValueError:
                pass
        self.inbox.put(None)

    def wait(self, wanted: Callable[[dict[str, Any]], bool], what: str) -> dict[str, Any]:
        end = time.monotonic() + LIMIT
        while time.monotonic() < end:
            try:
                message = self.inbox.get(timeout=max(0.1, end - time.monotonic()))
            except queue.Empty:
                break
            if message is None:
                sys.exit(f"chat: the gateway exited before {what}")
            if wanted(message):
                return message
        sys.exit(f"chat: no {what} in {LIMIT}s")

    def event(self, kind: str, session: str | None = None) -> dict[str, Any]:
        def wanted(message: dict[str, Any]) -> bool:
            params = message.get("params") or {}
            return (
                message.get("method") == "event"
                and params.get("type") == kind
                and (session is None or params.get("session_id") == session)
            )

        return self.wait(wanted, kind)["params"]

    def call(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self.requests += 1
        number = self.requests
        request = {"jsonrpc": "2.0", "id": number, "method": method, "params": params}
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        answer = self.wait(
            lambda m: m.get("id") == number and "method" not in m, f"answer to {method}"
        )
        if "error" in answer:
            sys.exit(f"chat: {method} failed: {answer['error'].get('message')}")
        return answer.get("result") or {}

    def close(self) -> None:
        self.process.stdin.close()
        try:
            self.process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.process.kill()


def main(steps: list[str]) -> None:
    gateway = Gateway()
    try:
        gateway.event("gateway.ready")
        session = gateway.call("session.create", {})["session_id"]
        for step in steps:
            if step == "/new":
                session = gateway.call("session.create", {})["session_id"]
            elif step == "/compress":
                print(json.dumps(gateway.call("session.compress", {"session_id": session})))
            elif step.startswith("rpc:"):
                request = json.loads(step[4:])
                params = {"session_id": session, **request.get("params", {})}
                print(json.dumps(gateway.call(request["method"], params)))
            else:
                gateway.call("prompt.submit", {"session_id": session, "text": step})
                done = gateway.event("message.complete", session)
                print(done.get("payload", {}).get("text", ""))
    finally:
        gateway.close()


if __name__ == "__main__":
    main(sys.argv[1:])
