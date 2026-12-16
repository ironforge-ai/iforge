# Synteq terms position

This document is the append-only record of Synteq's written position on reselling, sub-customer and
proxy use, mining and computationally intensive processing, CPU use, suspension, non-payment,
termination, data responsibility, refunds and abuse handling, together with the teardown residual
that Synteq's cancellation model leaves and the operating constraints iforge derives from both.
Every clause below is quoted from a primary Synteq page or from Synteq's published OpenAPI document,
re-fetched and re-extracted in the session that wrote this file; each block carries its source URL
and retrieval instant. The contracting party is named by the Terms page as "Synteq HPC LLC (formerly
known as Crunchbits LLC)".

It follows the frame of [Hetzner terms position](hetzner-terms-position.md) and
[InterServer terms position](interserver-terms-position.md). For the vendor and account layout this
record supports, read [Infrastructure layout](infrastructure-layout.md).

**This document is append-only.** Vendor replies, later retrievals and enforcement events are
appended, to the ticket log at the bottom or as a new dated subsection. Quoted-clause sections are
never edited in place, because the value of a quotation is that it can be checked against the
retrieval instant recorded beside it.

## Sources

| Source | Document version | Retrieved | Role |
|---|---|---|---|
| `https://synteq.com/legal/tos` | Last Updated December 3, 2026 | 2026-12-14T23:16Z | Terms of Service (HTTP 200, response `date` header Mon, 14 Dec 2026 23:16:34 GMT). Transcription source for the reseller, suspension, payment, refund and data clauses. |
| `https://synteq.com/legal/aup` | Last Updated December 3, 2026 | 2026-12-14T23:16Z | Acceptable Use Policy (HTTP 200, response `date` header Mon, 14 Dec 2026 23:16:35 GMT). Transcription source for the proxy, mining, CPU and enforcement clauses. |
| `https://cloud.synteq.com/docs/what-happens-to-your-data` | Updated June 14, 2026 | 2026-12-14T23:16Z | Documentation page (HTTP 200, response `date` header Mon, 14 Dec 2026 23:16:35 GMT). Teardown and data residual. |
| `https://cloud.synteq.com/docs/cancelling-a-resource` | Updated July 12, 2026 | 2026-12-14T23:16Z | Documentation page (HTTP 200, response `date` header Mon, 14 Dec 2026 23:16:36 GMT). Cancellation behaviour. |
| `https://api.cloud.synteq.com/openapi.json` | info version 1.0.0 | 2026-12-14T23:16Z | OpenAPI document (HTTP 200, response `date` header Mon, 14 Dec 2026 23:16:54 GMT). What an API key may and may not do. |

**Document version:** the Terms of Service and the Acceptable Use Policy each display "Last Updated
December 3, 2026". The two documentation pages display "Updated June 14, 2026" and "Updated July 12,
2026". The OpenAPI document carries `info.version` 1.0.0 and no date.
**Retrieved:** 2026-12-14T23:16Z.

The Terms add that Synteq may amend the Acceptable Use Policy without advance notice, with
immediate effect (§10). A later reader therefore cannot assume the text below is current; the
retrieval instant is the only dating the quotations have, which is why every block names one.

## Quoted clauses

The quotations are the pages' own text, with line breaks reflowed and nothing else changed. Where
a page contains a typographical slip, it is kept.

### §1 — Unauthorized resellers

Source: `https://synteq.com/legal/tos`, retrieved 2026-12-14T23:16Z.

> We do not support unauthorized resellers. Accounts found to be in violation of this policy are at
> risk of termination without refund.

The clause sits under its own heading, "Unauthorized Resellers". The word "authorized" appears
nowhere in either document, and neither document defines a reseller, an authorized reseller or an
authorization route. The word "resell" appears only in this heading and this sentence. What the
clause does say is that an account found in violation risks termination without refund.

### §2 — Proxies, VPNs and access for third parties

Source: `https://synteq.com/legal/aup`, retrieved 2026-12-14T23:16Z.

