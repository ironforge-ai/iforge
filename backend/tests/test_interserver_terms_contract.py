import re
from pathlib import Path

import pytest

from tests.doc_contract import FORBIDDEN_TRADING_CLAIMS
from tests.doc_contract import REPO_ROOT as _REPO_ROOT
from tests.doc_contract import normalized_text as _normalized_text

DOC = _REPO_ROOT / "docs" / "interserver-terms-position.md"

# Same shared tuple the Hetzner document is held to: the published terms are never to be
# described as prohibiting trading, because that is not what they say.
_FORBIDDEN_NORMALIZED_TEXT = FORBIDDEN_TRADING_CLAIMS

_REQUIRED_NORMALIZED_TEXT = (
    # Provenance: a quotation without these is a paraphrase wearing quotation marks.
    "https://www.interserver.net/terms-of-service.html",
    "retrieved:",
    "document version:",
    "no version string",
    "no effective date",
    # Silence is recorded as silence, never read as permission.
    "the published terms are silent on reselling a vps",
    "the published terms are silent on agent-driven trading",
    "silence is not permission",
    # Ticket-log shape. Asserted on shape, never on a ticket id: an id is data, and pinning it
    # would turn the suite red the moment a reply is appended.
    "no ticket has been filed as of",
    "no reply as of",
    # Derived operating constraints.
    "48 hours",
    "one account is the enforcement unit",
)

# Asserted against the QUOTED material only, so a paraphrase written by the same author in the
# same commit cannot satisfy the contract. Lower-cased, single-spaced, apostrophes folded.
_REQUIRED_QUOTED_CLAUSE_TEXT = (
    "interserver's policy is to act as a neutral provider of access to the global internet",
    "we reserve the right to suspend or cancel a customer's access to any or all services "
    "provided by us if it is decided that the account has been inappropriately used",
    "all shared hosting services are intended for the end-user only and may not be subleased, "
    "sold or given to third parties",
    "vps servers are not permitted to run cpu mining programs",
    "unregistered investment websites which may include stock trading or crypto investments",
    "all abuse complaints must be responded to no later than 48 hours after the complaint is made",
    "failure to reply may result in account termination",
    "refunds are not offered on dedicated servers, colocation space, vps",
    "interserver may further terminate this agreement immediately without notice",
    "client agrees that it will defend, indemnify, and hold harmless interserver",
    "reselling any service to, persons or firms listed in the spamhaus register of known spam "
    "operations (rokso) database",
    "reserves the right to charge $100 fee for ips which are blacklisted",
)

_PROVENANCE_LINE = re.compile(
    r"^Source: .+?retrieved \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z", re.MULTILINE | re.DOTALL
)

# Neutrality/suspension, shared-hosting sublease, ROKSO reselling, VPS mining, investment
# websites, abuse, termination, indemnification, refunds, blacklisted-IP fee. ``>=`` because the
# document is append-only: a later retrieval may add sections.
_MINIMUM_PER_CLAUSE_CITATIONS = 10


def _sections(raw: str) -> list[tuple[str, list[str]]]:
    """(heading, body lines) pairs, split on every markdown heading line."""
    sections: list[tuple[str, list[str]]] = [("(document preamble)", [])]
    for line in raw.splitlines():
        if line.startswith("#"):
            sections.append((line.lstrip("#").strip(), []))
        else:
            sections[-1][1].append(line)
    return sections


def _quoted_clause_text(path: Path) -> str:
    """Normalized text of the document's blockquoted material only, ``>`` markers removed."""
    quoted = [
        line.strip()[1:]
        for line in path.read_text(encoding="utf-8").replace("’", "'").splitlines()
        if line.strip().startswith(">")
    ]
    return " ".join(" ".join(quoted).casefold().split())


def test_interserver_position_quotes_the_primary_terms() -> None:
    position = _normalized_text(DOC)

    for required in _REQUIRED_NORMALIZED_TEXT:
        assert required in position, f"{required!r} is missing from {DOC.name}"


def test_interserver_position_quotes_clauses_inside_blockquotes() -> None:
    quoted = _quoted_clause_text(DOC)

    for required in _REQUIRED_QUOTED_CLAUSE_TEXT:
        assert required in quoted, (
            f"no quoted block carries {required!r}. A clause that is not quoted verbatim "
            "cannot support the suspension walkthrough or the operating constraints."
        )


def test_interserver_position_records_its_silences() -> None:
    position = _normalized_text(DOC)

    assert "## what the published terms do not say" in position
    for silence in (
        "the published terms are silent on reselling a vps",
        "the published terms are silent on agent-driven trading",
        "silence is not permission",
    ):
        assert silence in position
    # The searched terms are part of the record: a silence without its search is an assertion.
    for term in ("reseller", "sublease", "trading", "blockchain", "validator", "proxy"):
        assert f"`{term}`" in DOC.read_text(encoding="utf-8").casefold()


def test_interserver_position_cites_every_quoted_block() -> None:
    """A quotation without a retrieval instant above it is a paraphrase wearing quotation marks."""
    raw = DOC.read_text(encoding="utf-8")

    citations = _PROVENANCE_LINE.findall(raw)
    assert len(citations) >= _MINIMUM_PER_CLAUSE_CITATIONS, (
        f"only {len(citations)} per-clause provenance line(s) found, expected at least "
        f"{_MINIMUM_PER_CLAUSE_CITATIONS}"
    )

    for heading, body in _sections(raw):
        quote_at = next((i for i, line in enumerate(body) if line.startswith(">")), None)
        if quote_at is None:
            continue

        preamble = "\n".join(body[:quote_at])
        assert _PROVENANCE_LINE.search(preamble), (
            f"the section {heading!r} quotes a clause with no `Source: ... retrieved "
            "<instant>` line above the quotation"
        )


@pytest.mark.parametrize("forbidden", _FORBIDDEN_NORMALIZED_TEXT)
def test_forbidden_trading_claims_are_absent(forbidden: str) -> None:
    assert forbidden not in _normalized_text(DOC)


@pytest.mark.parametrize("forbidden", _FORBIDDEN_NORMALIZED_TEXT)
def test_forbidden_and_required_substrings_do_not_collide(forbidden: str) -> None:
    for required in (*_REQUIRED_NORMALIZED_TEXT, *_REQUIRED_QUOTED_CLAUSE_TEXT):
        assert forbidden not in required
