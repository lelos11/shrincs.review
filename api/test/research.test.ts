import { describe, expect, it } from "vitest";
import { BLOCKER_DAYS, BLOCKER_LIMIT, WHITEBOARD_SIZE, isEnvelope, type ResearchBoard } from "@shrincs/checker";
import { appendAudit } from "../src/audit.ts";
import { setControl } from "../src/controls.ts";
import { tx } from "../src/db.ts";
import { QUESTION_ASK, storeAsk } from "../src/implementers.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { DAY } from "../src/util.ts";
import { MIN, makeEnv, type TestEnv } from "./helpers.ts";

const route = "/internal/orchestrator/research";
const holder = 9_123_451;

async function brief(env: TestEnv) {
  const response = await env.internal(route, undefined, { method: "GET" });
  expect(response.status).toBe(200);
  return await response.json() as ResearchBoard & { completed: string[] };
}

function setup() {
  const env = makeEnv();
  const { ctx, clock } = env;
  const { db } = ctx;
  db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  let next = 0;
  function ask(target = "SPC-root", title = "Compare the entries") {
    const request = `test-question-${++next}`;
    const stored = tx(db, () => storeAsk(ctx, QUESTION_ASK, holder, {
      subject: "question", title, question: "Which entry is shown first?", targets: [target],
    }, true, request));
    const id = stored.task!;
    db.prepare("UPDATE tasks SET available_at = ? WHERE id = ?").run(new Date(+clock.now() - 3 * 60 * MIN).toISOString(), id);
    return id;
  }
  function lease(task: string, person: number, reason: string | null) {
    const id = `LSE-${900000 + ++next}`;
    const now = clock.now().toISOString();
    const expires = new Date(+clock.now() + 60 * MIN).toISOString();
    db.prepare(`INSERT INTO leases
      (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at, release_reason, ended_at)
      VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, task, person, now, now, expires, expires, reason ? "released" : "active", now, reason, reason ? now : null);
  }
  return { env, db, ask, lease };
}

describe("research board", () => {
  it("serves the same shortlist and revision to the signed worker and the publisher with fresh envelopes", async () => {
    const { env, ask, db } = setup();
    const task = ask("SPC-root", "A contributor's title");
    expect((await env.app.request(route)).status).toBe(401);
    expect((await env.internal(route, undefined, { method: "GET", key: "wrong" })).status).toBe(401);
    const before = db.prepare("SELECT COUNT(*) AS n FROM leases").get();
    const { completed, ...worker } = await brief(env);
    const published = buildSnapshot(env.ctx).research!;
    expect(completed).toEqual([]);
    expect(worker.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(worker.questions).toHaveLength(1);
    expect(worker.questions[0]).toMatchObject({ task, targets: ["SPC-root"], text: { object_id: task } });
    expect(isEnvelope(worker.questions[0]?.text)).toBe(true);
    expect(worker.questions[0]?.text.content).toContain("A contributor's title\nWhich entry is shown first?");
    expect(worker.questions[0]?.text.boundary).not.toBe(published.questions[0]?.text.boundary);
    const stable = (b: ResearchBoard) => ({ ...b, questions: b.questions.map(({ text, ...q }) => ({
      ...q, content: text.content.replaceAll(text.boundary, "boundary"),
    })) });
    expect(stable(worker)).toEqual(stable(published));
    expect(db.prepare("SELECT COUNT(*) AS n FROM leases").get()).toEqual(before);
  });

  it("uses distinct holders across reasons and never exposes their identity or counts guardrail releases", async () => {
    const { env, ask, lease } = setup();
    const task = ask();
    lease(task, holder, "blocked-tool");
    lease(task, holder, "blocked-tool");
    lease(task, holder, "blocked-knowledge");
    expect((await brief(env)).blockers).toEqual([]);
    lease(task, holder + 1, "premise-doubtful");
    const unrelated = ask();
    lease(unrelated, holder, "guardrail");
    lease(unrelated, holder + 1, "guardrail");
    const report = await brief(env);
    expect(report.questions.map((q) => q.task)).not.toContain(task);
    expect(report.blockers).toEqual([{
      task, kind: "lead-research", holders: 2,
      releases: { "blocked-tool": 1, "blocked-knowledge": 1, "premise-doubtful": 1 },
    }]);
    expect(JSON.stringify(report)).not.toContain(String(holder));
    expect(JSON.stringify(report)).not.toContain("guardrail");
  });

  it("discards old releases and releases against a previous task revision", async () => {
    const { env, ask, lease, db } = setup();
    const task = ask();
    lease(task, holder, "blocked-tool");
    lease(task, holder + 1, "blocked-tool");
    expect((await brief(env)).blocked).toBe(1);
    env.clock.advance(MIN);
    tx(db, () => appendAudit(db, {
      at: env.clock.now().toISOString(), actor: "system:import", op: "task.rebaseline", object: task, request_id: "new-version",
    }));
    expect((await brief(env)).blocked).toBe(0);
    env.clock.advance(MIN);
    lease(task, holder, "blocked-tool");
    lease(task, holder + 1, "blocked-tool");
    expect((await brief(env)).blocked).toBe(1);
    env.clock.advance(BLOCKER_DAYS * DAY + 1);
    expect((await brief(env)).blocked).toBe(0);
  });

  it("excludes hidden, paused, flagged, future, held, outdated, sourcing and verification work", async () => {
    const { env, db, ask, lease } = setup();
    const available = ask();
    const active = ask();
    lease(active, holder, null);
    db.prepare("UPDATE tasks SET baseline = 'R99' WHERE id = ?").run(ask());
    db.prepare("UPDATE tasks SET available_at = '2099-01-01T00:00:00Z' WHERE id = ?").run(ask());
    db.prepare("UPDATE tasks SET flagged = 1 WHERE id = ?").run(ask());
    db.prepare("UPDATE tasks SET base_state = 'done' WHERE id = ?").run(ask());
    for (const subject of ["SPC-root#sourcing", "MIS-000001#misalignment"]) {
      db.prepare("UPDATE tasks SET subject = ? WHERE id = ?").run(subject, ask());
    }
    setControl(env.ctx, `pause:task:${ask()}`, {}, "test", "operator:test");
    const result = await brief(env);
    expect(result.questions.map((q) => q.task)).toEqual([available]);
    expect(result.flagged).toBe(1);
    setControl(env.ctx, "pause:global", {}, "test", "operator:test");
    expect((await brief(env)).questions).toEqual([]);
  });

  it("bounds both lists and interleaves questions from different targets", async () => {
    const { env, ask, lease } = setup();
    for (let i = 0; i < WHITEBOARD_SIZE + 1; i++) ask("SPC-first");
    const second = ask("SPC-second");
    for (let i = 0; i < BLOCKER_LIMIT + 1; i++) {
      const task = ask();
      lease(task, holder, "blocked-tool");
      lease(task, holder + 1, "blocked-knowledge");
    }
    const result = await brief(env);
    expect(result.eligible).toBe(WHITEBOARD_SIZE + 2);
    expect(result.questions).toHaveLength(WHITEBOARD_SIZE);
    expect(result.questions[1]?.task).toBe(second);
    expect(result.blocked).toBe(BLOCKER_LIMIT + 1);
    expect(result.blockers).toHaveLength(BLOCKER_LIMIT);
  });

  it("reuses only recent valid roles from the same revision, without exposing their selections", async () => {
    const { env, db, ask } = setup();
    const task = ask();
    const { revision } = await brief(env);
    const run = {
      id: "sched-20261210T12", at: env.clock.now().toISOString(), trigger: "scheduled", dry_run: false,
      council: { revision, assessments: [
        { role: "scope", selection: { task, reason: "clarify-scope" } },
        { role: "coverage", selection: { task: "TASK-999999", reason: "check-prior-work" } },
        { role: "evidence", selection: null },
      ] },
    };
    expect((await env.internal("/internal/events", { type: "orchestrator.run", run })).status).toBe(200);
    const again = await brief(env);
    expect(again.completed).toEqual(["scope"]);
    expect(JSON.stringify(again)).not.toContain("clarify-scope");
    db.prepare("UPDATE tasks SET priority = priority + 1 WHERE id = ?").run(task);
    const changed = await brief(env);
    expect(changed.revision).not.toBe(revision);
    expect(changed.completed).toEqual([]);
    db.prepare("UPDATE tasks SET priority = priority - 1 WHERE id = ?").run(task);
    env.clock.advance(DAY);
    expect((await brief(env)).completed).toEqual([]);
  });
});
