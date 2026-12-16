import re
from pathlib import Path

import pytest

from tests.doc_contract import FORBIDDEN_TRADING_CLAIMS
from tests.doc_contract import REPO_ROOT as _REPO_ROOT
from tests.doc_contract import normalized_text as _normalized_text

DOC = _REPO_ROOT / "docs" / "synteq-terms-position.md"

# Same shared tuple the Hetzner and InterServer documents are held to: the published terms are
# never to be described as prohibiting trading, because that is not what they say.
_FORBIDDEN_NORMALIZED_TEXT = FORBIDDEN_TRADING_CLAIMS

_REQUIRED_NORMALIZED_TEXT = (
    # Provenance: a quotation without these is a paraphrase wearing quotation marks.
    "https://synteq.com/legal/tos",
    "https://synteq.com/legal/aup",
    "retrieved:",
    "document version:",
    "last updated",
    # The reseller clause leaves "authorized" undefined; the document says so, and says that the
    # terms never reach agents or trading. Silence is recorded as silence, never read as permission.
    "the published terms do not define an authorized reseller",
    "the published terms are silent on agent-driven trading",
    "silence is not permission",
    # Ticket-log shape. Asserted on shape, never on a ticket id: an id is data, and pinning it
    # would turn the suite red the moment a reply is appended.
    "no ticket has been filed as of",
    "no reply as of",
    # Derived operating constraints.
    "one account is the enforcement unit",
    "24 hours",
    "two (2) days",
    # D-18: the teardown residual, stated plainly rather than implied.
    "powered off with its runtime volume removed until the end of the paid period",
)

# Asserted against the QUOTED material only, so a paraphrase written by the same author in the
# same commit cannot satisfy the contract. Lower-cased, single-spaced, apostrophes folded.
_REQUIRED_QUOTED_CLAUSE_TEXT = (
    # TOS: unauthorized resellers ("authorized" is not defined anywhere in the terms).
    "we do not support unauthorized resellers",
    # AUP section 6: proxies and VPN access for third parties.
    "proxy or vpn access sold, shared, or given away to third parties, are prohibited unless "
    "agreed in writing",
    # AUP section 5: mining and computationally intensive processing.
    "any computationally intensive transactional processing is strictly prohibited on vps and "
    "vds plans",
    # AUP section 7: CPU use on VPS plans.
    "we evaluate usage based on the 95th percentile over a monthly period",
    # TOS: suspension and termination.
    "synteq reserves the right to terminate or suspend network access to any customer",
    # TOS: non-payment.
    "synteq will automatically suspend the account",
    # TOS: data responsibility.
    "synteq is not responsible for any data hosted on your server",
    # TOS: refunds.
    "synteq offers a 3-day money-back guarantee for specific services",
    # AUP: abuse handling.
    "the customer will have 24 hours to address the violation",
    # D-18: the cancel and data pages, and the OpenAPI document's own wording.
    "self-serve cancel only schedules the end-of-period termination",
    "schedule this resource for cancellation at the end of the current billing period",
    "this operation cannot be called with an api key",
)

_PROVENANCE_LINE = re.compile(
    r"^Source: .+?retrieved \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z", re.MULTILINE | re.DOTALL
)

# Reseller, proxy, mining, CPU, suspension, non-payment, data, refunds, abuse, then the cancel and
# data pages and the OpenAPI cancel operations. ``>=`` because the document is append-only: a
# later retrieval may add sections.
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


def test_synteq_position_quotes_the_primary_terms() -> None:
    position = _normalized_text(DOC)

    for required in _REQUIRED_NORMALIZED_TEXT:
        assert required in position, f"{required!r} is missing from {DOC.name}"


def test_synteq_position_quotes_clauses_inside_blockquotes() -> None:
    quoted = _quoted_clause_text(DOC)

    for required in _REQUIRED_QUOTED_CLAUSE_TEXT:
        assert required in quoted, (
            f"no quoted block carries {required!r}. A clause that is not quoted verbatim "
            "cannot support the reseller walkthrough or the operating constraints."
        )


def test_synteq_position_records_its_silences() -> None:
    position = _normalized_text(DOC)

    assert "## what the published terms do not say" in position
    for silence in (
        "the published terms do not define an authorized reseller",
        "the published terms are silent on agent-driven trading",
        "silence is not permission",
    ):
        assert silence in position
    # The searched terms are part of the record: a silence without its search is an assertion.
    raw = DOC.read_text(encoding="utf-8").casefold()
    for term in (
        "reseller",
        "authorized",
        "sublease",
        "sub-customer",
        "agent",
        "bot",
        "trading",
        "llm",
        "algorithm",
    ):
        assert f"`{term}`" in raw, f"the search table does not record the term {term!r}"


def test_synteq_position_records_the_teardown_residual() -> None:
    """D-18: an API key cannot destroy a VM, so the residual is recorded, not hidden."""
    position = _normalized_text(DOC)

    assert "## teardown and data residual (d-18)" in position
    for residual in (
        "powered off with its runtime volume removed until the end of the paid period",
        "cancel-now",
        "session",
        "support-ticket action we do not use",
        "cancellation requested",
    ):
        assert residual in position, f"the D-18 residual does not state {residual!r}"


def test_synteq_position_cites_every_quoted_block() -> None:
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