> On VPS, VDS, GPU, and Bare Metal services, a private VPN or proxy for your own use or your
> organization's use is permitted. Open proxies, and proxy or VPN access sold, shared, or given away
> to third parties, are prohibited unless agreed in writing with Synteq. You are responsible for all
> traffic that leaves Synteq through a proxy or tunnel you operate.

The sentence is about proxy, VPN and tunnel access. It is the one place in the policy where a
route to an exception ("agreed in writing with Synteq") is stated.

### §3 — Mining and computationally intensive processing

Source: `https://synteq.com/legal/aup`, retrieved 2026-12-14T23:16Z.

> Cryptocurrency mining, blockchain node operation, or any computationally intensive transactional
> processing is strictly prohibited on VPS and VDS plans unless explicitly conducted on Cloud GPU or
> bare metal dedicated servers. Attempts to disguise such activities under vague descriptions will
> still be considered violations. Violations will result in immediate termination and a ban from
> future services.

The first two items are specific. The third, "any computationally intensive transactional
processing", is not defined, and "transactional" is used nowhere else in either document. Whether an
LLM agent or a trading assistant falls inside it is a reading the page does not make. This is
recorded as a risk, not as a prohibition of trading.

### §4 — CPU bursting and the 95th percentile

Source: `https://synteq.com/legal/aup`, retrieved 2026-12-14T23:16Z.

> VPS Plans: CPU Bursting is permitted, and we evaluate usage based on the 95th percentile over a
> monthly period. However, sustained overuse of CPU resources such as: running processes that
> consistently demand high computational power over extended periods without meaningful variation or
> purpose may be considered abuse if it impacts shared infrastructure. For example, prolonged high
> CPU usage for tasks like speculative workloads or inefficient scripts, rather than legitimate
> bursts for dynamic projects, could trigger a review.

"Speculative workloads" appears here as a CPU-use example, not as a statement about trading.

### §5 — Suspension and termination

Source: `https://synteq.com/legal/tos`, retrieved 2026-12-14T23:16Z.

> Synteq reserves the right to terminate or suspend network access to any Customer if, in the
> reasonable judgment of Synteq, the Customer's hosted service is the source of an attack, is found
> to be in violation of the AUP or TOS in any way, and/or for any other valid reason in which Synteq
> chooses.

The entitlement is stated against "any Customer", not against a workload, a server or a project. The
last limb ("any other valid reason in which Synteq chooses") puts the choice with Synteq alone.

### §6 — Non-payment suspension and data termination

Source: `https://synteq.com/legal/tos`, retrieved 2026-12-14T23:16Z.

> If a Customer does not pay their fees within two (2) days of the billing due date, Synteq will
> automatically suspend the account. Synteq reserves the right to terminate a Customer's account at
> any time if the balance is left unpaid.

> Failure to pay for two (2) consecutive days, following the due date, shall result in suspension of
> public access to Customer services and termination of all Customer data. If Customer contacts us
> ahead of time, we can pause this automated process and/or work with Customer on data retention or
> migration.

The consequence is account-wide ("the account", "all Customer services") and reaches the data.

### §7 — Data responsibility

Source: `https://synteq.com/legal/tos`, retrieved 2026-12-14T23:16Z.

> Customer's use of Synteq's servers and services is at Customer's sole risk. Synteq is not
> responsible for any data hosted on your server. While complimentary snapshots are provided by
> Synteq, the Customer agrees to take full responsibility for files and data transferred to/from and
> maintained on your rented server(s) and agree that it is Customer's responsibility to take
> additional backups of data residing on your server.

### §8 — Refunds and the 3-day guarantee

Source: `https://synteq.com/legal/tos`, retrieved 2026-12-14T23:16Z.

> Synteq offers a 3-day money-back guarantee for specific services. A refund claim must be started
> within the first 3 days of the initial service term. This policy does not cover costs for any
> add-on packages and is only applicable to new Synteq customers.

> Circumstances under which a full refund is requested and will be denied or subject to the
> discretion of Synteq to approve or deny: If Synteq has any reason to believe that their Terms of
> Service or Acceptable Use Policy (AUP) have been violated, abused, or misused in any way or
> suspension due to outgoing DoS/DDoS attack(s).

