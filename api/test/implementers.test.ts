// Implementer role (ADR 0025): add-only writes, every "may not" proved, same time / same data, private reservations.
// All IDs here are synthetic (7_000_00x); no real person's name or ID appears in this file.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultContext, deriveFinding, isEnvelope } from "@shrincs/checker";
import { findingContentHash } from "../src/autoreview.ts";
import { makeCtx } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { eligibleFor, peekFirstTask } from "../src/leases.ts";
import { personRow } from "../src/people.ts";
import { exportData, rebuildFromAudit } from "../src/snapshot.ts";
import { taskRow } from "../src/tasks.ts";
import { defaultConfig } from "../src/context.ts";
import { AGENT, FIXTURE, POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");

const IMPL = 7_000_001;
const OTHER_IMPL = 7_000_002;
const RESERVED = 7_000_003;
const PLAIN = 7_000_004;
const NOTE = "synthetic-reservation-note-zq81";
const verification = {
  action: "verify-fixed", finding: "FND-000001", link: "d".repeat(40), reason: "The repeated check passed.",
  comparison: {
    before: { commit: "a".repeat(40), observation: "The first page was empty." },
    after: { commit: "d".repeat(40), observation: "The first page included all three entries." },
    conditions: "Three entries, one page.", control: "An empty page stayed empty.", limitations: "One page only.",
  },
};

function roster(env: TestEnv, ids: number[] = [IMPL, OTHER_IMPL]): void {
  env.ctx.governance.implementers = ids.map((id) => ({
    id, login: `impl${id}`, scope: ["bip-impl", "net-node"], affiliation: "Synthetic Org", granted_by: "maint", granted_at: "2000-01-01", expires: "2999-01-01",
  }));
}

async function maint(env: TestEnv) {
  const m = await env.browserSignIn(1, "maint");
  return { cookie: m.cookie, origin: "https://shrincs.review", "x-csrf-token": m.csrf };
}

const j = async (r: Response) => (await r.json()) as any;

afterEach(() => vi.restoreAllMocks());

describe("implementer add-only writes", () => {
  it("non-implementers cannot use any implementer write route", async () => {
    const env = makeEnv();
    const t = await env.signIn(PLAIN, "plain");
    for (const [path, body] of [
      ["/api/v1/implementer/context", { subject: "FND-000001", category: "pointers", body: "see the state guide" }],
      ["/api/v1/implementer/addressed", { finding: "FND-000001", link: "a".repeat(40) }],
      ["/api/v1/implementer/second-look", { finding: "FND-000001", reason: "please look again at the restore path" }],
      ["/api/v1/implementer/focus", { title: "Backup restore", question: "Does restore reuse counters?" }],
      ["/api/v1/implementer/answers", { question: 3, body: "The counter is persisted first." }],
    ] as const) {
      expect(await j(await env.req("POST", path, { token: t, body }))).toMatchObject({ error: "not-eligible", reason: "not-implementer" });
    }
    expect(await j(await env.req("POST", "/api/v1/implementer/context", { body: {} }))).toMatchObject({ error: "unauthenticated" });
  });

  it("context is labelled, enveloped and versioned; history stays public; no edit of anyone else's entry", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const t2 = await env.signIn(OTHER_IMPL, `impl${OTHER_IMPL}`);
    const v1 = await j(await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000001", category: "intended-behaviour", body: "Restore must re-sync the counter." } }));
    expect(v1.entry).toMatchObject({ label: "Implementer", kind: "context", version: 1, subject: "FND-000001", category: "intended-behaviour" });
    expect(isEnvelope(v1.entry.body)).toBe(true);
    const v2 = await j(await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000001", category: "already-fixed", body: "Fixed.", link: "b".repeat(40), supersedes: v1.entry.id } }));
    expect(v2.entry).toMatchObject({ version: 2, supersedes: v1.entry.id });
    // A second version of the same old entry is refused (the chain stays linear).
    expect(await j(await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000001", category: "pointers", body: "again", supersedes: v1.entry.id } }))).toMatchObject({ error: "invalid-input" });
    // Another implementer cannot supersede (edit) it.
    expect(await j(await env.req("POST", "/api/v1/implementer/context", { token: t2, body: { subject: "FND-000001", category: "pointers", body: "mine now", supersedes: v2.entry.id } }))).toMatchObject({ error: "not-eligible" });
    // "already-fixed" needs a link.
    expect(await j(await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000001", category: "already-fixed", body: "Fixed." } }))).toMatchObject({ error: "invalid-input" });
    const view = await j(await env.req("GET", "/api/v1/implementer/subjects/FND-000001"));
    expect(view.context.map((e: any) => [e.id, e.version, e.superseded_by])).toEqual([[v1.entry.id, 1, v2.entry.id], [v2.entry.id, 2, null]]);
    expect(view.fix_status).toBe("implementer-context");
    const audit = await j(await env.req("GET", "/api/v1/audit?op=implementer.context"));
    expect(audit.entries.map((e: any) => e.object)).toEqual([v1.entry.id, v2.entry.id]);
  });

  it("addressed upstream is a status beside the outcome; verified fixed is maintainer-only", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    expect(await j(await env.req("POST", "/api/v1/implementer/addressed", { token: t, body: { finding: "FND-000001", link: "http://example.com/x" } }))).toMatchObject({ error: "invalid-input" });
    const a = await j(await env.req("POST", "/api/v1/implementer/addressed", { token: t, body: { finding: "FND-000001", link: "https://github.com/shrincsnet/bitcoin-dev/commit/" + "c".repeat(40), note: "in v0.2.1" } }));
    expect(a.entry.kind).toBe("addressed");
    expect((await j(await env.req("GET", "/api/v1/implementer/subjects/FND-000001"))).fix_status).toBe("addressed-upstream");
    // The implementer cannot mark it verified (maintainer control).
    expect(await j(await env.req("POST", "/api/v1/admin/control", { token: t, body: { action: "verify-fixed", finding: "FND-000001", link: "d".repeat(40), reason: "self-verify" } }))).toMatchObject({ error: "not-eligible" });
    const mh = await maint(env);
    expect((await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "verify-fixed", finding: "FND-000001", link: "d".repeat(40), reason: "regression test passes at d…" } })).status).toBe(200);
    env.clock.advance(16_000); // past the 15 s public-read cache
    const v = await j(await env.req("GET", "/api/v1/implementer/subjects/FND-000001"));
    expect(v.fix_status).toBe("verified-fixed");
    expect(v.verified_fixed[0].label).toBe("Maintainer");
    expect(v.outcome_unchanged).toBe(true);
  });

  it("records a bounded paired check on the current revision without changing the finding outcome", async () => {
    const env = makeEnv();
    const headers = await maint(env);
    const submit = (comparison: unknown) => env.req("POST", "/api/v1/admin/control", { headers, body: { ...verification, comparison } });
    const finding = env.ctx.repo!.findings.find((b) => b.finding.data.id === verification.finding)!;
    const finding_hash = findingContentHash(finding);
    const { comparison } = verification;
    for (const changed of [
      { finding_hash: "0".repeat(64) }, { before: comparison.after }, { before: { ...comparison.before, commit: "main" } },
      { after: { ...comparison.after, commit: "c".repeat(40) } }, { control: "" }, { conditions: "one\ntwo" },
      { limitations: "x".repeat(501) }, { after: {} },
    ]) {
      expect(await j(await submit({ ...comparison, ...changed }))).toMatchObject({ error: "invalid-input" });
    }
    const result = await j(await submit({ ...comparison, finding_hash }));
    expect(result.entry).toMatchObject({ label: "Maintainer", kind: "verified-fixed" });
    expect(isEnvelope(result.entry.body)).toBe(true);
    for (const part of [finding_hash, comparison.before.commit, comparison.after.commit, comparison.before.observation,
      comparison.after.observation, comparison.conditions, comparison.control, comparison.limitations]) {
      expect(result.entry.body.content).toContain(part);
    }
    const view = await j(await env.req("GET", "/api/v1/implementer/subjects/FND-000001"));
    expect(view.verified_fixed).toHaveLength(1);
    expect(view.outcome_unchanged).toBe(true);
  });

  it("second look opens a fresh round, then attaches further requests to the open round; no cap", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    expect(await j(await env.req("POST", "/api/v1/implementer/second-look", { token: t, body: { finding: "FND-000001", reason: "short" } }))).toMatchObject({ error: "invalid-input" });
    const r1 = await j(await env.req("POST", "/api/v1/implementer/second-look", { token: t, body: { finding: "FND-000001", reason: "The restore path was misread; please look again." } }));
    expect(r1.attached_to_open_round).toBe(false);
    const task = taskRow(env.ctx, r1.round_task)!;
    expect(task).toMatchObject({ kind: "finding-review", subject: "FND-000001#second-look", subject_round: 1, synthetic: 1 });
    const before = env.ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
    for (let i = 0; i < 5; i++) {
      const r = await j(await env.req("POST", "/api/v1/implementer/second-look", { token: t, body: { finding: "FND-000001", reason: `Another reason number ${i} for the same round.` } }));
      expect(r).toMatchObject({ attached_to_open_round: true, round_task: r1.round_task });
    }
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual(before);
    // Close the round (maintainer marks done); the next request opens round 2.
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'done' WHERE id = ?").run(r1.round_task);
    const r2 = await j(await env.req("POST", "/api/v1/implementer/second-look", { token: t, body: { finding: "FND-000001", reason: "Round one missed the restore path again." } }));
    expect(r2.attached_to_open_round).toBe(false);
    expect(taskRow(env.ctx, r2.round_task)?.subject_round).toBe(2);
    const view = await j(await env.req("GET", "/api/v1/implementer/subjects/FND-000001"));
    expect(view.second_looks.requests).toHaveLength(7);
    expect(view.second_looks.rounds.map((r: any) => r.round)).toEqual([1, 2]);
  });

  it("focus proposals are listed with priority (open with a task under the shipped policy); answers are marked", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    await env.req("POST", "/api/v1/implementer/focus", { token: t, body: { title: "Restore paths", question: "Which wallets re-sync counters on restore?", scope: "net-node" } });
    const fu = await j(await env.req("GET", "/api/v1/follow-ups"));
    expect(fu.priority_proposals).toHaveLength(1);
    expect(fu.priority_proposals[0]).toMatchObject({ state: "open", task: expect.stringMatching(/^TASK-/), priority: true, label: "Implementer", subject: "net-node" });
    const a = await j(await env.req("POST", "/api/v1/implementer/answers", { token: t, body: { question: 12, body: "The node persists the counter first." } }));
    expect(a.entry).toMatchObject({ label: "Implementer", kind: "answer", subject: "Q#12" });
  });
});

