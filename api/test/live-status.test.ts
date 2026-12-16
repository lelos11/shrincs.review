import { describe, expect, it } from "vitest";
import { appendAudit } from "../src/audit.ts";
import { run } from "../src/db.ts";
import type { LiveStatus } from "../src/live-status.ts";
import { DAY, HOUR, MIN, iso } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

describe("GET /api/v1/status/live", () => {
  it("reports uptime, memoizes for 2s, and refreshes after 2s clock advance", async () => {
    const env = makeEnv();
    env.clock.advance(125_000);

    const res1 = await env.req("GET", "/api/v1/status/live");
    expect(res1.status).toBe(200);
    expect(res1.headers.get("cache-control")).toBe("no-store");
    const body1 = (await res1.json()) as LiveStatus;
    expect(body1.schema).toBe("shrincs-live-status/1");
    expect(body1.service.uptime_seconds).toBe(125);
    expect(body1.throughput.buckets_5m).toHaveLength(12);

    // Within 2s TTL: memoized snapshot is reused.
    env.clock.advance(1_500);
    const bodyCached = (await (await env.req("GET", "/api/v1/status/live")).json()) as LiveStatus;
    expect(bodyCached.generated_at).toBe(body1.generated_at);

    // Past 2s TTL: fresh computation reflects new uptime and timestamp.
    env.clock.advance(600);
    const bodyFresh = (await (await env.req("GET", "/api/v1/status/live")).json()) as LiveStatus;
    expect(bodyFresh.generated_at).not.toBe(body1.generated_at);
    expect(bodyFresh.service.uptime_seconds).toBe(127);
  });

  it("aggregates rolling throughput windows, 5m buckets, and all six stuck-work triage detectors without leaking private fields", async () => {
    const env = makeEnv();
    await env.signIn(71, "alice-ops");
    await env.signIn(72, "bob-reviewer");

    // Advance 48 hours from boot so 24h and >24h cutoffs sit cleanly after startup.
    env.clock.advance(2 * DAY);
    const nowMs = env.clock.now().getTime();
    const at = (deltaMs: number) => iso(new Date(nowMs + deltaMs));

    // Throughput fixtures across 5m, 15m, 1h and 24h windows
    run(env.ctx.db, "INSERT INTO merges (subject, merged_at) VALUES ('FND-000101', ?), ('FND-000102', ?), ('FND-000103', ?)",
      at(-2 * MIN), at(-25 * MIN), at(-6 * HOUR));
    run(env.ctx.db, "INSERT INTO deliveries (id, at) VALUES ('del-1', ?), ('del-2', ?)",
      at(-3 * MIN), at(-40 * MIN));
    run(env.ctx.db, "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at) VALUES (9001, 71, 2500, 'finding.accepted', 'FND-000101', '1', ?)",
      at(-4 * MIN));

    // 1) Failing PRs: one blocking (>24h), one recent (<24h)
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, failing_since, lease, updated_at) VALUES (401, 71, 'open', ?, 'LSE-000701', ?)",
      at(-30 * HOUR), at(-10 * MIN));
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, failing_since, lease, updated_at) VALUES (402, 72, 'open', ?, NULL, ?)",
      at(-20 * MIN), at(-5 * MIN));

    // 2) Active leases: one heartbeat-stale, one blocked by obstacle note, one expiring soon
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
      VALUES ('LSE-000701', 'TASK-000001', 1, 71, 'review', '{}', ?, ?, ?, ?, 'active', ?)`,
      at(-45 * MIN), at(-40 * MIN), at(60 * MIN), at(4 * HOUR), at(-45 * MIN));
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
      VALUES ('LSE-000702', 'TASK-000001', 2, 72, 'review', '{}', ?, ?, ?, ?, 'active', ?)`,
      at(-20 * MIN), at(-2 * MIN), at(10 * MIN), at(2 * HOUR), at(-20 * MIN));

    // Fulfilled lease in last 10m for throughput
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
      VALUES ('LSE-000703', 'TASK-000001', 3, 72, 'review', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)`,
      at(-50 * MIN), at(-10 * MIN), at(30 * MIN), at(2 * HOUR), at(-8 * MIN), at(-10 * MIN));
    run(env.ctx.db, "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at) VALUES ('LSE-000703', 403, 'https://github.com/shrincsnet/shrincs.review/pull/403', 'h1', ?, 1, NULL, ?)",
      at(-9 * MIN), at(-9 * MIN));

    // 3) Auto-review: one failed job with internal message, one stalled dispatched job, one provisional high unconfirmed, one proof-related unverified, one recent done
    const day = iso(env.clock.now()).slice(0, 10);
    const month = day.slice(0, 7);
    run(env.ctx.db, `INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, reserved_micros, actual_micros, day, month, error, created_at, updated_at)
      VALUES ('ARJ-fail-1', 'finding', 'FND-000001', 'hash1', 'auto-review-failed', 0, 400000, ?, ?, 'secret-internal-lambda-detail-do-not-leak', ?, ?)`,
      day, month, at(-15 * MIN), at(-12 * MIN));
    run(env.ctx.db, `INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, reserved_micros, actual_micros, day, month, error, created_at, updated_at)
      VALUES ('ARJ-stall-1', 'finding', 'FND-000002', 'hash2', 'dispatched', 2000000, 0, ?, ?, NULL, ?, ?)`,
      day, month, at(-14 * MIN), at(-14 * MIN));
    run(env.ctx.db, `INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, reserved_micros, actual_micros, day, month, error, created_at, updated_at)
      VALUES ('ARJ-done-1', 'object', 'SPC-state-management', 'hash3', 'done', 0, 350000, ?, ?, NULL, ?, ?)`,
      day, month, at(-4 * MIN), at(-3 * MIN));
    run(env.ctx.db, `INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related)
      VALUES ('FND-000001', 'finding', 'ARJ-done-0', 'hash0', 'verified', 'high', 0.91, NULL, '[]', 'sound', 'claude', 300000, 'provisional', NULL, NULL, ?, 1)`,
      at(-75 * MIN));

    // 4) Pending question review queue
    run(env.ctx.db, `INSERT INTO implementer_entries (id, kind, subject, author, version, body, at)
      VALUES ('QST-000777', 'question', 'SPC-state-management#question', 71, 1, 'Does recovery reject replay across restarts?\n\nDetails here.', ?)`,
      at(-50 * MIN));
    run(env.ctx.db, `INSERT INTO question_reviews (question, decision, queued_at) VALUES ('QST-000777', 'pending', ?)`,
      at(-50 * MIN));

    // 5) Aging finding intake
    run(env.ctx.db, `INSERT INTO intake (id, pr, pr_url, title, claim, body, finding_type, claimed_severity, author, author_login, received_at, state, redaction)
      VALUES ('FND-000888', 401, 'https://github.com/shrincsnet/shrincs.review/pull/401', 'State counter wrap under reorg', 'claim', 'private-intake-body-never-leak', 'sec', 'high', 71, 'alice-ops', ?, 'intake', 'private-redaction-note')`,
      at(-90 * MIN));

    // 6) Open report (with private note that must NEVER leak) + private operator_audit & implementer_reservations
    run(env.ctx.db, `INSERT INTO reports (id, kind, reporter, object, url, note, at, state)
      VALUES ('RPT-0001', 'content-concern', 72, 'FND-000001', NULL, 'private-reporter-note-do-not-leak', ?, 'open')`,
      at(-35 * MIN));
    run(env.ctx.db, `INSERT INTO operator_audit (at, actor, op, object, reason, data, request_id)
      VALUES (?, 'maint', 'secret.op', 'private-operator-secret-xyz', 'r', '{}', 'req_1')`,
      at(-1 * MIN));
    run(env.ctx.db, `INSERT INTO implementer_reservations (person, scope, note, by, at)
      VALUES (71, 'SPC-*', 'private-reservation-note-xyz', 'maint', ?)`,
      at(-1 * MIN));
    appendAudit(env.ctx.db, { at: at(-1 * MIN), actor: "u71", op: "lease.heartbeat", object: "LSE-000702", new_state: "active", request_id: "req_live" });

    // Advance 3s so any memoized state is expired.
    env.clock.advance(3_000);
    const res = await env.req("GET", "/api/v1/status/live");
    expect(res.status).toBe(200);
    const rawText = await res.text();
    const live = JSON.parse(rawText) as LiveStatus;

    // Throughput checks
    expect(live.throughput.windows["5m"].prs_merged).toBe(1);
    expect(live.throughput.windows["1h"].prs_merged).toBe(2);
    expect(live.throughput.windows["24h"].prs_merged).toBe(3);
    expect(live.throughput.windows["15m"].leases_fulfilled).toBe(1);
    expect(live.throughput.windows["15m"].submissions).toBe(1);
    expect(live.throughput.windows["5m"].points_awarded).toBe(25);
    expect(live.throughput.windows["1h"].webhook_deliveries).toBe(2);
    expect(live.throughput.windows["5m"].auto_reviews_done).toBe(1);
    expect(live.throughput.budgets.auto_review.day_usd).toBeCloseTo(2.75, 2);

    // Bucket checks: last bucket (most recent 5m) holds the -2m merge, -3m delivery, -4m ledger settlement, -3m auto-review
    const newestBucket = live.throughput.buckets_5m[11]!;
    expect(newestBucket.merges).toBe(1);
    expect(newestBucket.deliveries).toBe(1);
    expect(newestBucket.settlements).toBe(1);
    expect(newestBucket.auto_reviews).toBe(1);

    // Stuck detectors
    expect(live.stuck.failing_prs.count).toBe(2);
    expect(live.stuck.failing_prs.blocking_count).toBe(1);
    expect(live.stuck.failing_prs.items[0]).toMatchObject({ pr: 401, author_login: "alice-ops", blocks_leasing: true, task: "TASK-000001" });
    expect(live.stuck.failing_prs.items[1]).toMatchObject({ pr: 402, author_login: "bob-reviewer", blocks_leasing: false });

    expect(live.stuck.stale_leases.count).toBe(2);
    expect(live.stuck.stale_leases.items.map((i) => `${i.id}:${i.reason}`).sort()).toEqual([
      "LSE-000701:heartbeat-stale",
      "LSE-000702:expiring-soon",
    ]);

    expect(live.stuck.auto_review.failed_count).toBe(1);
    expect(live.stuck.auto_review.stalled_dispatched_count).toBe(1);
    expect(live.stuck.auto_review.provisional_unconfirmed_count).toBe(1);
    expect(live.stuck.auto_review.prover_unverified_count).toBe(1);
    expect(live.stuck.auto_review.failed_jobs.map((j) => `${j.id}:${j.error_kind}`)).toEqual([
      "ARJ-stall-1:stalled-in-flight",
      "ARJ-fail-1:reviewer-error",
    ]);

    expect(live.stuck.pending_questions.count).toBe(1);
    expect(live.stuck.pending_questions.items[0]).toMatchObject({
      id: "QST-000777",
      title: "Does recovery reject replay across restarts?",
      author_login: "alice-ops",
    });

    expect(live.stuck.aging_intake.total_in_intake).toBe(1);
    expect(live.stuck.aging_intake.aging_count).toBe(1);
    expect(live.stuck.aging_intake.items[0]).toMatchObject({ id: "FND-000888", pr: 401, pr_failing: true });

    expect(live.stuck.open_reports.count).toBe(1);
    expect(live.stuck.open_reports.items[0]).toMatchObject({ id: "RPT-0001", kind: "content-concern", object: "FND-000001" });

    expect(live.stuck.summary.categories_flagged).toBe(6);
    expect(live.recent_events[0]).toMatchObject({ actor: "alice-ops", op: "lease.heartbeat", object: "LSE-000702" });
    expect(live.sitrep).toMatchObject({
      free_task_slots: live.queues.tasks.open_slots,
      active_leases: live.queues.tasks.active_leases,
    });
    expect(live.sitrep.contributors).toBeGreaterThanOrEqual(2);
    expect(live.sitrep.questions_asked).toBeGreaterThanOrEqual(live.sitrep.questions_answered);

    // Strict privacy assertions: no private notes, internal Lambda error strings, or private tables leak
    for (const secret of [
      "secret-internal-lambda-detail-do-not-leak",
      "private-reporter-note-do-not-leak",
      "private-intake-body-never-leak",
      "private-redaction-note",
      "private-operator-secret-xyz",
      "private-reservation-note-xyz",
    ]) {
      expect(rawText).not.toContain(secret);
    }
  });

  it("sitrep question counts leave out a task removed from main and count a question whose fulfilled lease merged as answered", async () => {
    const env = makeEnv();
    await env.signIn(81, "carol-researcher");
    const nowIso = iso(env.clock.now());
    const before = (await (await env.req("GET", "/api/v1/status/live")).json()) as LiveStatus;

    // 1) A non-synthetic task removed from main (retired, synthetic=0, not in ctx.repo.tasks) must not be counted as asked or set aside
    run(
      env.ctx.db,
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, points_basis, deliverable, base_state, synthetic, path, available_at, imported_at)
       VALUES ('TASK-009991', 'area-review', 'Removed task file', 's', 1, 'general', 'T1', 1, 'fixed', 'd', 'retired', 0, 'tasks/TASK-009991.md', ?, ?)`,
      nowIso,
      nowIso,
    );

    // 2) A synthetic question task whose single slot has a fulfilled + merged PR must count as questions_answered (done), not questions_awaiting
    run(
      env.ctx.db,
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, points_basis, deliverable, base_state, synthetic, subject, available_at, imported_at)
       VALUES ('TASK-109992', 'lead-research', 'Follow-up: LEAD-auto-1', 's', 1, 'general', 'T1', 1, 'fixed', 'd', 'open', 1, 'LEAD-auto-1', ?, ?)`,
      nowIso,
      nowIso,
    );
    run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
       VALUES ('LSE-009992', 'TASK-109992', 1, 81, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)`,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
    );
    run(
      env.ctx.db,
      "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (9992, 81, 'merged', 'LSE-009992', ?)",
      nowIso,
    );
    run(
      env.ctx.db,
      "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at) VALUES ('LSE-009992', 9992, 'https://github.com/shrincsnet/shrincs.review/pull/9992', 'h9', ?, 1, NULL, ?)",
      nowIso,
      nowIso,
    );

    // Past the 2s memo, so the counts are recomputed.
    env.clock.advance(3_000);
    const live = (await (await env.req("GET", "/api/v1/status/live")).json()) as LiveStatus;
    // TASK-109992 is the only new question, and it is answered, not awaiting an outcome.
    expect(live.sitrep.questions_answered).toBe(before.sitrep.questions_answered + 1);
    expect(live.sitrep.questions_awaiting).toBe(before.sitrep.questions_awaiting);
    // With ctx.repo present and lacking TASK-009991, TASK-009991 is neither asked nor set aside.
    expect(env.ctx.repo).toBeDefined();
    expect(live.sitrep.questions_asked).toBe(before.sitrep.questions_asked + 1);
    expect(live.sitrep.questions_set_aside).toBe(before.sitrep.questions_set_aside);
  });
});
