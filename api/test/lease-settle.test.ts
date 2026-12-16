// Lease checks, heartbeats and submission links settle only the lease they act on (settleLease), instead of sweeping
// every active lease on the request path. The answer and the stored state must be what a full sweep gives.
import { describe, expect, it } from "vitest";
import { REQUEST_SWEEP_MIN_INTERVAL_MS, sweepIfStale } from "../src/leases.ts";
import { AGENT, MIN, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

async function claim(env: TestEnv, t: string, task: string): Promise<string> {
  const r = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task } })).json()) as any;
  expect(r.lease?.id).toBeTruthy();
  return r.lease.id as string;
}

const leaseRow = (env: TestEnv, id: string) =>
  env.ctx.db.prepare("SELECT state, release_reason, ended_at FROM leases WHERE id = ?").get(id) as { state: string; release_reason: string | null; ended_at: string | null };
const audits = (env: TestEnv, id: string) =>
  env.ctx.db.prepare("SELECT op, actor, reason, prior_state, new_state, data FROM audit WHERE object = ? AND actor = 'system:sweeper' ORDER BY rowid").all(id);
/** Move the clock past this lease's own expiry (heartbeat window), whatever the policy sets it to. */
function pastExpiry(env: TestEnv, ...ids: string[]): void {
  const latest = Math.max(...ids.map((id) => Date.parse((env.ctx.db.prepare("SELECT expires_at FROM leases WHERE id = ?").get(id) as { expires_at: string }).expires_at)));
  env.clock.advance(latest - env.clock.now().getTime() + MIN);
}
const verify = async (env: TestEnv, lease: string, holder: number) =>
  (await (await env.internal(`/internal/leases/verify?lease=${lease}&holder=${holder}`, undefined, { method: "GET" })).json()) as Record<string, unknown>;

/** Two contributors each holding a lease, both silent past their heartbeat window. */
async function twoOverdue(env: TestEnv): Promise<{ a: string; b: string }> {
  const ta = await contributor(env, 810, "first");
  const tb = await contributor(env, 811, "second");
  const a = await claim(env, ta, "TASK-000002");
  const b = await claim(env, tb, "unsolicited-finding");
  pastExpiry(env, a, b);
  return { a, b };
}

describe("settleLease on request paths", () => {
  it("a lease check expires that overdue lease, as a sweep would, and leaves other leases to the sweep", async () => {
    const env = makeEnv();
    const { a, b } = await twoOverdue(env);
    expect(leaseRow(env, a).state).toBe("active");
    const v = await verify(env, a, 810);
    expect(leaseRow(env, a).state).toBe("expired");
    expect(v).toMatchObject({ lease: a, state: "expired" });
    expect(audits(env, a)).toEqual([expect.objectContaining({ op: "lease.expire", actor: "system:sweeper", prior_state: "active", new_state: "expired", reason: "heartbeat-silence" })]);
    // No full sweep ran: the other overdue lease is untouched until the sweeper's timer.
    expect(leaseRow(env, b).state).toBe("active");
    expect(env.sweep().expired).toEqual([b]);
  });

  it("gives the same answer and the same stored state as a full sweep followed by the check", async () => {
    const settled = makeEnv();
    const swept = makeEnv();
    const l1 = await twoOverdue(settled);
    const l2 = await twoOverdue(swept);
    expect(l1).toEqual(l2); // same IDs in both: the environments are built the same way
    swept.sweep();
    for (const [lease, holder] of [[l1.a, 810], [l1.b, 811]] as const) {
      expect(await verify(settled, lease, holder)).toEqual(await verify(swept, lease, holder));
      expect(leaseRow(settled, lease)).toEqual(leaseRow(swept, lease));
      expect(audits(settled, lease)).toEqual(audits(swept, lease));
    }
  });

  it("an active lease that is not due is left as it is", async () => {
    const env = makeEnv();
    const t = await contributor(env, 820, "busy");
    const l = await claim(env, t, "TASK-000002");
    env.clock.advance(5 * MIN);
    expect(await verify(env, l, 820)).toMatchObject({ valid: true, state: "active" });
    expect(audits(env, l)).toEqual([]);
  });

  it("a heartbeat on an overdue lease reports it expired, as before, and the request alone expires it", async () => {
    const env = makeEnv();
    const t = await contributor(env, 830, "late");
    const l = await claim(env, t, "TASK-000002");
    pastExpiry(env, l);
    const r = await env.req("POST", `/api/v1/leases/${l}/heartbeat`, { token: await env.signIn(830, "late"), body: {} });
    // heartbeat() answers a lease that is no longer active with its state; it does not revive it.
    expect(r.status).toBe(200);
    expect(((await r.json()) as { state: string }).state).toBe("expired");
    expect(leaseRow(env, l).state).toBe("expired");
  });

  it("a stuck lease is released on its own heartbeats, without a full sweep, with the sweeper's reason", async () => {
    const env = makeEnv();
    const t0 = await contributor(env, 840, "quiet");
    const l = await claim(env, t0, "TASK-000002");
    // Heartbeats keep it alive but show no progress: stuck after 60 min, released 90 min later (policy leases.stuck).
    for (let m = 0; m < 170 && leaseRow(env, l).state === "active"; m += 10) {
      env.clock.advance(10 * MIN);
      await env.req("POST", `/api/v1/leases/${l}/heartbeat`, { token: await env.signIn(840, "quiet"), body: {} });
    }
    expect(leaseRow(env, l)).toMatchObject({ state: "released", release_reason: "no-progress" });
    expect(audits(env, l)).toEqual([expect.objectContaining({ op: "lease.release", actor: "system:sweeper", reason: "no-progress" })]);
  });
});