The guarantee is for new customers only. A refund after a suspected violation is at Synteq's
discretion.

### §9 — Enforcement, remediable offenses and the 24-hour window

Source: `https://synteq.com/legal/aup`, retrieved 2026-12-14T23:16Z.

> Terminable Offenses: For violations involving SPAM, illegal content, malicious activities,
> intentional resource abuse, cryptocurrency mining (outside of dedicated servers), or a proxy, VPN,
> or tunnel on Apps, Functions, or a free or trial service, services will be immediately terminated
> and destroyed, with no opportunity for remediation.

> Remediable Offenses: For unintentional serious resource abuse or other non-immediate violations,
> services will be suspended and taken offline pending notification and a resolution plan. If the
> resource abuse or other non-immediate violations are not seriously impacting other customers, we
> will just notify and give a timeline to remediate the issue before suspension.

> A Synteq staff member will open a support ticket to notify the customer of the violation,
> detailing the issue and required steps to restore service.

> Upon customer acknowledgment and agreement to remedy the issue, services will be restored. The
> customer will have 24 hours to address the violation and prevent recurrence. Failure to comply may
> result in termination.

The list of terminable offenses names cryptocurrency mining. It does not name "computationally
intensive transactional processing", which §3 prohibits all the same; whether that is a terminable or
a remediable offense the policy does not say.

### §10 — Interpretation and amendment

Source: `https://synteq.com/legal/aup`, retrieved 2026-12-14T23:16Z.

> In the event of a dispute between Synteq and the Customer regarding the interpretation of this AUP,
> Synteq's commercially reasonable interpretation shall govern, except to the extent that a written
> contract or service order between Synteq and Customer expressly addresses the matter in dispute. If
> you have questions about this AUP or your specific use case, please contact us.

Source: `https://synteq.com/legal/tos`, retrieved 2026-12-14T23:16Z.

> Customer agrees to use the service in compliance with Synteq's TOS/AUP. Customer agrees that
> Synteq may amend their AUP without advanced notice. Amendments to the AUP are effective
> immediately.

A written contract or service order outranks the policy, and the policy invites a question about "your
specific use case". That is the route the recommended ticket below takes.

## What the published terms do not say

A full-text scan of the body of each page (the Terms from "This Terms of Service Agreement" to the
page footer, the Acceptable Use Policy from "This Acceptable Use Policy" to the page footer) was run
in this session against the pages retrieved at 2026-12-14T23:16Z. Matching was on word starts,
case-insensitive, except `AI` and `LLM`, which were matched as whole upper-case words. The "Get an
AI summary" widget and the navigation and footer links are outside the bodies and are not counted.

| Searched term | Occurrences in the Terms body | Occurrences in the AUP body | Where |
|---|---|---|---|
| `reseller` | 2 | 0 | §1 only: the "Unauthorized Resellers" heading and its sentence |
| `resell` | 2 | 0 | the same two places |
| `authorized` | 0 | 0 | none; the only form is "unauthorized" in §1 |
| `sublease` | 0 | 0 | none |
| `sub-customer` | 0 | 0 | none |
| `sublicens` | 0 | 0 | none |
| `third part` | 2 | 1 | the Terms' indemnification clause (third-party intellectual property claims); the AUP's proxy clause (§2) |
| `agent` | 2 | 0 | "agents" in the indemnification clause and the liability cap; neither refers to software agents |
| `bot` | 0 | 0 | none |
| `automated` | 1 | 0 | "automated process" in the non-payment clause (§6); not a workload |
| `AI` | 0 | 0 | none |
| `LLM` | 0 | 0 | none |
| `algorithm` | 0 | 0 | none |
| `trading` | 0 | 0 | none |
| `trade` | 2 | 0 | "trade secret" and "trademark" in the indemnification clause |
| `proxy` | 0 | 5 | §2, the unquoted Apps and Functions paragraph before it, and the terminable-offenses list (§9) |
| `mining` | 0 | 3 | §3, its section heading, and §9 |
| `transactional` | 0 | 1 | §3 only |

