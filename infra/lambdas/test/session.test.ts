import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { envelope } from "../../../checker/src/envelope.ts";
import { fakeFetch, jsonResponse, type FakeRoute } from "../lib/fakes.ts";
import { BudgetGuard, ledgerKeys, MemoryLedgerStore } from "../orchestrator/budget.ts";
import { assessQuestions, type ResearchBrief } from "../orchestrator/council.ts";
import { ORCHESTRATOR_POLICY, type Price, type SubPass } from "../orchestrator/policy.ts";
import { ModelGateway, type ModelRequest } from "../orchestrator/providers.ts";
import { SessionProvider, sessionSecretArn } from "../orchestrator/session.ts";

it("selects direct inference only for an absent setting and requires a dedicated session secret", () => {
  expect(sessionSecretArn(undefined, "api")).toBeUndefined();
  expect(sessionSecretArn("sessions", "api")).toBe("sessions");
  for (const bad of ["", " ", "api", "api "]) expect(() => sessionSecretArn(bad, "api")).toThrow("SESSION_SECRET_ARN");
});

const model = "test-model";
const credential = "test-worker:test-credential";
const request: ModelRequest = { agent: "reader", system: "Read a document.", user: "What changed?", maxTokens: 128 };
const usage = { input: 80, output: 8, reasoning: 3, cache: { read: 2, write: 5 } };
const fail = "session execution failed";
const normalSteps = ["POST /api/session", "POST /api/session/ses_1/generate", "DELETE /api/session/ses_1"];
const failedSteps = ["POST /api/session", "POST /api/session/ses_1/generate", "POST /api/session/ses_1/interrupt", "DELETE /api/session/ses_1"];

function reply(text = "result", cost = 0) {
  return { data: { text, tokens: usage, cost } };
}

/** All four v2 operations are emulated in memory. Unexpected paths receive the fake's default error. */
function worker(profile: "operations" | "council" | "review", override: FakeRoute = () => undefined, auth = credential) {
  let sequence = 0;
  const options: RequestInit[] = [];
  const transport = fakeFetch(override, (r) => {
    if (r.method === "POST" && r.url.pathname === "/api/session") {
      const created = JSON.parse(r.body);
      return jsonResponse({ data: { ...created, id: `ses_${++sequence}` } });
    }
    if (!/^\/api\/session\/ses_\d+(?:\/(?:generate|interrupt))?$/.test(r.url.pathname)) return;
    if (r.method === "POST" && r.url.pathname.endsWith("/generate")) return jsonResponse(reply());
    if (r.method === "POST" && r.url.pathname.endsWith("/interrupt")) return jsonResponse({ interrupted: true });
    if (r.method === "DELETE") return new Response(null, { status: 204 });
    return undefined;
  });
  const provider = new SessionProvider(model, async () => auth, (url, init = {}) => {
    options.push(init);
    init.signal?.throwIfAborted();
    return transport(url, init);
  }, profile);
  const steps = () => transport.requests.map((r) => `${r.method} ${r.url.pathname}`);
  return { provider, steps, options, requests: transport.requests };
}

function gateway(priced = true) {
  const store = new MemoryLedgerStore();
  const limits = { monthlyCap: 10_000_000, dailyAllowance: 5_000_000, runCeiling: 1_000_000 };
  const guard = new BudgetGuard(store, limits, () => new Date("2026-12-15T12:00:00Z"), "n");
  const shares = Object.fromEntries(Object.entries(ORCHESTRATOR_POLICY.sub_passes).map(([k, v]) => [k, v.spend_share])) as Record<SubPass, number>;
  const prices: Record<string, Price> = priced ? { [`bedrock:${model}`]: { input: 1, output: 2, cache_read: 1, cache_write: 3 } } : {};
  return { gateway: new ModelGateway(guard, "run", prices, 512, shares), store };
}

afterEach(() => vi.restoreAllMocks());

