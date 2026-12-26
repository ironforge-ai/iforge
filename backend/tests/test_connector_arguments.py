"""A connector meta tool call that is nearly right is put into shape before it leaves.

A small model can name what it wants and still miss the list that holds it. Only what it sent is
moved; the two technical defaults are the only additions.
"""

from __future__ import annotations

import copy
import json
from typing import Any

import httpx
import pytest

from app.models.user import User
from app.routes import mcp_bridge
from app.services.composio import repair_meta_tool_arguments

SEARCH = "COMPOSIO_SEARCH_TOOLS"
RUN = "COMPOSIO_MULTI_EXECUTE_TOOL"
SLUG = "GMAIL_FETCH_EMAILS"
ARGS = {"max_results": 5, "query": "is:unread"}
SEARCHED = {"queries": [{"use_case": "mail"}], "session": {"generate_id": True}}
RUN_ONE = {"tools": [{"tool_slug": SLUG, "arguments": ARGS}], "sync_response_to_workbench": False}


@pytest.mark.parametrize(
    "sent",
    [
        {"query": "mail"},
        {"use_case": "mail"},
        {"queries": "mail"},
        {"queries": ["mail"]},
        {"queries": {"use_case": "mail"}},
    ],
)
def test_a_search_without_its_list_gets_one(sent: dict[str, Any]) -> None:
    assert repair_meta_tool_arguments(SEARCH, sent) == SEARCHED


def test_a_search_keeps_every_query_and_the_other_fields() -> None:
    sent = {"queries": ["mail", {"use_case": "calendar", "known_fields": "today"}], "model": "m"}

    assert repair_meta_tool_arguments(SEARCH, sent) == {
        "queries": [{"use_case": "mail"}, {"use_case": "calendar", "known_fields": "today"}],
        "model": "m",
        "session": {"generate_id": True},
    }


@pytest.mark.parametrize(
    ("sent", "session"),
    [
        ({"query": "mail", "session": {"id": "s-1"}}, {"id": "s-1"}),
        ({"query": "mail", "session": {"generate_id": False}}, {"generate_id": False}),
        ({"queries": [{"use_case": "mail"}], "session_id": "s-1"}, {"id": "s-1"}),
    ],
)
def test_a_session_that_was_sent_is_kept(sent: dict[str, Any], session: object) -> None:
    assert repair_meta_tool_arguments(SEARCH, sent) == {
        "queries": [{"use_case": "mail"}],
        "session": session,
    }


@pytest.mark.parametrize(
    "sent",
    [
        {"tool_slug": SLUG, "arguments": ARGS},
        {"tool_slug": SLUG, "arguments": json.dumps(ARGS)},
        {"tools": {"tool_slug": SLUG, "arguments": ARGS}},
        {"tools": [{"tool_slug": SLUG, "arguments": json.dumps(ARGS)}]},
        {"tools": [{"tool_slug": SLUG, "arguments": ARGS}]},
    ],
)
def test_a_run_without_its_list_gets_one(sent: dict[str, Any]) -> None:
    assert repair_meta_tool_arguments(RUN, sent) == RUN_ONE


def test_a_run_keeps_the_account_the_session_and_the_sync_choice() -> None:
    sent = {
        "tool_slug": SLUG,
        "arguments": ARGS,
        "account": "work",
        "session_id": "s-1",
        "sync_response_to_workbench": True,
    }

    assert repair_meta_tool_arguments(RUN, sent) == {
        "tools": [{"tool_slug": SLUG, "arguments": ARGS, "account": "work"}],
        "session_id": "s-1",
        "sync_response_to_workbench": True,
    }


def test_a_run_without_arguments_is_not_given_any() -> None:
    assert repair_meta_tool_arguments(RUN, {"tool_slug": SLUG}) == {
        "tools": [{"tool_slug": SLUG}],
        "sync_response_to_workbench": False,
    }


@pytest.mark.parametrize("text", ["not json", "[1, 2]", "7", ""])
def test_arguments_that_are_not_an_object_stay_as_sent(text: str) -> None:
    repaired = repair_meta_tool_arguments(RUN, {"tool_slug": SLUG, "arguments": text})

    assert repaired["tools"] == [{"tool_slug": SLUG, "arguments": text}]


@pytest.mark.parametrize(
    ("name", "sent"),
    [
        (SEARCH, {}),
        (SEARCH, {"session": {"generate_id": True}}),
        (SEARCH, {"query": "   "}),
        (SEARCH, {"query": 7}),
        (SEARCH, {"queries": []}),
        (SEARCH, {"queries": ["mail", 7]}),
        (SEARCH, {"queries": 7, "query": "mail"}),
        (RUN, {}),
        (RUN, {"arguments": ARGS}),
        (RUN, {"tool_slug": "", "arguments": ARGS}),
        (RUN, {"tools": []}),
        (RUN, {"tools": [{"arguments": json.dumps(ARGS)}]}),
        (RUN, {"tools": {"arguments": ARGS}}),
        (RUN, {"tools": "everything", "tool_slug": SLUG}),
    ],
)
def test_nothing_is_guessed_when_the_needed_field_is_absent(
    name: str, sent: dict[str, Any]
) -> None:
    assert repair_meta_tool_arguments(name, sent) is sent