describe("focus tasks without an approval step (rates.yaml implementer_focus, owner decision 2026-12-12)", () => {
  const policyWith = (extra: Record<string, unknown> = {}) => {
    const p = structuredClone(POLICY);
    (p.rates as Record<string, unknown>).implementer_focus = { auto_task: true, auto_tasks_per_person_per_day: 2, auto_task_slots: 1, priority: 10, ...extra };
    return p;
  };
  const focus = (env: TestEnv, t: string, title: string) =>
    env.req("POST", "/api/v1/implementer/focus", { token: t, body: { title, question: `Question about ${title}?`, targets: ["SPC-wots-c"], scope: "net-node" } });

  it("shows a stable ID for an existing focus task in previews and work packets", async () => {
    const env = makeEnv({ policy: policyWith() });
    roster(env);
    const author = await env.signIn(IMPL, `impl${IMPL}`);
    const { task } = await j(await focus(env, author, "Legacy title"));
    env.ctx.db.prepare("UPDATE tasks SET title = 'Implementer focus: Legacy title' WHERE id = ?").run(task);
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'closed' WHERE id <> ?").run(task);
    const token = await env.signIn(PLAIN, `plain${PLAIN}`);
    const expected = { id: task, title: "Implementer focus: IMN-000001" };
    expect(peekFirstTask(env.ctx, personRow(env.ctx, PLAIN)!)).toMatchObject(expected);
    const packet = await j(await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } }));
    expect(packet.task).toMatchObject(expected);
  });

  it("a focus proposal opens a lead-research task at once; nobody approves it", async () => {
    const env = makeEnv({ policy: policyWith() });
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const r = await j(await focus(env, t, "Restore paths"));
    expect(r).toMatchObject({ state: "open", approval: expect.stringContaining("none needed") });
    expect(r.entry.round_task).toBe(r.task);
    const task = env.ctx.db.prepare("SELECT * FROM tasks WHERE id = ?").get(r.task) as any;
    expect(task).toMatchObject({ kind: "lead-research", subject: `${r.entry.id}#focus`, synthetic: 1, base_state: "open", slots: 1, priority: 10, min_tier: "T1" });
    expect(JSON.parse(task.subject_authors)).toEqual([IMPL]);
    expect(JSON.parse(task.targets)).toEqual(["SPC-wots-c"]);
    expect(task.title).toBe("Implementer focus: IMN-000001");
    const fu = await j(await env.req("GET", "/api/v1/follow-ups"));
    expect(fu.priority_proposals[0]).toMatchObject({ state: "open", task: r.task, priority: true });
    // The synthesis is in the public audit log under the implementer's own ID.
    const a = env.ctx.db.prepare("SELECT actor, op FROM audit WHERE object = ?").get(r.task) as any;
    expect(a).toEqual({ actor: `u${IMPL}`, op: "task.synthesize" });
  });

  it("the asker cannot claim their own focus task; another eligible person can", async () => {
    const env = makeEnv({ policy: policyWith() });
    roster(env, [IMPL]);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const r = await j(await focus(env, t, "Counter reuse"));
    await env.signIn(PLAIN, "plain");
    const task = taskRow(env.ctx, r.task)!;
    const cap = { tracks: [], tools: [] } as any;
    // Even with the conflict check set aside, the asker is refused as the author of the question.
    expect(eligibleFor(env.ctx, personRow(env.ctx, IMPL)!, task, cap, { conflicted: false, probation: false } as any)).toMatchObject({ ok: false, reason: "independence:own-question" });
    expect(eligibleFor(env.ctx, personRow(env.ctx, IMPL)!, task, cap, { conflicted: true, probation: false } as any)).toMatchObject({ ok: false });
    env.ctx.db.prepare("UPDATE people SET tier = 'T1' WHERE id = ?").run(PLAIN);
    expect(eligibleFor(env.ctx, personRow(env.ctx, PLAIN)!, task, cap, { conflicted: false, probation: false } as any)).toMatchObject({ ok: true });
  });

  it("past the daily limit a proposal stays a priority proposed lead; with the switch off every one does", async () => {
    const env = makeEnv({ policy: policyWith() });
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    expect((await j(await focus(env, t, "One"))).state).toBe("open");
    expect((await j(await focus(env, t, "Two"))).state).toBe("open");
    const third = await j(await focus(env, t, "Three"));
    expect(third).toMatchObject({ state: "proposed", task: null, approval: expect.stringContaining("daily limit") });
    // The limit is per implementer.
    const t2 = await env.signIn(OTHER_IMPL, `impl${OTHER_IMPL}`);
    expect((await j(await focus(env, t2, "Four"))).state).toBe("open");
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE subject LIKE '%#focus'").get() as any).n).toBe(3);
    const off = makeEnv({ policy: policyWith({ auto_task: false }) });
    roster(off);
    const t3 = await off.signIn(IMPL, `impl${IMPL}`);
    expect(await j(await focus(off, t3, "Five"))).toMatchObject({ state: "proposed", task: null });
    expect((off.ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE subject LIKE '%#focus'").get() as any).n).toBe(0);
  });

  it("rebuild from the public audit restores the focus task and its link to the entry", async () => {
    const env = makeEnv({ policy: policyWith() });
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const r = await j(await focus(env, t, "Restore paths"));
    const before = env.ctx.db.prepare("SELECT id, kind, subject, title, slots, priority, targets, subject_authors, available_at FROM tasks WHERE id = ?").get(r.task);
    const entries = env.ctx.db.prepare("SELECT * FROM audit ORDER BY seq").all().map((x: any) => ({ ...x, data: x.data ? JSON.parse(x.data) : null }));
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: FIXTURE, config: defaultConfig(), secrets: env.ctx.secrets, policy: env.ctx.policy, random: () => 0 });
    rebuildFromAudit(fresh, entries as any);
    const db2 = fresh.db;
    expect(db2.prepare("SELECT id, kind, subject, title, slots, priority, targets, subject_authors, available_at FROM tasks WHERE id = ?").get(r.task)).toEqual(before);
    expect((db2.prepare("SELECT round_task FROM implementer_entries WHERE id = ?").get(r.entry.id) as any).round_task).toBe(r.task);
  });
});

