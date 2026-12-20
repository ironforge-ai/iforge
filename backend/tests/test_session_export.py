"""Export front matter names iforge as the source of an exported session."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

from app.models.session import Session
from app.services.session_export import session_share_to_markdown, session_to_markdown


def _first_front_matter_lines(markdown: str) -> list[str]:
    lines = markdown.splitlines()
    assert lines[0] == "---"
    return lines[1 : lines.index("---", 1)]


def test_owner_export_front_matter_opens_with_the_iforge_source() -> None:
    session = Session(
        local_session_id="local-1",
        started_at=datetime(2026, 12, 19, tzinfo=UTC),
        message_count=0,
    )

    front_matter = _first_front_matter_lines(session_to_markdown(session, []))

    assert front_matter[0] == 'source: "iforge-session"'
    assert not any(line.startswith("url:") for line in front_matter)


def test_shared_export_front_matter_opens_with_the_iforge_source_and_keeps_its_url() -> None:
    share_id = uuid4()

    front_matter = _first_front_matter_lines(
        session_share_to_markdown(
            share_id=share_id,
            title="Shared",
            agent_type=None,
            model=None,
            started_at="2026-12-19T00:00:00+00:00",
            message_count=0,
            messages=[],
        )
    )

    assert front_matter[0] == 'source: "iforge-shared-session"'
    assert front_matter[1].startswith("url: ")
    assert str(share_id) in front_matter[1]