describe("sweepIfStale (next, claim)", () => {
  it("runs a full sweep at most once per interval", async () => {
    const env = makeEnv();
    const t = await contributor(env, 850, "n");
    sweepIfStale(env.ctx);
    const l = await claim(env, t, "TASK-000002");
    pastExpiry(env, l);
    // The last sweep was long before this, so this one runs and expires the lease.
    sweepIfStale(env.ctx);
    expect(leaseRow(env, l).state).toBe("expired");
    const t2 = await contributor(env, 851, "m");
    const l2 = await claim(env, t2, "unsolicited-finding");
    env.ctx.db.prepare("UPDATE leases SET expires_at = ? WHERE id = ?").run(new Date(env.clock.now().getTime() - 1000).toISOString(), l2);
    sweepIfStale(env.ctx); // within the interval of the last sweep: skipped
    expect(leaseRow(env, l2).state).toBe("active");
    env.clock.advance(REQUEST_SWEEP_MIN_INTERVAL_MS + 1);
    sweepIfStale(env.ctx);
    expect(leaseRow(env, l2).state).toBe("expired");
  });

  it("GET /internal/people requires HMAC and matches snapshot people without serializing the full snapshot", async () => {
    const env = makeEnv();
    await contributor(env, 860, "alice");
    await contributor(env, 861, "bob");
    expect((await env.req("GET", "/internal/people")).status).toBe(401);
    const res = await env.internal("/internal/people", undefined, { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { people: Array<{ id: number; login: string }> };
    const snap = (await (await env.req("GET", "/api/v1/snapshot")).json()) as { people: Array<{ id: number; login: string }> };
    expect(body.people).toEqual(snap.people);
    expect(body.people.map((p) => p.login)).toEqual(["alice", "bob"]);
  });

  it("GET /internal/people serves one answer for 5 seconds, and checks the signature every time", async () => {
    const env = makeEnv();
    await contributor(env, 862, "carol");
    const logins = async () => {
      const res = await env.internal("/internal/people", undefined, { method: "GET" });
      return ((await res.json()) as { people: { login: string }[] }).people.map((p) => p.login);
    };
    expect(await logins()).toEqual(["carol"]);
    await contributor(env, 863, "dave");
    env.clock.advance(4_000);
    expect(await logins()).toEqual(["carol"]);
    expect((await env.req("GET", "/internal/people")).status).toBe(401);
    expect((await env.internal("/internal/people", undefined, { method: "GET", key: "f".repeat(64) })).status).toBe(401);
    env.clock.advance(1_001);
    expect(await logins()).toEqual(["carol", "dave"]);
  });
});