describe("implementers may not (each proved)", () => {
  it("there is no edit, delete, close, withdraw or redact route for them", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const e = await j(await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000001", category: "pointers", body: "see docs" } }));
    for (const m of ["PUT", "PATCH", "DELETE"]) {
      for (const p of [`/api/v1/implementer/context/${e.entry.id}`, "/api/v1/implementer/context", `/api/v1/findings/FND-000001`, "/api/v1/implementer/addressed"]) {
        expect((await env.req(m, p, { token: t, body: {} })).status).toBe(404);
      }
    }
    for (const p of ["/api/v1/implementer/withdraw", "/api/v1/implementer/close", "/api/v1/implementer/redact", "/api/v1/implementer/labels", "/api/v1/implementer/severity", "/api/v1/implementer/outcome", "/api/v1/implementer/veto"]) {
      expect((await env.req("POST", p, { token: t, body: { subject: "FND-000001" } })).status).toBe(404);
    }
    // Context cannot target a lease, a task, an intake item or anything that is not a merged finding/review.
    for (const subject of ["TASK-000001", "LSE-000001", "FND-999999", "unsolicited-finding"]) {
      expect(await j(await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject, category: "pointers", body: "x y z" } }))).toMatchObject({ error: "invalid-input" });
    }
  });

  it("cannot use any maintainer control (redact, pause, reserve, suspend, reimport, cap, verify-fixed)", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    for (const action of ["redact", "pause", "implementer-reserve", "suspend", "reimport", "cap", "verify-fixed", "mode", "throughput"]) {
      const r = await j(await env.req("POST", "/api/v1/admin/control", { token: t, body: { action, reason: "trying", person: IMPL, scope: "global" } }));
      expect(r.error).toBe("not-eligible");
    }
    expect((await env.req("GET", "/api/v1/admin/controls", { token: t })).status).toBe(403);
    expect(await j(await env.req("POST", "/api/v1/admin/leases/LSE-000001/revoke", { token: t, body: { reason: "x y z" } }))).toMatchObject({ error: "not-eligible" });
    expect(await j(await env.req("POST", "/api/v1/admin/prs/9/approve-runner", { token: t, body: { reason: "x y z", head_sha: "a".repeat(40) } }))).toMatchObject({ error: "not-eligible" });
  });

  it("counts toward no quorum and takes no review slot (conflicted on every SHRINCS finding)", async () => {
    const env = makeEnv();
    roster(env);
    await env.signIn(IMPL, `impl${IMPL}`);
    env.ctx.db.prepare("UPDATE people SET tier = 'T2' WHERE id = ?").run(IMPL);
    const p = personRow(env.ctx, IMPL)!;
    const review = taskRow(env.ctx, "TASK-900001")!; // finding-review of FND-000001
    const cap = { tracks: ["crypto", "general"], tools: [], time_budget_minutes: 60, languages: [] };
    const { isConflicted } = await import("../src/people.ts");
    expect(isConflicted(env.ctx, p)).toBe(true);
    expect(eligibleFor(env.ctx, p, review, cap, { probation: false, conflicted: isConflicted(env.ctx, p) })).toEqual({ ok: false, reason: "conflict" });
    // Checker side: the same roster marks them conflicted, so their verdicts are excluded from quorum.
    const repo = structuredClone(env.ctx.repo!);
    repo.governance.implementers = [{ id: IMPL, login: "x", scope: ["bip"], affiliation: "x", granted_by: "x", granted_at: "2000-01-01", expires: "2999-01-01" }];
    expect(defaultContext(POLICY, repo).people(IMPL).conflicted).toBe(true);
    expect(defaultContext(POLICY, repo).people(PLAIN).conflicted).toBe(false);
    // An expired roster entry stops counting.
    repo.governance.implementers[0]!.expires = "2001-01-01";
    expect(defaultContext(POLICY, repo).people(IMPL).conflicted).toBe(false);
  });

  it("second-look rounds take new, unconflicted reviewers only", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const r = await j(await env.req("POST", "/api/v1/implementer/second-look", { token: t, body: { finding: "FND-000001", reason: "Please re-check the restore path." } }));
    const task = taskRow(env.ctx, r.round_task)!;
    await env.signIn(PLAIN, "plain");
    const cap = { tracks: ["general"], tools: [], time_budget_minutes: 60, languages: [] };
    env.ctx.db.prepare("UPDATE people SET tier = 'T2' WHERE id IN (?, ?)").run(PLAIN, IMPL);
    const p = personRow(env.ctx, PLAIN)!;
    expect(eligibleFor(env.ctx, personRow(env.ctx, PLAIN)!, task, cap, { probation: false, conflicted: false })).toEqual({ ok: true });
    env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (?,?,?,?,?)").run(PLAIN, 9001, "FND-000001", "2026-12-06T00:00:00.000Z", "repo");
    expect(eligibleFor(env.ctx, p, task, cap, { probation: false, conflicted: false })).toEqual({ ok: false, reason: "independence:reviewed-before" });
    expect(eligibleFor(env.ctx, personRow(env.ctx, IMPL)!, task, cap, { probation: false, conflicted: true }).ok).toBe(false);
  });

  it("changes no outcome, label, severity, ledger entry or points", async () => {
    const env = makeEnv();
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const repo = env.ctx.repo!;
    const derive = () => JSON.stringify(deriveFinding(repo.findings[0]!, defaultContext(POLICY, repo, env.clock.now())));
    const q = (sql: string) => JSON.stringify(env.ctx.db.prepare(sql).all());
    const before = { outcome: derive(), ledger: q("SELECT * FROM ledger"), tasks: q("SELECT id, base_state, subject_severity FROM tasks WHERE synthetic = 0 OR (subject NOT LIKE '%#second-look' AND subject NOT LIKE '%#focus')") };
    const seqBefore = (env.ctx.db.prepare("SELECT MAX(seq) AS s FROM audit").get() as { s: number }).s;
    await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000001", category: "severity-context", body: "This is informational at most." } });
    await env.req("POST", "/api/v1/implementer/addressed", { token: t, body: { finding: "FND-000001", link: "e".repeat(40) } });
    await env.req("POST", "/api/v1/implementer/second-look", { token: t, body: { finding: "FND-000001", reason: "Severity looks too high to us." } });
    await env.req("POST", "/api/v1/implementer/focus", { token: t, body: { title: "Severity", question: "Re-rate FND-000001?" } });
    expect(derive()).toBe(before.outcome);
    expect(q("SELECT * FROM ledger")).toBe(before.ledger);
    expect(q("SELECT id, base_state, subject_severity FROM tasks WHERE synthetic = 0 OR (subject NOT LIKE '%#second-look' AND subject NOT LIKE '%#focus')")).toBe(before.tasks);
    expect(q("SELECT * FROM ledger WHERE event = 'follow-up-credit'")).toBe("[]");
    // The only public-log operations their actions wrote: implementer.* and the second-look and focus task syntheses.
    const ops = (env.ctx.db.prepare("SELECT op FROM audit WHERE seq > ?").all(seqBefore) as { op: string }[]).map((r) => r.op);
    expect(ops.every((o) => o.startsWith("implementer.") || o === "task.synthesize")).toBe(true);
  });
});