**The published terms do not define an authorized reseller.** The Terms say Synteq does not support
"unauthorized resellers" (§1) and say nothing about who is authorized, how authorization is given, or
what makes an account a reseller. Whether a hosted-agent subscription that runs a customer's own
agent runtime on a per-tenant virtual machine under one Synteq organization is reselling, or is end
use, is a reading the text does not make, and it is the open question the recommended ticket asks.

**The published terms are silent on agent-driven trading.** Neither page mentions trading, agents,
bots, AI or algorithms. The nearest text is §3, which prohibits "any computationally intensive
transactional processing" on VPS plans without defining it, and §4, which treats sustained CPU use as
a review matter. Neither addresses an agent placing orders on an exchange.

**Silence is not permission.** The two statements above record that the documents do not reach the
subject. They are not a reading that the use is allowed, and they are not a reading that it is
refused. Given §5 and §10, Synteq decides, and an account-scoped suspension does not wait for the
question to be settled.

## Teardown and data residual (D-18)

An API key cannot destroy a Synteq virtual machine right away. That is a property of the vendor's
cancellation model, recorded here as it is and not worked around.

### What the cancel and data pages say

Source: `https://cloud.synteq.com/docs/cancelling-a-resource`, retrieved 2026-12-14T23:16Z.

> Cancelling a resource schedules it for termination at the end of your current billing period. The
> server keeps running right up to that date - you don't lose what you've already paid for - and then
> it's permanently destroyed. Until the termination date you can change your mind and undo the
> cancellation in one click.

Source: `https://cloud.synteq.com/docs/what-happens-to-your-data`, retrieved 2026-12-14T23:16Z.

> If you genuinely need an immediate destruction (compliance reasons, for example), open a Support
> ticket and ask. Self-serve cancel only schedules the end-of-period termination.

Source: `https://cloud.synteq.com/docs/what-happens-to-your-data`, retrieved 2026-12-14T23:16Z.

> Cancelling halfway through a billing period doesn't shut the server down today - it still runs to
> the end of the period you've already paid for. The cancellation is a schedule, not an immediate
> kill.

### What the OpenAPI document says an API key may do

Source: `https://api.cloud.synteq.com/openapi.json`, retrieved 2026-12-14T23:16Z. The operation is
`POST /resources/{resource_id}/cancel`, secured by the `ApiKeyAuth` scheme.

> Schedule this resource for cancellation at the end of the current billing period.

Source: `https://api.cloud.synteq.com/openapi.json`, retrieved 2026-12-14T23:16Z. The operation is
`POST /resources/{resource_id}/cancel-now`, secured by the `SessionAuth` scheme only.

> Cancel immediately and refund the unused time to the paying card — only when ``GET /early-refund``
> says ``eligible``. Destroys the server and its data.
>
> **Session authentication only.** This operation cannot be called with an API key; `X-API-Key`
> requests receive `403` regardless of the key's scopes.

The document also lists `POST /virtualized/{resource_id}/power/{action}` under the `ApiKeyAuth`
scheme, with no description text. It is the operation teardown uses to force a power-off.

### The residual, stated plainly

- An API key can cancel only at the end of the paid period and force a power-off. The immediate
  cancellation is session-only (`cancel-now` above), so it is not available to an unattended service.
- A reinstall is available to an API key (`POST /virtualized/{resource_id}/reinstall`, secured by
  `ApiKeyAuth`), and its description reads "preserves NICs, wipes the disk, re-clones from the
  selected image". It keeps the machine and its billing, so it is a way to replace the disk, not a way
  to end the service. Its request body carries an optional `password_challenge` field; whether the
  vendor enforces it for a key is not stated in the document and is not assumed here.
- A torn-down tenant's VM therefore stays powered off with its runtime volume removed until the end of
  the paid period. The tenant's runtime data is removed while the host is still reachable, the
  cancellation is then requested, and the machine is then powered off. The VM itself, and the month
  it was ordered for, remain until Synteq destroys it at the termination date.