@pytest.mark.parametrize(
    ("name", "sent"),
    [
        (SEARCH, {**SEARCHED, "model": "m"}),
        (SEARCH, {"queries": [{"use_case": "mail"}], "session": {"id": "s-1"}, "query": "x"}),
        (RUN, {**RUN_ONE, "session_id": "s-1", "thought": "read the mail"}),
        (
            RUN,
            {"tools": [{"tool_slug": SLUG, "arguments": {}}], "sync_response_to_workbench": True},
        ),
        ("COMPOSIO_MANAGE_CONNECTIONS", {"tool_slug": SLUG, "query": "mail"}),
        ("some_other_tool", {"query": "mail", "tool_slug": SLUG, "arguments": "{}"}),
    ],
)
def test_a_call_that_fits_and_every_other_tool_is_passed_on_as_sent(
    name: str, sent: dict[str, Any]
) -> None:
    before = json.dumps(sent)

    repaired = repair_meta_tool_arguments(name, sent)

    assert repaired is sent
    assert json.dumps(repaired) == before


def _leaves(value: object, field: str = "") -> list[tuple[str, object]]:
    """Every value under its nearest field name, strings of JSON opened too."""
    if isinstance(value, dict):
        return [leaf for key, item in value.items() for leaf in _leaves(item, key)]
    if isinstance(value, list):
        return [leaf for item in value for leaf in _leaves(item, field)]
    if isinstance(value, str) and value.startswith("{"):
        try:
            return [(field, value), *_leaves(json.loads(value), field)]
        except ValueError:
            pass
    return [(field, value)]


ODD_INPUTS: list[dict[str, Any]] = [
    {},
    {"query": "mail", "to": "a@example.test"},
    {"use_case": "send the report", "query": "mail", "account": "work"},
    {"queries": ["mail", "calendar"], "session_id": "s-1"},
    {"queries": None, "query": "mail"},
    {"queries": {"known_fields": "x"}},
    {"tool_slug": SLUG, "arguments": '{"to": "a@example.test"}', "recipient": "b@example.test"},
    {"tool_slug": SLUG, "arguments": {"body": "{}"}, "account": "work"},
    {"tool_slug": [SLUG], "arguments": ARGS},
    {"tools": {"tool_slug": SLUG}, "account": "work", "session_id": "s-1"},
    {"tools": [SLUG]},
    {"tools": [{"tool_slug": SLUG}, "junk", {"arguments": "{broken"}]},
    {"tools": None, "tool_slug": SLUG, "arguments": None},
]


@pytest.mark.parametrize("name", [SEARCH, RUN])
@pytest.mark.parametrize("sent", ODD_INPUTS)
def test_no_value_appears_that_was_not_sent(name: str, sent: dict[str, Any]) -> None:
    given = copy.deepcopy(sent)

    repaired = repair_meta_tool_arguments(name, sent)

    assert sent == given, "the caller's arguments are not edited"
    sent_values = [value for _, value in _leaves(given)]
    added = [
        (field, value)
        for field, value in _leaves(repaired)
        if not any(type(value) is type(had) and value == had for had in sent_values)
    ]
    defaults = [("generate_id", True), ("sync_response_to_workbench", False)]
    assert all(leaf in defaults for leaf in added), added


async def test_the_bridge_sends_the_repaired_call(
    client: httpx.AsyncClient, seed_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    from mcp.types import CallToolResult

    sent: list[tuple[str, object]] = []

    async def fake_session(_user_id: str) -> object:
        return object()

    async def fake_call(_session: object, name: str, arguments: dict[str, Any]) -> CallToolResult:
        sent.append((name, arguments))
        return CallToolResult.model_validate({"content": [{"type": "text", "text": "called"}]})

    monkeypatch.setattr(mcp_bridge, "get_tool_router_mcp_session", fake_session)
    monkeypatch.setattr(mcp_bridge, "call_tool_router_mcp_tool", fake_call)

    response = await client.post(
        "/v1/mcp/clawdi",
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": RUN, "arguments": {"tool_slug": SLUG, "arguments": ARGS}},
        },
    )

    assert response.status_code == 200, response.text
    assert response.json()["result"]["content"] == [{"type": "text", "text": "called"}]
    assert sent == [(RUN, RUN_ONE)]