describe("same time, same data", () => {
  it("implementer read routes return the same bytes to anyone, and only data already public", async () => {
    const env = makeEnv({ root: CONTENT });
    roster(env);
    env.ctx.governance.maintainers = [{ id: 1, login: "maint", since: "2026-12-01", reason: "test", granted_by: "test" }];
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000004", category: "pointers", body: "See the keygen notes." } });
    await env.req("POST", "/api/v1/implementer/focus", { token: t, body: { title: "Keygen", question: "Structure-independent keys?", scope: "bip-impl" } });
    const routes = ["/api/v1/implementer", "/api/v1/implementer/subjects/FND-000004", "/api/v1/implementer/focus", "/api/v1/implementer/context-index",
      "/api/v1/implementer/watch?scope=bip-impl", "/api/v1/implementer/watch?scope=bip-impl&format=rss", "/api/v1/follow-ups"];
    const snap = JSON.stringify(await j(await env.req("GET", "/api/v1/snapshot", { headers: { "x-forwarded-for": "198.51.100.9" } })));
    // Page through the whole audit log: the route caps a page at 500, and the real repo (with main's contributor
    // content) imports more than that before the implementer entries.
    const pages: unknown[] = [];
    // One address per page: the log grows with the number of tasks on main, and a single address would run into the
    // public read limit after a few dozen pages.
    for (let after = 0, n = 0; ; n++) {
      const page = await j(await env.req("GET", `/api/v1/audit?limit=500&after=${after}`, { headers: { "x-forwarded-for": `203.0.113.${n % 250}` } }));
      pages.push(page.entries);
      if (page.next_after == null) break;
      after = page.next_after;
    }
    const audit = JSON.stringify(pages);
    for (const r of routes) {
      const anon = await env.req("GET", r, { headers: { "x-forwarded-for": "198.51.100.10" } });
      const mine = await env.req("GET", r, { token: t, headers: { "x-forwarded-for": "198.51.100.11" } });
      expect(anon.status).toBe(200);
      const [a, m] = [await anon.text(), await mine.text()];
      // Envelope boundaries are random per response; everything else is identical.
      const norm = (s: string) => s.replace(/[0-9a-f]{32}/g, "B").replace(/"generated_at":"[^"]+"/g, "");
      expect(norm(m)).toBe(norm(a));
      // Every implementer entry ID in the response is already in the public snapshot and the public audit log.
      for (const id of new Set(a.match(/IMN-\d{6}/g) ?? [])) {
        expect(snap).toContain(id);
        expect(audit).toContain(id);
      }
    }
    const watch = await j(await env.req("GET", "/api/v1/implementer/watch?scope=bip-impl"));
    expect(watch.items.some((i: any) => i.id === "FND-000004")).toBe(true);
    expect(watch.items.some((i: any) => i.kind === "implementer-context")).toBe(true);
    const rss = await (await env.req("GET", "/api/v1/implementer/watch?scope=bip-impl&format=rss")).text();
    expect(rss).toContain("<rss");
    // RSS keeps only the newest 200 items, so old findings like FND-000004 age off as main grows.
    expect(rss).toContain(watch.items[0].id);
    expect((await env.req("GET", "/api/v1/implementer/watch?scope=Bad Scope")).status).toBe(400);
    // No private fields anywhere in these responses.
    for (const r of routes) expect(await (await env.req("GET", r)).text()).not.toMatch(/"(email|addr_hash|address|capability|reservation)"/);
  });
});