- Immediate destruction is a session-only or support-ticket action we do not use (D-18): the
  documentation page above offers the ticket for compliance cases, and teardown does not depend on
  it. A data-rights deletion is met by the removed runtime volume, not by the machine's destruction.
- The orphan sweep skips servers that have cancellation requested, because a cancelled and powered-off
  machine is expected to remain listed until its termination date and is not an orphan.
- The residual does not claim that the vendor holds no copy: the data page says Synteq keeps no
  customer backups, and that is the vendor's statement, not a guarantee we can check.

## Derived operating constraints

### One account is the enforcement unit

§5 states the suspension entitlement against "any Customer", §6 makes non-payment account-wide, and
§9 allows termination and destruction without remediation for the listed offenses. One account is
the enforcement unit, so an enforcement action reaches every host on it at once. Tenant VMs
therefore run in a dedicated project in a Synteq organization that holds no control-plane
resource, isolated from the control plane and from every other vendor row. The control plane stays
off Synteq.

### Abuse notices are answered inside 24 hours

§9 gives the customer 24 hours to address a violation after acknowledgment, and failure to comply
may end in termination. The internal target sits well inside that window: an abuse notice is
triaged on receipt, and the offending tenant host is stopped if triage is inconclusive. A complaint
about one tenant is a risk to every tenant on the account.

### A failed renewal suspends every tenant after two (2) days

§6 suspends the account two (2) days after a missed due date and ends in termination of all Customer
data. Orders and renewals are paid with a saved card (D-19), so the card and its expiry are watched,
and the account is never left to lapse. The Terms say Synteq can pause the process if contacted ahead
of time, which is a reason to act on the first failed charge, not a plan.

### No open proxies or relays on tenant VMs

§2 prohibits open proxies and proxy or VPN access given to third parties unless agreed in writing.
Tenant images and agent skill sets do not run a proxy, relay or tunnel for others, and the
provisioner does not rely on the tenant to know it.

### The computationally-intensive clause is a risk, not a prohibition

§3 bars "any computationally intensive transactional processing" on VPS plans, without a
definition. For a trading workload that is a risk to weigh, recorded here as a risk and not as a
prohibition: the record shows silence, an undefined phrase and a vendor whose interpretation
governs (§10). Where such a workload runs is out of scope for this document; running it on an
account that carries every other tenant would put all of them behind one enforcement action.

### Each test tenant costs a month

The Terms say fees are "due in advance of the service cycle", the guarantee in §8 is for new
customers only, and the cancellation page promises no automatic partial refund. A deleted tenant host still costs the period it was
ordered for, and capacity planning treats an order as spent the moment it activates.

## Ticket log

Support correspondence with Synteq is appended here as it happens. Replies are appended to this
table, never edited into the quoted-clause sections above. Rows already in the table are never
edited or removed either; a later ticket is added as a new row beneath this one.

| Ticket ID | Date filed | Question asked (verbatim) | Reply (verbatim) or dated no-reply |
|---|---|---|---|
| *none, no ticket was filed* | *not filed as of 2026-12-14* | *no question was put to Synteq* | no reply as of 2026-12-14; no ticket exists, so no reply is outstanding |

**No ticket has been filed as of 2026-12-14** (UTC). No written Synteq position on reselling to
sub-customers, on agent workloads or on immediate destruction has therefore been obtained, and none
is in progress. Read the row precisely: it records that we did not ask, not that we asked and heard
nothing. Nothing is pending at Synteq and no clock is running.

### Recommended first-party ticket

A first-party ticket is recommended before production tenants run on Synteq, because the silences and
the residual above are open questions and only Synteq can answer them. It asks:

1. Whether hosting customer-owned agent runtimes on dedicated per-tenant virtual machines under one
   organization is "authorized" reselling, or is end use.
2. Whether the "computationally intensive transactional processing" clause covers LLM-agent and
   trading-assistant workloads.
3. How an immediate destroy can be requested when a data-rights deletion requires one.

When one is filed, record its id, date and question verbatim as a new row, and append the reply
verbatim or a dated no-reply line. This document does not claim an answer it does not hold: until a
reply is appended, the position is the quotations, the silences and the residual recorded above.