describe("Isolated model sessions", () => {
  it.each([
    ["operations", "reader", 1024, 45_000],
    ["operations", "planner", 1024, 45_000],
    ["council", "coverage", 256, 45_000],
    ["review", undefined, 16_000, 120_000],
  ] as const)("performs one text turn for %s / %s on the fixed origin, then disposes it", async (profile, agent, output, timeout) => {
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    const w = worker(profile);
    const result = await w.provider.complete({ ...request, agent, maxTokens: output });
    expect(w.provider.sessionLimits).toEqual({ overhead: 2048, output });
    expect(result).toEqual({ text: "result", stopReason: "stop",
      usage: { inputTokens: 80, outputTokens: 11, cacheReadTokens: 2, cacheWriteTokens: 5 } });
    expect(w.steps()).toEqual(normalSteps);
    expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual([5000, timeout, 5000]);
    for (const [i, r] of w.requests.entries()) {
      expect(r.url.origin).toBe("https://sessions.shrincs.review");
      expect(r.url.search).toBe("");
      expect(r.headers).toEqual({ authorization: "Basic " + Buffer.from(credential).toString("base64"), "content-type": "application/json" });
      expect(w.options[i]?.redirect).toBe("error");
      expect(w.options[i]?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(JSON.parse(w.requests[0]!.body)).toEqual({
      title: "Review " + (agent ?? "review"), agent: agent ?? "review", model: { providerID: "amazon-bedrock", id: model, variant: profile },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    expect(JSON.parse(w.requests[1]!.body)).toEqual({ prompt: request.system + "\n\n" + request.user });
  });

  it("runs each advisory role in a separate session and forwards only task selections", async () => {
    const task = "TASK-000123";
    const brief: ResearchBrief = {
      revision: "a".repeat(64), baseline: "R4", completed: [], blockers: [], eligible: 1, blocked: 0, flagged: 0, omitted: 0,
      questions: [{ task, text: envelope("What evidence supports the claim?", task, 1),
        source: "ASK-000001", targets: ["SPC-state"], priority: 1, available_at: "2026-12-15T12:00:00Z" }],
    };
    const selection = { task, reason: "seek-controls" };
    const w = worker("council", (r) => {
      if (!r.url.pathname.endsWith("/generate")) return;
      const first = r.url.pathname === "/api/session/ses_1/generate";
      return jsonResponse(reply(JSON.stringify(first ? { ...selection, extra: "discard me" } : selection)));
    });
    const { gateway: gw } = gateway();
    const result = await assessQuestions(brief, w.provider, gw);
    expect(result).toEqual({ revision: brief.revision, assessments: [
      { role: "scope", selection: null }, { role: "evidence", selection }, { role: "coverage", selection },
    ] });
    expect(w.steps()).toEqual([1, 2, 3].flatMap((n) => ["POST /api/session", `POST /api/session/ses_${n}/generate`, `DELETE /api/session/ses_${n}`]));
    const messages = w.requests.filter((r) => r.url.pathname.endsWith("/generate"));
    expect(w.requests.filter((r) => r.url.pathname === "/api/session").map((m) => JSON.parse(m.body).agent)).toEqual(["scope", "evidence", "coverage"]);
    for (const m of messages) {
      expect(m.body).toContain("UNTRUSTED_");
      expect(m.body).not.toContain("discard me");
    }
    expect(gw.calls).toHaveLength(3);
  });

  it("uses existing model prices, reserves the server ceiling and retains the reservation on uncertain deletion", async () => {
    const w = worker("operations", (r) => r.method === "DELETE" && r.url.pathname.endsWith("ses_2") ? jsonResponse(false) : undefined);
    const { gateway: gw, store } = gateway();
    const req = { system: request.system, user: "Check the naïve case.", maxTokens: 128 };
    const reserved = (Buffer.byteLength(req.system + req.user) + 2048) * 3 + 1024 * 2;
    expect(await gateway(false).gateway.call(w.provider, "graph-gardener", "reader", req)).toMatchObject({ ok: false, reason: "no-price" });
    expect(w.steps()).toEqual([]);
    expect(await gw.call(w.provider, "graph-gardener", "reader", req)).toEqual({ ok: true, text: "result", reserved, actual: 119 });
    expect(await gw.call(w.provider, "graph-gardener", "planner", req)).toEqual({ ok: false, reason: "provider-error", reserved, actual: reserved });
    expect((await store.get(ledgerKeys.run("run")))?.committed).toBe(reserved + 119);
  });

  it.each([[0.000001, 119, true], [0.000200, 200, true], [0.0002001, 201, true], [0.1, 100_000, false]] as const)(
    "books the larger of usage and the reported USD charge %s, withholding an over-budget result", async (cost, actual, ok) => {
      const w = worker("operations", (r) => r.url.pathname.endsWith("/generate") ? jsonResponse(reply("result", cost)) : undefined);
      const { gateway: gw, store } = gateway();
      const result = await gw.call(w.provider, "graph-gardener", "reader", request);
      expect(result).toMatchObject({ actual, ok });
      if (!ok) expect(result).not.toHaveProperty("text");
      expect((await store.get(ledgerKeys.run("run")))?.committed).toBe(actual);
      expect(w.steps()).toEqual(normalSteps);
    },
  );

  it.each([
    ["operations", undefined, 1], ["operations", "scope", 1], ["operations", "review", 1],
    ["council", "planner", 1], ["council", "scope", 257], ["review", "coverage", 1], ["review", undefined, 16_001],
    ["operations", "reader", 1025], ["operations", "reader", -1], ["operations", "planner", 0.5],
  ] as const)("rejects an invalid %s request for %s with limit %s before creation", async (profile, agent, maxTokens) => {
    const w = worker(profile);
    await expect(w.provider.complete({ ...request, agent, maxTokens })).rejects.toThrow(fail);
    expect(w.steps()).toEqual([]);
  });

  it.each(["", "invalid", "a:", "bad user:test", "a:x\nmore", "a:contains space", "a:ÿ", "u".repeat(65) + ":x"])(
    "rejects malformed credentials before transmission (%#)", async (value) => {
      const w = worker("operations", undefined, value);
      await expect(w.provider.complete(request)).rejects.toThrow(fail);
      expect(w.steps()).toEqual([]);
    },
  );

  it.each(["ses_../other", "ses_1?next=elsewhere", "ses_" + "a".repeat(101), "https://example.invalid"])(
    "rejects unsafe service-provided IDs before forming another URL (%#)", async (id) => {
      const w = worker("operations", () => jsonResponse({ data: { id } }));
      await expect(w.provider.complete(request)).rejects.toThrow(fail);
      expect(w.steps()).toEqual(["POST /api/session"]);
    },
  );

  it.each([
    { agent: "planner" }, { agent: undefined }, { model: undefined }, { model: { id: "other", providerID: "amazon-bedrock" } },
    { model: { id: model, providerID: "other" } }, { model: { id: model, providerID: "amazon-bedrock", variant: "other" } },
    { model: { id: model, providerID: "amazon-bedrock", variant: "default" } },
    { model: { id: model, providerID: "amazon-bedrock" } }, { permissions: undefined }, { permissions: [] }, { permissions: [{ action: "*", resource: "*", effect: "allow" }] },
    { permissions: [{ action: "file", resource: "*", effect: "deny" }] },
    { permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }] },
  ])("never sends text to a mismatched server session (%#)", async (patch) => {
    const w = worker("operations", (r) => r.url.pathname === "/api/session"
      ? jsonResponse({ data: { ...JSON.parse(r.body), id: "ses_1", ...patch } }) : undefined);
    await expect(w.provider.complete(request)).rejects.toThrow(fail);
    expect(w.steps()).toEqual(["POST /api/session", "POST /api/session/ses_1/interrupt", "DELETE /api/session/ses_1"]);
  });

  it("keeps profile limits and permissions consistent with the deployed model settings", () => {
    const load = (name: string) => JSON.parse(readFileSync(new URL("../../host/research/" + name, import.meta.url), "utf8"));
    const config = load("profiles.json");
    expect(config.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(Object.keys(config.agents).sort()).toEqual(["coverage", "evidence", "planner", "reader", "review", "scope"]);
    const settings = load("model-settings.json");
    for (const id of ["operations", "council", "review"] as const) {
      const variant = settings.variants.find((v: { id: string }) => v.id === id);
      expect(variant.body.inferenceConfig.maxTokens).toBe(worker(id).provider.sessionLimits.output);
    }
  });

  it.each([
    { text: 42 }, { error: "service echoed a private field" }, { finish: "length" }, { tokens: undefined },
    { cost: undefined }, { cost: "1" }, { cost: null }, { cost: -0.1 }, { cost: Number.MAX_VALUE },
    { tokens: { ...usage, input: 0, cache: { read: 0, write: 0 } } }, { tokens: { ...usage, output: 0 } }, { tokens: { ...usage, input: 2100 } },
    { tokens: { ...usage, cache: { read: 2100, write: 1 } } }, { tokens: { ...usage, cache: { read: 1 } } },
    { tokens: { ...usage, reasoning: -1 } }, { tokens: { ...usage, output: 1024 } }, { tokens: { ...usage, output: 1.1 } },
  ])("interrupts and deletes on invalid text, charge or usage (%#)", async (patch) => {
    const w = worker("operations", (r) => r.url.pathname.endsWith("/generate")
      ? jsonResponse({ data: { ...reply().data, ...patch } }) : undefined);
    await expect(w.provider.complete(request)).rejects.toThrow(/^session execution failed$/);
    expect(w.steps()).toEqual(failedSteps);
  });

  it.each([reply().data, { data: { queued: true } }, { info: {}, parts: [] }])("rejects other response formats (%#)", async (body) => {
    const w = worker("operations", (r) => r.url.pathname.endsWith("/generate") ? jsonResponse(body) : undefined);
    await expect(w.provider.complete(request)).rejects.toThrow(fail);
    expect(w.steps()).toEqual(failedSteps);
  });

  it.each(["whitespace", "oversize", "bad JSON", "failed HTTP", "accepted"])("discards %s responses without exposing service data", async (kind) => {
    const w = worker("operations", (r) => {
      if (!r.url.pathname.endsWith("/generate")) return;
      if (kind === "accepted") return jsonResponse(reply(), 202);
      if (kind === "failed HTTP") return jsonResponse({ detail: "private details" }, 403);
      if (kind === "bad JSON") return new Response("private details");
      return jsonResponse(reply(kind === "whitespace" ? " \t" : "a".repeat(512 * 1024)));
    });
    await expect(w.provider.complete(request)).rejects.toThrow(/^session execution failed$/);
    expect(w.steps()).toEqual(failedSteps);
  });

  it("times out the turn and still attempts deletion when interrupt also fails", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => ms === 45_000
      ? AbortSignal.abort(new Error("timed out")) : new AbortController().signal);
    const w = worker("operations", (r) => {
      if (r.url.pathname.endsWith("/interrupt")) throw new Error("interrupt failed");
    });
    await expect(w.provider.complete(request)).rejects.toThrow(/^session execution failed$/);
    expect(w.options.map((o) => o.signal?.aborted)).toEqual([false, true, false, false]);
    expect(w.steps()).toEqual(["POST /api/session", "POST /api/session/ses_1/interrupt", "DELETE /api/session/ses_1"]);
  });

  it.each([null, true, { ok: true }])("requires empty status 204 for deletion (%#)", async (value) => {
    const w = worker("operations", (r) => r.method === "DELETE" ? jsonResponse(value) : undefined);
    await expect(w.provider.complete(request)).rejects.toThrow(fail);
    expect(w.steps()).toEqual(normalSteps);
  });
});