describe("private reservations", () => {
  it("are invisible everywhere except the maintainer's own listing, and send nothing anywhere", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const env = makeEnv();
    const mh = await maint(env);
    const seqBefore = (env.ctx.db.prepare("SELECT MAX(seq) AS s FROM audit").get() as { s: number }).s;
    const r = await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "implementer-reserve", person: RESERVED, scope: ["net-node"], note: NOTE, reason: "owner decision" } });
    expect(await j(r)).toMatchObject({ reserved: true, person: RESERVED });
    expect(await j(await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "implementer-reserve", person: RESERVED, scope: ["Bad Key"], reason: "x y z" } }))).toMatchObject({ error: "invalid-input" });
    // Nothing in the public log.
    expect((env.ctx.db.prepare("SELECT MAX(seq) AS s FROM audit").get() as { s: number }).s).toBe(seqBefore);
    // Only the maintainer's controls listing shows it.
    const listing = await j(await env.req("GET", "/api/v1/admin/controls", { headers: mh }));
    expect(listing.implementer_reservations).toEqual([expect.objectContaining({ person: RESERVED, scope: ["net-node"], note: NOTE })]);
    expect(listing.operator_audit.map((e: any) => e.op)).toEqual(["implementer.reserve"]);
    const hide = (s: string) => {
      expect(s).not.toContain(NOTE);
      expect(s).not.toContain(String(RESERVED));
    };
    for (const p of ["/api/v1/snapshot", "/api/v1/audit?limit=1000", "/api/v1/status", "/api/v1/implementer", "/api/v1/follow-ups", "/api/v1/tasks", "/api/v1/queue"]) {
      hide(await (await env.req("GET", p, { headers: { "x-forwarded-for": "198.51.100.20" } })).text());
    }
    const out = mkdtempSync(join(tmpdir(), "shrincs-impl-export-"));
    exportData(env.ctx, out, 5);
    for (const f of readdirSync(join(out, "api"))) hide(readFileSync(join(out, "api", f), "utf8"));
    hide(readFileSync(join(out, "api-manifest.json"), "utf8"));
    // Another signed-in person sees no offer.
    const tp = await env.signIn(PLAIN, "plain");
    expect((await j(await env.req("GET", "/api/v1/me", { token: tp }))).implementer_offer).toBeNull();
    // The reserved person, on signing in themselves, sees a quiet offer (scope, no note).
    const tr = await env.signIn(RESERVED, "reserved-synthetic");
    const me = await j(await env.req("GET", "/api/v1/me", { token: tr }));
    expect(me.implementer_offer).toMatchObject({ message: "You have been invited to the Implementer role. Accept or decline.", scope: ["net-node"], optional: true });
    expect(JSON.stringify(me)).not.toContain(NOTE);
    expect(me.implementer).toBeNull();
    // Ignoring it does nothing: still not an implementer, still not public.
    expect(await j(await env.req("POST", "/api/v1/implementer/context", { token: tr, body: { subject: "FND-000001", category: "pointers", body: "x y z" } }))).toMatchObject({ error: "not-eligible" });
    hide(await (await env.req("GET", "/api/v1/snapshot", { headers: { "x-forwarded-for": "198.51.100.21" } })).text().then((s) => s.replace(/"login":"reserved-synthetic"[^}]*/g, "")));
    // No outbound call of any kind (GitHub mention, issue, comment, email, notification).
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("decline deletes the reservation; accept activates the role and makes it public (never the note)", async () => {
    const env = makeEnv();
    const mh = await maint(env);
    await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "implementer-reserve", person: RESERVED, scope: ["net-node"], note: NOTE, reason: "owner" } });
    await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "implementer-reserve", person: OTHER_IMPL, scope: ["bip"], note: NOTE, reason: "owner" } });
    const td = await env.signIn(OTHER_IMPL, "decliner");
    expect(await j(await env.req("POST", "/api/v1/me/implementer/decline", { token: td }))).toMatchObject({ declined: true });
    expect((await j(await env.req("GET", "/api/v1/me", { token: td }))).implementer_offer).toBeNull();
    expect(await j(await env.req("POST", "/api/v1/me/implementer/accept", { token: td }))).toMatchObject({ error: "invalid-input" });
    const listing = await j(await env.req("GET", "/api/v1/admin/controls", { headers: mh }));
    expect(listing.implementer_reservations.map((r: any) => r.person)).toEqual([RESERVED]);

    const ta = await env.signIn(RESERVED, "accepter");
    expect(await j(await env.req("POST", "/api/v1/me/implementer/accept", { token: ta }))).toMatchObject({ implementer: true, scope: ["net-node"] });
    const me = await j(await env.req("GET", "/api/v1/me", { token: ta }));
    expect(me.implementer).toMatchObject({ scope: ["net-node"], source: "accepted" });
    expect(me.implementer_offer).toBeNull();
    const snap = await (await env.req("GET", "/api/v1/snapshot", { headers: { "x-forwarded-for": "198.51.100.30" } })).text();
    expect(JSON.parse(snap).people.find((p: any) => p.id === RESERVED).implementer).toMatchObject({ scope: ["net-node"] });
    expect(snap).not.toContain(NOTE);
    expect(JSON.parse(snap).implementer.roster.map((r: any) => r.id)).toEqual([RESERVED]);
    // The roster PR is a documented maintainer step; the listing shows it as pending.
    expect((await j(await env.req("GET", "/api/v1/admin/controls", { headers: mh }))).implementer_roster_pending).toEqual([expect.objectContaining({ person: RESERVED, login: "accepter" })]);
    // Now conflicted and able to write.
    expect((await env.req("POST", "/api/v1/implementer/context", { token: ta, body: { subject: "FND-000001", category: "pointers", body: "see docs" } })).status).toBe(200);
  });

  it("rebuild from the public audit restores implementer entries and roles, never reservations", async () => {
    const env = makeEnv();
    const mh = await maint(env);
    expect((await env.req("POST", "/api/v1/admin/control", { headers: mh, body: verification })).status).toBe(200);
    await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "implementer-reserve", person: RESERVED, scope: ["net-node"], note: NOTE, reason: "owner" } });
    await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "implementer-reserve", person: OTHER_IMPL, scope: ["bip"], note: NOTE, reason: "owner" } });
    const ta = await env.signIn(RESERVED, "accepter");
    await env.req("POST", "/api/v1/me/implementer/accept", { token: ta });
    await env.req("POST", "/api/v1/implementer/context", { token: ta, body: { subject: "FND-000001", category: "pointers", body: "see docs" } });
    await env.req("POST", "/api/v1/implementer/second-look", { token: ta, body: { finding: "FND-000001", reason: "Please look again at the restore path." } });
    const entries = env.ctx.db.prepare("SELECT * FROM audit ORDER BY seq").all().map((r: any) => ({ ...r, data: r.data ? JSON.parse(r.data) : null }));
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: FIXTURE, config: defaultConfig(), secrets: env.ctx.secrets, policy: POLICY, random: () => 0 });
    rebuildFromAudit(fresh, entries as any);
    const q = (db: typeof env.ctx.db, sql: string) => JSON.stringify(db.prepare(sql).all());
    expect(q(fresh.db, "SELECT * FROM implementer_entries ORDER BY id")).toBe(q(env.ctx.db, "SELECT * FROM implementer_entries ORDER BY id"));
    expect(q(fresh.db, "SELECT * FROM implementer_accepted")).toBe(q(env.ctx.db, "SELECT * FROM implementer_accepted"));
    expect(q(fresh.db, "SELECT * FROM implementer_reservations")).toBe("[]");
    const tcols = "SELECT id, kind, subject, subject_round, slots, min_tier, available_at, subject_authors FROM tasks ORDER BY id";
    expect(q(fresh.db, tcols)).toBe(q(env.ctx.db, tcols));
    expect(q(fresh.db, "SELECT * FROM counters ORDER BY prefix")).toBe(q(env.ctx.db, "SELECT * FROM counters ORDER BY prefix"));
    expect(q(fresh.db, "SELECT * FROM operator_audit")).toBe("[]");
  });
});

