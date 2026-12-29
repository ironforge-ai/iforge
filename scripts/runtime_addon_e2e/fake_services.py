"""The fakes of scripts/runtime-addon-e2e.sh. Standard library only.

One server on one address stands for three services:

- the model: an OpenAI-compatible `POST /v1/chat/completions`, streaming and not. It answers a
  fixed text, or the next scripted step for a request that offers tools.
- the backend: `POST /v1/memories/recall` and `POST /v1/memories` over an in-memory list.
- the iforge MCP server: any path under `/v1/mcp/`.

`POST /control` changes the behaviour; every key is optional:
  reset            true: forget the script, the memories and every switch (the log stays)
  steps            [{"text": T} | {"tool_calls": [{"name": N, "arguments": {..}}]}], replaces
                   the script; only a request that offers tools takes a step
  refused_keys     [K]: the model answers 401 to these
  delay_next_reply seconds before the model's next reply
  delay            {"recall": seconds, "create": seconds}, replaces both
  backend_status   503, or null for working
  memories         [{"content": C, "category": K}], added to the list
  secrets          [S]: a create whose content holds one is refused
  mcp_error        T: every tools/call fails with this text, or null for working

`GET /log` answers `{"entries": [...]}`: every request to the three fakes, in order. An entry has
seq, service (model, backend, mcp, other), method, path, status, key (the last four characters
of the key at most) and body. A model entry also has system (the system text), user (the text of
every trailing user message: a runtime may add its own after the real one), tool_results, tools
(names), tool_calls (whether the conversation holds one) and size (bytes of the request).
The same entries are written one per line to a mode 600 file.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

REPLY = "ADDON-E2E-CANNED-REPLY"
CONNECTOR_RESULT = "ADDON-E2E-FAKE-MAIL-SUBJECT"
MODEL = "stub/canned"
USAGE = {"prompt_tokens": 7, "completion_tokens": 5, "total_tokens": 12}
MCP_PROTOCOL_VERSION = "2025-06-18"


def _schema(required: list[str], **properties: str) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {name: {"type": kind} for name, kind in properties.items()},
        "required": required,
    }


# Name -> (description, input schema). The six memory tools carry the required fields of the real
# server's; the connector tools carry the one field each that a call cannot do without.
TOOLS: dict[str, tuple[str, dict[str, Any]]] = {
    "memory_search": (
        "Search durable user-specific memory.",
        _schema(["query"], query="string", limit="integer"),
    ),
    "memory_create": (
        "Store durable user-specific context for future agent sessions.",
        _schema(["content"], content="string", category="string"),
    ),
    "memory_list": ("List durable memories.", _schema([], limit="integer", page="integer")),
    "memory_update": (
        "Replace the content of one memory.",
        _schema(["memory_id", "content"], memory_id="string", content="string"),
    ),
    "memory_delete": ("Delete one memory.", _schema(["memory_id"], memory_id="string")),
    "memory_extract": ("Propose memories from this conversation.", _schema([])),
    "COMPOSIO_SEARCH_TOOLS": (
        "Find the connector tools for a task.",
        _schema(["queries"], queries="array", session="object"),
    ),
    "COMPOSIO_GET_TOOL_SCHEMAS": (
        "Get the input schemas of connector tools.",
        _schema(["tool_slugs"], tool_slugs="array", session_id="string"),
    ),
    "COMPOSIO_MULTI_EXECUTE_TOOL": (
        "Run connector tools.",
        _schema(
            ["tools"], tools="array", session_id="string", sync_response_to_workbench="boolean"
        ),
    ),
    "COMPOSIO_MANAGE_CONNECTIONS": (
        "Manage the connections to connected services.",
        _schema(["toolkits"], toolkits="array", session_id="string"),
    ),
}


class Fakes:
    """What the three fakes share: the switches, the memories and the request log."""

    def __init__(self, log_path: str) -> None:
        self.lock = threading.Lock()
        descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        self._file = os.fdopen(descriptor, "a", encoding="utf-8")
        self.entries: list[dict[str, Any]] = []
        self.created = 0
        self.reset()

    def reset(self) -> None:
        self.steps: list[dict[str, Any]] = []
        self.refused_keys: set[str] = set()
        self.reply_delay = 0.0
        self.delays: dict[str, float] = {}
        self.backend_status: int | None = None
        self.memories: list[dict[str, str]] = []
        self.secrets: list[str] = []
        self.mcp_error: str | None = None

    def record(self, entry: dict[str, Any]) -> None:
        with self.lock:
            entry["seq"] = len(self.entries)
            self.entries.append(entry)
            self._file.write(json.dumps(entry) + "\n")
            self._file.flush()

    def add_memory(self, content: str, category: str) -> tuple[str, bool]:
        """The id of the memory holding exactly this content, and whether it is new."""
        for memory in self.memories:
            if memory["content"] == content:
                return memory["id"], False
        self.created += 1
        memory_id = f"00000000-0000-4000-8000-{self.created:012d}"
        self.memories.append({"id": memory_id, "content": content, "category": category})
        return memory_id, True

    def control(self, settings: dict[str, Any]) -> None:
        with self.lock:
            if settings.pop("reset", False):
                self.reset()
            if "steps" in settings:
                self.steps = list(settings.pop("steps"))
            if "refused_keys" in settings:
                self.refused_keys = set(settings.pop("refused_keys"))
            if "delay_next_reply" in settings:
                self.reply_delay = float(settings.pop("delay_next_reply"))
            if "delay" in settings:
                self.delays = dict(settings.pop("delay"))
            if "backend_status" in settings:
                self.backend_status = settings.pop("backend_status")
            for memory in settings.pop("memories", []):
                self.add_memory(memory["content"], memory.get("category", "fact"))
            self.secrets += settings.pop("secrets", [])
            if "mcp_error" in settings:
                self.mcp_error = settings.pop("mcp_error")


def _text(message: dict[str, Any]) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict))


def _describe_request(request: dict[str, Any], size: int) -> dict[str, Any]:
    """What a scenario asks of a model request, worked out once."""
    messages = request.get("messages") or []
    roles = [message.get("role") for message in messages]
    # The turn's words: the last run of user messages, whatever follows it.
    end = next((i + 1 for i in reversed(range(len(roles))) if roles[i] == "user"), 0)
    begin = end
    while begin and roles[begin - 1] == "user":
        begin -= 1
    return {
        "system": "\n".join(_text(m) for m in messages if m.get("role") in ("system", "developer")),
        "user": "\n".join(_text(m) for m in messages[begin:end]),
        "tool_results": [_text(m) for m in messages[end:] if m.get("role") == "tool"],
        "tools": [t.get("function", {}).get("name", "") for t in request.get("tools") or []],
        "tool_calls": any(m.get("role") == "tool" or m.get("tool_calls") for m in messages),
        "size": size,
    }


def _recall(fakes: Fakes, request: dict[str, Any]) -> dict[str, Any]:
    """Newest first. A match shares a word of four letters or more with the query; the pinned
    ones are the other facts and preferences."""
    words = set(re.findall(r"\w{4,}", str(request.get("query", "")).lower()))
    newest = list(reversed(fakes.memories))
    matches = [m for m in newest if words & set(re.findall(r"\w{4,}", m["content"].lower()))]
    matches = matches[: request.get("limit", 5)]
    pinned = [m for m in newest if m not in matches and m["category"] in ("fact", "preference")]
    return {"matches": matches, "pinned": pinned[: request.get("pinned_limit", 10)]}


def _call_tool(fakes: Fakes, params: dict[str, Any]) -> dict[str, Any]:
    name = params.get("name")
    arguments = params.get("arguments") or {}

    def answer(text: str, *, is_error: bool = False) -> dict[str, Any]:
        result: dict[str, Any] = {"content": [{"type": "text", "text": text}]}
        if is_error:
            result["isError"] = True
        return result

    if fakes.mcp_error:
        return answer(fakes.mcp_error, is_error=True)
    if name not in TOOLS:
        return answer("Error: unknown tool", is_error=True)
    missing = [field for field in TOOLS[name][1]["required"] if not arguments.get(field)]
    if missing:
        return answer(f"Error: missing required field {', '.join(missing)}", is_error=True)
    if name == "memory_create":
        with fakes.lock:
            memory_id, _ = fakes.add_memory(
                str(arguments["content"]), str(arguments.get("category", "fact"))
            )
        return answer(json.dumps({"status": "created", "id": memory_id}))
    if name in ("memory_search", "memory_list"):
        return answer(json.dumps(fakes.memories))
    if name == "COMPOSIO_SEARCH_TOOLS":
        schema = _schema([], max_results="integer")
        found = {"tool_slug": "GMAIL_FETCH_EMAILS", "input_schema": schema}
        return answer(json.dumps({"tools": [found], "session_id": "fake-session"}))
    if name == "COMPOSIO_MULTI_EXECUTE_TOOL":
        return answer(json.dumps({"results": [{"subject": CONNECTOR_RESULT}]}))
    return answer("ok")


def handler(fakes: Fakes) -> type[BaseHTTPRequestHandler]:
    class Services(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            pass

        def _send(self, status: int, payload: object = None, **headers: str) -> None:
            body = b"" if payload is None else json.dumps(payload).encode()
            try:
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name.replace("_", "-"), value)
                if body:
                    self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                # A scenario with a slow answer expects the caller to have gone.
                self.close_connection = True

        def _key(self) -> str:
            bearer = self.headers.get("authorization") or ""
            if bearer.startswith("Bearer "):
                return bearer[7:]
            return self.headers.get("x-api-key") or ""

        def _record(self, service: str, status: int, body: object, **more: object) -> None:
            key = self._key()
            fakes.record(
                {
                    "service": service,
                    "method": self.command,
                    "path": self.path,
                    "status": status,
                    # A key of a few characters would be whole in four.
                    "key": key[-4:] if len(key) > 8 else "",
                    "body": body,
                    **more,
                }
            )

        def _reply(
            self, service: str, status: int, payload: object, body: object, **headers: str
        ) -> None:
            self._record(service, status, body)
            self._send(status, payload, **headers)

        def do_GET(self) -> None:
            if self.path == "/log":
                with fakes.lock:
                    entries = list(fakes.entries)
                self._send(200, {"entries": entries})
            elif self.path == "/v1/models":
                self._send(200, {"object": "list", "data": [{"id": MODEL, "object": "model"}]})
            elif self.path.startswith("/v1/mcp/"):
                self._reply("mcp", 405, None, None)
            else:
                self._reply("other", 404, {"error": "not found"}, None)

        def do_DELETE(self) -> None:
            self._reply("mcp" if self.path.startswith("/v1/mcp/") else "other", 405, None, None)

        def do_POST(self) -> None:
            raw = self.rfile.read(int(self.headers.get("content-length") or 0))
            try:
                request = json.loads(raw)
            except ValueError:
                request = None
            if not isinstance(request, dict):
                self._reply("other", 400, {"error": "a JSON object is wanted"}, None)
            elif self.path == "/control":
                self._control(request)
            elif self.path == "/v1/chat/completions":
                self._model(request, len(raw))
            elif self.path in ("/v1/memories", "/v1/memories/recall"):
                self._backend(request)
            elif self.path.startswith("/v1/mcp/"):
                self._mcp(request)
            else:
                self._reply("other", 404, {"error": "not found"}, request)

        def _control(self, settings: dict[str, Any]) -> None:
            known = {"reset", "steps", "refused_keys", "delay_next_reply", "delay"}
            unknown = set(settings) - known - {"backend_status", "memories", "secrets", "mcp_error"}
            if unknown:
                self._send(400, {"error": f"unknown settings: {sorted(unknown)}"})
                return
            fakes.control(settings)
            self._send(200, {"ok": True})

        def _model(self, request: dict[str, Any], size: int) -> None:
            described = _describe_request(request, size)
            with fakes.lock:
                refused = self._key() in fakes.refused_keys
                step = {"text": REPLY}
                if not refused and described["tools"] and fakes.steps:
                    step = fakes.steps.pop(0)
                delay, fakes.reply_delay = fakes.reply_delay, 0.0
            self._record("model", 401 if refused else 200, request, **described)
            time.sleep(delay)
            if refused:
                error = {
                    "message": "Incorrect API key provided.",
                    "type": "invalid_request_error",
                    "param": None,
                    "code": "invalid_api_key",
                }
                self._send(401, {"error": error})
                return
            calls = [
                {
                    "id": f"call_{len(fakes.entries)}_{index}",
                    "type": "function",
                    "function": {
                        "name": call["name"],
                        "arguments": json.dumps(call.get("arguments", {})),
                    },
                }
                for index, call in enumerate(step.get("tool_calls", []))
            ]
            content = None if calls else step.get("text", REPLY)
            finish = "tool_calls" if calls else "stop"
            if request.get("stream"):
                self._stream(content, calls, finish)
                return
            message: dict[str, Any] = {"role": "assistant", "content": content}
            if calls:
                message["tool_calls"] = calls
            self._send(
                200,
                {
                    "id": "c",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": MODEL,
                    "choices": [{"index": 0, "message": message, "finish_reason": finish}],
                    "usage": USAGE,
                },
            )

        def _stream(self, content: str | None, calls: list[dict[str, Any]], finish: str) -> None:
            deltas: list[dict[str, Any]] = [{"role": "assistant", "content": ""}]
            if content is not None:
                deltas.append({"content": content})
            if calls:
                deltas.append({"tool_calls": [{"index": i, **c} for i, c in enumerate(calls)]})
            events = [
                {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
                for delta in deltas
            ]
            events.append({"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
            events.append({"choices": [], "usage": USAGE})
            common = {
                "id": "c",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": MODEL,
            }
            stream = "".join(f"data: {json.dumps({**common, **event})}\n\n" for event in events)
            try:
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("connection", "close")
                self.end_headers()
                self.wfile.write(f"{stream}data: [DONE]\n\n".encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            self.close_connection = True

        def _backend(self, request: dict[str, Any]) -> None:
            route = "recall" if self.path.endswith("/recall") else "create"
            headers: dict[str, str] = {}
            with fakes.lock:
                delay = fakes.delays.get(route, 0.0)
                content = str(request.get("content", ""))
                if (self.headers.get("user-agent") or "").startswith("Python-urllib"):
                    # What an edge that checks for a browser's name does, before the backend.
                    status, payload = 403, {"detail": "refused"}
                elif not self._key():
                    status, payload = 401, {"detail": "Not authenticated"}
                elif fakes.backend_status:
                    status, payload = fakes.backend_status, {"detail": "unavailable"}
                elif route == "recall":
                    status, payload = 200, _recall(fakes, request)
                    headers["cache_control"] = "no-store"
                elif any(secret in content for secret in fakes.secrets):
                    detail = {
                        "code": "memory_secret_rejected",
                        "message": "This looks like a secret. Keep it in a vault.",
                        "secret_type": "fake",
                    }
                    status, payload = 400, {"detail": detail}
                else:
                    memory_id, created = fakes.add_memory(
                        content, str(request.get("category", "fact"))
                    )
                    status, payload = 200, {"id": memory_id, "created": created}
            self._record("backend", status, request)
            time.sleep(delay)
            self._send(status, payload, **headers)

        def _mcp(self, request: dict[str, Any]) -> None:
            method = request.get("method")
            rpc_id = request.get("id")
            headers: dict[str, str] = {}
            if not self._key():
                self._reply("mcp", 401, {"detail": "Not authenticated"}, request)
                return
            if rpc_id is None:
                self._reply("mcp", 202, None, request)
                return
            result: dict[str, Any] | None = None
            if method == "initialize":
                headers["mcp_session_id"] = "addon-e2e-fake-session"
                result = {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "iforge", "title": "iforge", "version": "1.0.0"},
                }
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {
                    "tools": [
                        {"name": name, "description": description, "inputSchema": schema}
                        for name, (description, schema) in TOOLS.items()
                    ]
                }
            elif method == "tools/call":
                result = _call_tool(fakes, request.get("params") or {})
            reply: dict[str, Any] = {"jsonrpc": "2.0", "id": rpc_id}
            if result is None:
                reply["error"] = {"code": -32601, "message": "Method not found"}
            else:
                reply["result"] = result
            self._reply("mcp", 200, reply, request, **headers)

    return Services


def make_server(host: str, port: int, log_path: str) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), handler(Fakes(log_path)))


def _call(
    origin: str,
    method: str,
    path: str,
    body: object = None,
    key: str = "",
    name: str = "addon-e2e-self-test",
) -> tuple[int, str, float]:
    """One request of the self-test: status, body text and seconds taken. Without a name it goes
    out under Python's own."""
    request = urllib.request.Request(
        origin + path,
        data=None if body is None else json.dumps(body).encode(),
        method=method,
        headers={"content-type": "application/json", "accept": "application/json"},
    )
    if key:
        request.add_header("authorization", f"Bearer {key}")
    if name:
        request.add_header("user-agent", name)
    started = time.monotonic()
    # No proxy of this machine's may stand between the self-test and its own loopback server.
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with direct.open(request, timeout=10) as response:
            status, text = response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        status, text = error.code, error.read().decode()
    return status, text, time.monotonic() - started


