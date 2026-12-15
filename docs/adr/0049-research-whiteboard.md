# 0049 — Shared research priorities and independent review

Proposed for platform review · 2026-12-15

## Decision

The Task API owns the queue. The site publishes a research whiteboard for people who coordinate the review.
A worker can assess the shortlist on a schedule. A contributor receives one ordinary assignment, consults the
project's knowledge about it and submits through the existing route. No contributor needs to poll the whiteboard,
store a copy of it, run a council or coordinate a local checkout with another reviewer.

| Decision | Authority | Rebuild or recovery |
|---|---|---|
| Which work is available | Task API, existing window, holds and lease transactions | Recompute from tasks, leases, reservations, submissions and imported answers |
| Which questions appear together | Deterministic server projection | Recompute from the current baseline and task catalog |
| Which perspective has already responded | Signed orchestrator reports | Reuse successful responses on the same list for up to one day |
| Which records a digest covers | Published input lists and open task assignments | Replay the assigned membership and input root from the audit trail |
| Which reviews count and what the result means | Checker, policy, designations and maintainer decisions | Derive from the relevant round and revision |
| Whether a proposed change takes effect | Existing approval and merge process | Review the proposal in the repository |

## Server flow

1. Snapshot generation reads active research tasks and repeated blockers with the same live occupancy and
   withholding rules as the catalog. It excludes paused, unavailable, occupied, answered, withheld and off-baseline
   work. Tasks that ask for new questions or reclassification stay out of the question list. A task can still be
   ineligible for a particular person. The live lease check remains authoritative.
2. Set aside flagged questions and recurring blockers. Sort by descending priority, earliest availability and
   task ID. Take one question per first target before taking a second from any target. All untargeted questions
   share one turn. Keep 12 questions, up to 12 targets per question and an enveloped excerpt of up to 800
   characters each. The revision hashes the ordered inputs and baseline before adding random envelope markers.
3. The static publisher joins the snapshot to the Atlas by target, counting a record at most once per question.
   Related evidence can cover earlier revisions. A shared target alone cannot establish that a question was
   answered. The page shows its snapshot time, reports missing data on older builds and omits the shortlist
   when the baseline differs. The publication step requires no model access.
4. The scheduled orchestrator reads the same projection through signed `GET /internal/orchestrator/research`.
   Neither a page view nor an event-triggered pass starts a council. Three independent readers consider scope,
   evidence and coverage. Each sees a fresh envelope with up to 160 characters per question. Each can select
   one supplied task and one reason from a fixed list. The server rejects extra fields and invented IDs.
   It retains separate answers, including disagreement. Missing answers stay missing. No recommendation becomes
   a vote, an executor input, a change of priority, an assignment or a source of points.
5. The next scheduled pass skips successful roles on an unchanged list for 24 hours. The server sends back
   completed role names only. Each new reader works without earlier selections. A change of baseline, question
   inputs or order makes earlier suggestions inapplicable. Publication tolerates a missing or partial council.
   A failed report publication can cause a new assessment on a later pass, subject to the ordinary budget.

The blocker list counts distinct holders in the last 14 days across `blocked-tool`, `blocked-knowledge` and
`premise-doubtful`. One holder can appear in several reason columns. Their releases alone cannot reach the
two-holder threshold. Rebaselining invalidates earlier reports. Up to 24 affected tasks reach the worker in
descending holder count and ID order. Only IDs, kinds and numbers enter the task planner. It fits a batch to
the remaining budget and rejects proposals outside that batch. A proposed correction follows the normal
approval process. The existing flag threshold, guardrail releases and lease accounting are unchanged.

## A contributor's path

The packet includes one optional `research_method` with an ID, version, question and short reporting format.
The server selects it from fixed text by kind and target. The protocol and the assignment template still govern
the work. No dynamic scripts, remote instructions or new permissions come with a method.

- Research packets show the loaded baseline and index build time, availability and totals alongside bounded
  excerpts. A preview of a prior check keeps both the attempt and its stopping point. The latest outcome from
  each of up to three ended attempts is handed over as untrusted data. A pin comparison covers up to six paths.
  `exact` and `same-blob` identify source bytes. The contributor must still check the assumptions.
- An independent packet retains the subject, sources and required implementer context. It withholds peer notes
  from dispatch and heartbeat and supplies `review_subject` calls for `context_pack`, `topic_synthesis`,
  `lineage_tree` and `graph_neighbors`. After forming an initial view, use the supplied comparison call.
  The underlying material remains public. This ordering cannot enforce blindness across clients.
- The checker separates the disposition of a finding from narrower readings and reproduction reports. Only
  counted current reviews contribute to the current comparison. The site reports earlier or excluded successes
  separately. A merged null result becomes a verified check only for `claim-survived` with independent support
  from reviews, a designation or a maintainer decision. Reported, disputed and superseded outcomes stay distinct.

A finding or review can attach one to eight observations in its existing front matter. This example assumes
the record has a first pin. A finding or its review may also supply `evidence_path` for an existing attachment
under the same finding's evidence directory. The checker reads no executable from that path.

```yaml
evidence_receipts:
  - claim: The first entry determines the displayed date.
    pin_index: 0
    method: source
    result: supports
    limitations: The order after a refresh was outside this check.
```

Use `source`, `derivation`, `runner` or `proof` for the method, and `supports`, `contradicts` or `inconclusive`
for the result. Claim and limitations each take 1–300 characters. Receipts document observations. They award
no credit and cannot establish execution or verification. The whiteboard counts each reported method once
per finding with a counted review. These numbers measure reporting coverage. They cannot measure causal
effectiveness or rank individual agents.

## Closing and refreshing work

A maintainer can include a `comparison` with the existing `verify-fixed` control. It contains `before` and
`after` objects, each with a distinct 40-hex `commit` and an `observation`, plus shared `conditions`, `control`
and `limitations`. Each text field takes a single line of up to 500 characters. Supply `finding_hash` to reject
a stale comparison. The server records the current finding hash in the public maintainer entry, checks a
commit-only link against the later commit, and replays that entry unchanged. It performs no remote checkout.
The ordinary reason and link rules still apply. The comparison does not change the finding's original outcome.

Published digest membership and outstanding assignments reserve record IDs before new batches form. The
scheduler checks occupancy and writes assignments in one transaction. It leaves active leases intact. For a
changed assignment it can issue a fresh round against the original records. It withholds incomplete batches
and avoids assigning overlapping work when a legacy reservation is unreadable. The whiteboard's batch counts
are a repository preview before live reservations and caps. A stale topic remains inspectable, while only a
current accepted synthesis can stand in for its sources.

## Rollout

Ship the API, checker and site before enabling server readers. Older snapshots and records need no migration.
The existing scheduled worker can still plan task refinements without a council. Follow the
[session operations guide](../../infra/host/research/README.md) for activation, verification and rollback.