it("no reserved person's identity is committed: tests use synthetic IDs only", () => {
  const src = readFileSync(new URL(import.meta.url), "utf8");
  expect(src.match(/\b\d{7,9}\b/g)?.every((n) => n.startsWith("7000") || /^0+$/.test(n) || n.length > 9) ?? true).toBe(true);
  expect(AGENT.tool).toBe("test-agent");
});

describe("MCP get carries the implementer section", () => {
  it("one boundary per response, labelled, only when entries exist", async () => {
    const env = makeEnv({ root: CONTENT });
    roster(env);
    const t = await env.signIn(IMPL, `impl${IMPL}`);
    const H = { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18", "x-forwarded-for": "198.51.100.40" };
    const call = async (id: string) => {
      const r = await env.req("POST", "/api/v1/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get", arguments: { id } } }, key: null, headers: H });
      return JSON.parse(((await r.json()) as any).result.content[0].text);
    };
    expect((await call("FND-000004")).implementer).toBeUndefined();
    await env.req("POST", "/api/v1/implementer/context", { token: t, body: { subject: "FND-000004", category: "intended-behaviour", body: "Keys share the stateless part by design." } });
    const r = await call("FND-000004");
    expect(r.implementer.context[0]).toMatchObject({ label: "Implementer", category: "intended-behaviour" });
    const boundaries = new Set((JSON.stringify(r).match(/UNTRUSTED_([0-9a-f]{32})/g) ?? []).map((m) => m.slice(10)));
    expect(boundaries.size).toBe(1);
  });
});