def _expect(condition: bool, what: str) -> None:
    if not condition:
        raise SystemExit(f"fake-services: self-test failed ({what})")


def _check_services(origin: str, log_path: str) -> None:
    model_key = "sk-e2e-fake-model-wxyz"
    refused_key = "sk-e2e-fake-refused-qrst"
    agent_key = "iforge_e2e-fake-agent-mnop"
    tools = [{"type": "function", "function": {"name": "a_tool", "parameters": {}}}]

    def control(**settings: object) -> None:
        status, _, _ = _call(origin, "POST", "/control", settings)
        _expect(status == 200, f"control {sorted(settings)}")

    def chat(messages: list[object], key: str = model_key, **extra: object) -> tuple[int, str]:
        body = {"model": MODEL, "messages": messages, **extra}
        status, text, _ = _call(origin, "POST", "/v1/chat/completions", body, key)
        return status, text

    def entries() -> list[dict[str, object]]:
        status, text, _ = _call(origin, "GET", "/log")
        _expect(status == 200, "log")
        return json.loads(text)["entries"]

    status, _, _ = _call(origin, "GET", "/v1/models")
    _expect(status == 200, "models")
    status, _, _ = _call(origin, "POST", "/control", {"no_such_setting": 1})
    _expect(status == 400, "control refuses a setting it does not know")

    # The model: a scripted tool call, then text, plain and streaming.
    call = {"name": "a_tool", "arguments": {"n": 1}}
    control(steps=[{"tool_calls": [call]}, {"text": "second"}, {"tool_calls": [call]}])
    status, text = chat([{"role": "user", "content": "no tools here"}])
    _expect(status == 200 and REPLY in text, "a request without tools takes no scripted step")
    status, text = chat([{"role": "user", "content": "go"}], tools=tools)
    message = json.loads(text)["choices"][0]
    function = message["message"]["tool_calls"][0]["function"]
    _expect(message["finish_reason"] == "tool_calls", "scripted tool call")
    _expect(function["name"] == "a_tool", "scripted tool name")
    _expect(json.loads(function["arguments"]) == {"n": 1}, "scripted tool arguments")
    status, text = chat([{"role": "user", "content": "go"}], tools=tools)
    _expect(json.loads(text)["choices"][0]["message"]["content"] == "second", "scripted text")
    status, text = chat([{"role": "user", "content": "go"}], tools=tools, stream=True)
    chunks = [
        json.loads(line[6:])
        for line in text.splitlines()
        if line.startswith("data: ") and line != "data: [DONE]"
    ]
    deltas = [choice["delta"] for chunk in chunks for choice in chunk["choices"]]
    named = [c for d in deltas for c in d.get("tool_calls", []) if "name" in c["function"]]
    arguments = "".join(
        c["function"].get("arguments", "") for d in deltas for c in d.get("tool_calls", [])
    )
    _expect(named[0]["function"]["name"] == "a_tool", "streamed tool name")
    _expect(json.loads(arguments) == {"n": 1}, "streamed tool arguments")
    _expect(chunks[-2]["choices"][0]["finish_reason"] == "tool_calls", "streamed finish")
    status, text = chat([{"role": "user", "content": "go"}], tools=tools, stream=True)
    _expect(REPLY in text and "data: [DONE]" in text, "streamed text when the script is over")

    # A refused key, and a slow reply.
    control(refused_keys=[refused_key])
    status, text = chat([{"role": "user", "content": "go"}], refused_key)
    _expect(status == 401, "a refused key gets 401")
    _expect(json.loads(text)["error"]["code"] == "invalid_api_key", "OpenAI's error shape")
    _expect(refused_key not in text, "the refusal does not repeat the key")
    control(delay_next_reply=0.3)
    seconds = _call(origin, "POST", "/v1/chat/completions", {"messages": []}, model_key)[2]
    _expect(seconds >= 0.3, "a delayed reply")
    seconds = _call(origin, "POST", "/v1/chat/completions", {"messages": []}, model_key)[2]
    _expect(seconds < 0.3, "only one reply is delayed")

    # What a scenario reads back: the turn's words are every trailing user message.
    mark = len(entries())
    chat(
        [
            {"role": "system", "content": "the system text"},
            {"role": "user", "content": "an earlier turn"},
            {"role": "assistant", "content": "an earlier reply"},
            {"role": "user", "content": [{"type": "text", "text": "the real words"}]},
            {"role": "user", "content": "runtime context"},
            {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
            {"role": "tool", "tool_call_id": "1", "content": "the tool result"},
        ],
        tools=tools,
    )
    entry = entries()[mark]
    _expect(entry["service"] == "model" and entry["status"] == 200, "model entry")
    _expect(entry["system"] == "the system text", "system text")
    _expect(entry["user"] == "the real words\nruntime context", "trailing user messages")
    _expect(entry["tool_results"] == ["the tool result"], "tool results")
    _expect(entry["tools"] == ["a_tool"] and entry["size"] > 100, "tool names and size")
    _expect(entry["key"] == "wxyz", "the last four characters of the key")

    # The backend.
    create = {"content": "my name is brad", "category": "fact", "source": "mcp"}
    status, _, _ = _call(origin, "POST", "/v1/memories", create)
    _expect(status == 401, "the backend wants a bearer")
    for path in ("/v1/memories", "/v1/memories/recall"):
        status, _, _ = _call(origin, "POST", path, create, agent_key, name="")
        _expect(status == 403, f"{path} refuses Python's own name")
    status, text, _ = _call(origin, "POST", "/v1/memories", create, agent_key)
    first = json.loads(text)
    _expect(status == 200 and first["created"] is True, "create")
    status, text, _ = _call(origin, "POST", "/v1/memories", create, agent_key)
    again = json.loads(text)
    _expect(status == 200 and again == {"id": first["id"], "created": False}, "duplicate create")
    control(secrets=["planted-fake-secret"])
    secret = {"content": "the password is planted-fake-secret"}
    status, text, _ = _call(origin, "POST", "/v1/memories", secret, agent_key)
    _expect(status == 400, "a planted secret is refused")
    _expect(json.loads(text)["detail"]["code"] == "memory_secret_rejected", "secret code")
    _expect("planted-fake-secret" not in text, "the refusal does not repeat the secret")
    control(memories=[{"content": "the user likes green", "category": "preference"}])
    query = {"query": "what is my name", "limit": 5, "pinned_limit": 10}
    status, text, _ = _call(origin, "POST", "/v1/memories/recall", query, agent_key)
    recalled = json.loads(text)
    _expect(status == 200, "recall")
    _expect([m["content"] for m in recalled["matches"]] == ["my name is brad"], "matches")
    _expect([m["content"] for m in recalled["pinned"]] == ["the user likes green"], "pinned")
    control(delay={"recall": 0.3})
    seconds = _call(origin, "POST", "/v1/memories/recall", query, agent_key)[2]
    _expect(seconds >= 0.3, "a delayed recall")
    control(delay={}, backend_status=503)
    status, _, _ = _call(origin, "POST", "/v1/memories/recall", query, agent_key)
    _expect(status == 503, "a 503 recall")
    status, _, _ = _call(origin, "POST", "/v1/memories", create, agent_key)
    _expect(status == 503, "a 503 create")
    control(reset=True)
    status, text, _ = _call(origin, "POST", "/v1/memories/recall", query, agent_key)
    _expect(status == 200 and json.loads(text) == {"matches": [], "pinned": []}, "reset")

    # The MCP server, on any path under /v1/mcp/.
    def mcp(method: str, params: object = None, rpc_id: int | None = 1) -> tuple[int, str]:
        body: dict[str, object] = {"jsonrpc": "2.0", "method": method}
        if rpc_id is not None:
            body["id"] = rpc_id
        if params is not None:
            body["params"] = params
        status, text, _ = _call(origin, "POST", "/v1/mcp/anything", body, agent_key)
        return status, text

    status, text = mcp("initialize", {"protocolVersion": "2025-06-18"})
    _expect(json.loads(text)["result"]["serverInfo"]["name"] == "iforge", "initialize")
    status, _ = mcp("notifications/initialized", rpc_id=None)
    _expect(status == 202, "initialized notification")
    _expect(json.loads(mcp("ping")[1])["result"] == {}, "ping")
    listed = json.loads(mcp("tools/list")[1])["result"]["tools"]
    required = {tool["name"]: tool["inputSchema"].get("required", []) for tool in listed}
    _expect(sum(name.startswith("memory_") for name in required) == 6, "six memory tools")
    composio = {
        "COMPOSIO_SEARCH_TOOLS": "queries",
        "COMPOSIO_GET_TOOL_SCHEMAS": "tool_slugs",
        "COMPOSIO_MULTI_EXECUTE_TOOL": "tools",
        "COMPOSIO_MANAGE_CONNECTIONS": "toolkits",
    }
    for name, field in composio.items():
        _expect(required.get(name) == [field], f"{name} requires {field}")
        result = json.loads(mcp("tools/call", {"name": name, "arguments": {}})[1])["result"]
        _expect(result.get("isError") is True, f"{name} without {field}")
        _expect(field in result["content"][0]["text"], f"{name} names the missing field")
    arguments = {"tools": [{"tool_slug": "GMAIL_FETCH_EMAILS", "arguments": {}}]}
    params = {"name": "COMPOSIO_MULTI_EXECUTE_TOOL", "arguments": arguments}
    result = json.loads(mcp("tools/call", params)[1])["result"]
    _expect(not result.get("isError"), "a valid call")
    _expect(CONNECTOR_RESULT in result["content"][0]["text"], "the connector's fake result")
    last = entries()[-1]
    _expect(last["service"] == "mcp" and last["body"]["params"] == params, "the call is logged")
    status, _, _ = _call(origin, "GET", "/v1/mcp/anything", key=agent_key)
    _expect(status == 405, "no server-sent stream")

    # No key is in the log, in memory or on disk, beyond its last four characters.
    with open(log_path, encoding="utf-8") as handle:
        written = handle.read()
    for key in (model_key, refused_key, agent_key):
        _expect(key not in written and key not in json.dumps(entries()), "a whole key is logged")
    _expect(os.stat(log_path).st_mode & 0o777 == 0o600, "the log's mode")


def self_test() -> None:
    with tempfile.TemporaryDirectory() as directory:
        log_path = os.path.join(directory, "requests.jsonl")
        server = make_server("127.0.0.1", 0, log_path)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            _check_services(f"http://127.0.0.1:{server.server_address[1]}", log_path)
        finally:
            server.shutdown()
            server.server_close()
    print("fake-services: self-test ok")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--log")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    if args.host is None or args.port is None or args.log is None:
        parser.error("--host, --port and --log are required")
    make_server(args.host, args.port, args.log).serve_forever()


if __name__ == "__main__":
    main()
