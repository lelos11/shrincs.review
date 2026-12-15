// Meta-orchestrator pass (01 §8; 03 §2.3 C). One invocation = at most one pass:
//   kill switch → trigger → Task API pause flag → pass admission (cadence/debounce) → inputs →
//   lease steward (deterministic) → intake triage, queue balance, task refiner, graph gardener (reader → planner →
//   policy executor) → execute (or record, in dry-run) → health reporter (run report, REQ-815).
// GitHub, the Task API, the ledger and the model providers are ports; main.ts wires the real ones.
import { assessQuestions, withBlockers, type ResearchBrief } from "./council.ts";
import type { ResearchCouncil } from "../../../checker/src/research-whiteboard.ts";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { BudgetGuard, microsToUsd, type LedgerStore, type Micros } from "./budget.ts";
import type { OrchestratorConfig } from "./config.ts";
import { PolicyExecutor, type ExecAction, type PrExec, type PrPause } from "./executor.ts";
import { sanitizeInputs } from "./ids.ts";
import { admitPass, type Trigger } from "./passes.ts";
import { buildPlannerRequest, labelVocabulary, PLANNER_SYSTEM, validatePlannerOutput, type PlannedAction } from "./planner.ts";
import type { SubPass } from "./policy.ts";
import { ModelGateway, worstCaseMicros, utf8Bytes, type CallRecord, type ModelProvider } from "./providers.ts";
import { buildReaderRequest, envelopeText, lineCount, validateReaderOutput, type Dropped, type ReaderInput, type ReaderItem } from "./reader.ts";
import type { GraphNodeInput, IntakeItem, OrchestratorPrStats, PassInputs, QueueStats, ReassignableLease, TargetType, TaskStat } from "./types.ts";

export interface TaskApiPort {
  /** True when the Task API's orchestrator pause flag (or a global pause) is set. Throws when unreachable. */
  orchestratorPaused(): Promise<boolean>;
  reassignableLeases(): Promise<ReassignableLease[]>;
  /** New findings, questions and prior-work reports; user text enveloped (REQ-572). */
  intake(): Promise<IntakeItem[]>;
  researchBrief?(): Promise<ResearchBrief>;
  taskStats(): Promise<TaskStat[]>;
  queueStats(): Promise<QueueStats>;
  /** POST /api/v1/admin/leases/:id/reassign with the per-run credential. */
  reassign(lease: string, reason: string, idempotencyKey: string, runId: string): Promise<void>;
  /** POST /internal/events `{type: "orchestrator.run", run}` (internal HMAC). */
  publishRunReport(report: RunReport): Promise<void>;
}

export interface GithubPort {
  orchestratorPrStats(windowDays: number): Promise<OrchestratorPrStats>;
  /** Graph nodes with enveloped summaries, and the known spec-area slugs. */
  graphNodes(): Promise<GraphNodeInput[]>;
  areas(): Promise<string[]>;
  setLabel(target: { type: TargetType; number: number }, op: "add" | "remove", label: string): Promise<void>;
  /** Push `files` to `branch` (under orchestrator/**) and open the PR. Returns the PR number. */
  openPr(pr: PrExec): Promise<number>;
}

export interface OrchestratorDeps {
  config: OrchestratorConfig;
  ledger: LedgerStore;
  providers: ModelProvider[];
  council?: ModelProvider;
  taskApi: TaskApiPort;
  github: GithubPort;
  now?: () => Date;
  nonce?: string;
  log?: (line: Record<string, unknown>) => void;
  /** Structured warning events (lowercase dotted names), separate from the `log` pass lines. */
  warn?: (msg: string, fields: Record<string, unknown>) => void;
}

export interface RunReport {
  id: string;
  at: string;
  trigger: Trigger["kind"];
  dry_run: boolean;
  council?: ResearchCouncil;
  inputs: Record<string, number>;
  /** Executed direct actions with their inverse (REQ-814); in dry-run, the actions that would have run. */
  actions: { type: string; object: string; inverse: string; status: "done" | "planned" | "failed" }[];
  dropped: { type: string; reason: string }[];
  prs: string[];
  pr_pause: PrPause;
  spend_usd: number;
  calls: CallRecord[];
  budget: { run_ceiling_usd: number; daily_allowance_usd: number; monthly_cap_usd: number; month_committed_usd: number; day_committed_usd: number };
}

export type PassResult =
  | { status: "disabled" | "ignored"; reason: string }
  | { status: "skipped"; reason: string; run_id?: string }
  | { status: "completed"; report: RunReport };

/** Map the Lambda event to a trigger. SQS bodies are never read: only the fact that events arrived matters. */
export function parseTrigger(event: unknown, now: Date): Trigger | null {
  const e = event as { pass?: unknown; Records?: { eventSource?: unknown }[] } | null;
  if (e && e.pass === "scheduled") return { kind: "scheduled", at: now };
  if (e && Array.isArray(e.Records) && e.Records.length > 0 && e.Records.every((r) => r?.eventSource === "aws:sqs")) return { kind: "event", at: now };
  return null;
}

const BLOCKING = ["blocked-tool", "blocked-knowledge", "premise-doubtful"];

class PassPortFailure {
  readonly _tag = "Orchestrator.PassPortFailure";
  constructor(readonly cause: unknown) {}
}

function portCall<A>(call: () => Promise<A>) {
  return Effect.tryPromise({ try: call, catch: (cause) => new PassPortFailure(cause) });
}

// These ports cannot cancel a dispatched write. Join it, including gateway settlement,
// before observing interruption; keep the boundary between writes interruptible.
function mutation<A>(call: () => Promise<A>) {
  return Effect.uninterruptible(portCall(call));
}

/** Run one scoped pass, preserving original port errors for the Lambda caller. */
export function runPass(deps: OrchestratorDeps, event: unknown): Promise<PassResult> {
  return Effect.runPromise(passWorkflow(deps, event).pipe(
    Effect.scoped,
    Effect.mapError((error) => error.cause),
  ));
}

const passWorkflow = Effect.fnUntraced(function* (deps: OrchestratorDeps, event: unknown): Effect.fn.Return<PassResult, PassPortFailure> {
  const { config, taskApi, github } = deps;
  const policy = config.policy;
  const now = deps.now ?? (() => new Date());
  const nonce = deps.nonce ?? randomUUID();
  const log = deps.log ?? (() => {});
  if (!config.enabled) return { status: "disabled", reason: "ORCHESTRATOR_ENABLED is not true" };
  const trigger = parseTrigger(event, now());
  if (!trigger) return { status: "ignored", reason: "unknown-trigger" };

  // Kill switch in the Task API (REQ-816): fail closed if it can't be read.
  const paused = yield* Effect.result(portCall(() => taskApi.orchestratorPaused()));
  if (Result.isFailure(paused)) return { status: "skipped", reason: "task-api-unreachable" };
  if (paused.success) return { status: "skipped", reason: "paused" };

  const admitted = yield* mutation(() => admitPass(deps.ledger, policy, trigger, nonce));
  if (!admitted.ok) return { status: "skipped", reason: admitted.reason, run_id: admitted.runId };
  const runId = admitted.runId;
  const provider = deps.providers[0];
  if (!provider) return { status: "skipped", reason: "no-provider", run_id: runId };

  // ---- inputs (01 §8.2)
  const raw = yield* Effect.all({
    intake: portCall(() => taskApi.intake()),
    leases: portCall(() => taskApi.reassignableLeases()),
    tasks: portCall(() => taskApi.taskStats()),
    queue: portCall(() => taskApi.queueStats()),
    prs: portCall(() => github.orchestratorPrStats(policy.approval_monitor.window_days)),
    graph: portCall(() => github.graphNodes()),
    areas: portCall(() => github.areas()),
  }, { concurrency: 7 });
  // Strict ID/integer validation of everything that can reach the planner or the executor (REQ-578).
  const scheduled = trigger.kind === "scheduled" && !!taskApi.researchBrief;
  const brief = scheduled ? yield* portCall(() => taskApi.researchBrief!()).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
  const clean = sanitizeInputs({ ...raw, tasks: withBlockers(raw.tasks, brief) });
  const { intake, leases, tasks, queue, prs, graph, areas } = clean.inputs;
  const dropped: Dropped[] = clean.dropped.map((kind) => ({ stage: "reader", type: `input-${kind}`, reason: "bad-id" }));
  if (scheduled && !brief) dropped.push({ stage: "reader", type: "research", reason: "unavailable" });
  const texts = new Map<string, { text: string; author_id: number | null }>();
  const goodIntake: IntakeItem[] = [];
  for (const i of intake) {
    const t = envelopeText(i.text);
    if (t === null || i.text.object_id !== i.object_id) { dropped.push({ stage: "reader", type: "input", reason: "bad-envelope" }); continue; }
    texts.set(i.object_id, { text: t, author_id: i.text.author_id });
    goodIntake.push(i);
  }
  const goodGraph: GraphNodeInput[] = [];
  for (const g of graph) {
    const t = envelopeText(g.text);
    if (t === null || g.text.object_id !== g.object_id) { dropped.push({ stage: "reader", type: "input", reason: "bad-envelope" }); continue; }
    texts.set(g.object_id, { text: t, author_id: g.text.author_id });
    goodGraph.push(g);
  }
  const inputs: PassInputs = { intake: goodIntake, graph: goodGraph, leases, tasks, queue, prs, areas };

  // REQ-812 open-PR pause, REQ-816 approval-rate monitor.
  const decided = prs.approved + prs.rejected_as_malfunction;
  const prPause: PrPause = prs.open >= policy.caps.open_pr_pause_threshold ? "open-pr-threshold"
    : decided >= policy.approval_monitor.min_decided && prs.approved / decided < policy.approval_monitor.floor ? "approval-rate" : null;

  const exec = new PolicyExecutor({ runId, policy, inputs, texts, prPause });
  const guard = new BudgetGuard(deps.ledger, config.limits, now, nonce);
  const shares = Object.fromEntries(Object.entries(policy.sub_passes).map(([k, v]) => [k, v.spend_share])) as Record<SubPass, number>;
  const gw = new ModelGateway(guard, runId, policy.prices_usd_per_mtok, policy.model_calls.prompt_overhead_tokens, shares, deps.warn);
  const knownIds = [...new Set([...goodIntake.map((i) => i.object_id), ...goodGraph.map((g) => g.object_id), ...tasks.slice(0, 24).map((t) => t.task)])];
  const vocab = labelVocabulary(policy, areas);
  let deferred = 0;

  // ---- lease steward: deterministic, no model (expired/released slots go back to the queue only)
  for (const l of leases) if ((l.state === "expired" || l.state === "released") && !l.reassigned) exec.admit({ type: "reassign", sub_pass: "lease-steward", lease: l.id });

  /** Reader over enveloped items, sized so the planner call of the same sub-pass still fits. */
  const read = Effect.fnUntraced(function* (subPass: SubPass, items: ReaderInput[]): Effect.fn.Return<ReaderItem[], PassPortFailure> {
    if (items.length === 0) return [];
    const price = gw.priceFor(provider);
    if (!price) { dropped.push({ stage: "reader", type: "call", reason: "no-price" }); return []; }
    const batch: ReaderInput[] = [];
    const reserveBySize = new Map<number, Micros>();
    let overBudget = false;
    for (const it of items) {
      if (batch.length >= policy.model_calls.max_items_per_reader_call) break;
      const lines = lineCount(envelopeText(it.envelope) ?? "");
      // Oversize items stay out of the batch; the count below defers each skipped item once.
      if (lines > policy.model_calls.max_lines_per_item) continue;
      const trial = buildReaderRequest([...batch, it], areas, knownIds, policy.model_calls.reader_max_tokens);
      // Reserve for the proposed batch. A full batch may never fit when using isolated sessions.
      const n = batch.length + 1;
      const plannerWorst = reserveBySize.get(n) ?? plannerReserve(n, subPass);
      reserveBySize.set(n, plannerWorst);
      if (worstCaseMicros(trial, price, policy.model_calls.prompt_overhead_tokens, provider) + plannerWorst > gw.remainingFor(subPass)) { overBudget = true; continue; }
      batch.push(it);
    }
    deferred += items.length - batch.length;
    // Make a budget stall visible in the report instead of only a large deferred count.
    if (batch.length === 0 && overBudget) dropped.push({ stage: "reader", type: "call", reason: "sub-pass-budget" });
    if (batch.length === 0) return [];
    const req = buildReaderRequest(batch, areas, knownIds, policy.model_calls.reader_max_tokens);
    const res = yield* mutation(() => gw.call(provider, subPass, "reader", req));
    if (!res.ok) { dropped.push({ stage: "reader", type: "call", reason: res.reason }); return []; }
    const v = validateReaderOutput(res.text, {
      batch: new Map(batch.map((b) => [b.id, lineCount(envelopeText(b.envelope) ?? "")])),
      knownIds: new Set(knownIds), areas: new Set(areas), policy,
    });
    dropped.push(...v.dropped);
    return v.items;
  });

  /** Worst case of the planner call that follows a reader call over `n` items (its payload is IDs and enums). */
  const plannerReserve = (n: number, subPass: SubPass): Micros => {
    const price = gw.priceFor(provider);
    if (!price) return 0;
    const labelBytes = policy.sub_passes[subPass].labels ? utf8Bytes(vocab.join(",")) * 2 : 0;
    const bytes = utf8Bytes(PLANNER_SYSTEM) + 400 * n + labelBytes + 2000;
    return worstCaseMicros({ system: "", user: "x".repeat(bytes), maxTokens: policy.model_calls.planner_max_tokens }, price, policy.model_calls.prompt_overhead_tokens, provider);
  };

  const plan = Effect.fnUntraced(function* (subPass: SubPass, items: (ReaderItem & { kind: string; labels: string[] })[], extra: { tasks?: TaskStat[]; queue?: QueueStats }) {
    const caps = policy.sub_passes[subPass];
    // Never size a prompt from the entire catalog. Fit the best prefix in this pass's remaining budget.
    const batch = extra.tasks?.slice(0, policy.model_calls.max_items_per_reader_call);
    const request = () => buildPlannerRequest({
      subPass, items, labelVocabulary: caps.labels ? vocab : [], remaining: { labels: caps.labels, prs: prPause ? 0 : caps.prs },
      queue: extra.queue, tasks: batch,
    }, policy.model_calls.planner_max_tokens);
    const price = gw.priceFor(provider);
    let req = request();
    while (price && batch?.length && worstCaseMicros(req, price, policy.model_calls.prompt_overhead_tokens, provider) > gw.remainingFor(subPass)) {
      batch.pop();
      req = request();
    }
    if (batch && extra.tasks) {
      deferred += extra.tasks.length - batch.length;
      if (!batch.length) { dropped.push({ stage: "planner", type: "call", reason: "sub-pass-budget" }); return; }
    }
    const res = yield* mutation(() => gw.call(provider, subPass, "planner", req));
    if (!res.ok) { dropped.push({ stage: "planner", type: "call", reason: res.reason }); return; }
    const v = validatePlannerOutput(res.text, subPass);
    dropped.push(...v.dropped);
    for (const a of v.actions) {
      if (batch && a.type === "propose" && a.objects.some((id) => !batch.some((t) => t.task === id))) {
        dropped.push({ stage: "planner", type: "propose", reason: "outside-task-batch" });
      } else exec.admit(a as PlannedAction);
    }
  });

  const safeLabels = (ls: string[]) => ls.filter((l) => /^[a-z]+:[a-z0-9-]{1,60}$/.test(l));

  // ---- intake triage
  if (goodIntake.length > 0) {
    const read1 = yield* read("intake-triage", goodIntake.map((i) => ({ id: i.object_id, kind: i.kind, envelope: i.text })));
    const byId = new Map(goodIntake.map((i) => [i.object_id, i]));
    if (read1.length > 0) yield* plan("intake-triage", read1.map((r) => ({ ...r, kind: byId.get(r.id)?.kind ?? "unknown", labels: safeLabels(byId.get(r.id)?.labels ?? []) })), {});
  }
  // ---- queue balance (structured inputs only)
  if (tasks.length > 0 && (queue.review_backlog > 0 || queue.intake_last_24h > 0)) yield* plan("queue-balance", [], { tasks, queue });
  // ---- task refiner: tasks with repeated blocked-* / premise-doubtful releases
  const ranked = new Map((Array.isArray(brief?.blockers) ? brief.blockers : []).slice(0, 24).map((b, i) => [b?.task, i]));
  const troubled = tasks.filter((t) => BLOCKING.reduce((a, r) => a + (t.releases[r] ?? 0), 0) >= 2)
    .sort((a, b) => (ranked.get(a.task) ?? Infinity) - (ranked.get(b.task) ?? Infinity));
  if (troubled.length > 0) yield* plan("task-refiner", [], { tasks: troubled });
  // ---- graph gardener
  if (goodGraph.length > 0) {
    const read2 = yield* read("graph-gardener", goodGraph.map((g) => ({ id: g.object_id, kind: "graph-node", envelope: g.text })));
    if (read2.length > 0) yield* plan("graph-gardener", read2.map((r) => ({ ...r, kind: "graph-node", labels: [] })), {});
  }

  // Advisory readers use only the remaining graph budget. Their output never enters the executor.
  const council = brief && deps.council ? yield* mutation(() => assessQuestions(brief, deps.council!, gw)) : undefined;
  // ---- execute (or record)
  const actions: RunReport["actions"] = [];
  const prUrls: string[] = [];
  for (const a of exec.admitted) {
    const entry = describe(a);
    if (config.dryRun) { actions.push({ ...entry, status: "planned" }); if (a.kind === "pr") prUrls.push(`planned:${a.branch}`); continue; }
    const outcome = yield* Effect.result(mutation<void | number>(() => {
      if (a.kind === "label") return github.setLabel(a.target, a.op, a.label);
      if (a.kind === "reassign") return taskApi.reassign(a.lease, `orchestrator ${runId}: lease steward returns a ${leases.find((l) => l.id === a.lease)?.state ?? "dead"} slot to the queue`, `${runId}-${a.lease}`, runId);
      return github.openPr(a);
    }));
    if (Result.isSuccess(outcome) && a.kind === "pr") prUrls.push(`#${outcome.success}`);
    actions.push({ ...entry, status: Result.isSuccess(outcome) ? "done" : "failed" });
  }

  // ---- health reporter (REQ-815)
  // Only the wire report needs numeric zeros. Keep a failed read distinct from an empty ledger.
  const usage = yield* portCall(() => guard.read(runId)).pipe(
    Effect.match({ onFailure: () => null, onSuccess: (totals) => totals }),
  );
  const report: RunReport = {
    id: runId,
    at: now().toISOString(),
    trigger: trigger.kind,
    dry_run: config.dryRun,
    ...(council && { council }),
    inputs: { intake: intake.length, graph_nodes: graph.length, leases: leases.length, tasks: tasks.length, open_orchestrator_prs: prs.open, deferred },
    actions,
    dropped: [...dropped, ...exec.dropped].map((d) => ({ type: `${d.stage}:${d.type}`, reason: d.reason })),
    prs: prUrls,
    pr_pause: prPause,
    spend_usd: microsToUsd(gw.totalActual),
    calls: gw.calls,
    budget: {
      run_ceiling_usd: microsToUsd(config.limits.runCeiling), daily_allowance_usd: microsToUsd(config.limits.dailyAllowance),
      monthly_cap_usd: microsToUsd(config.limits.monthlyCap), month_committed_usd: microsToUsd(usage?.month ?? 0), day_committed_usd: microsToUsd(usage?.day ?? 0),
    },
  };
  const published = yield* Effect.isSuccess(mutation(() => taskApi.publishRunReport(report)));
  if (!published) log({ msg: "run report not published", run: runId });
  log({
    msg: "orchestrator pass", run: runId, dry_run: config.dryRun, actions: actions.length, dropped: report.dropped.length, spend_usd: report.spend_usd,
    ...(usage === null ? { budget_usage: "read_failed_reported_zero" } : {}),
  });
  return { status: "completed", report };
});

function describe(a: ExecAction): { type: string; object: string; inverse: string } {
  switch (a.kind) {
    case "label": return { type: `label.${a.op}`, object: `${a.object} (${a.target.type}#${a.target.number}) ${a.label}`, inverse: `label.${a.inverse.op} ${a.inverse.label} on ${a.target.type}#${a.target.number}` };
    case "reassign": return { type: "lease.reassign", object: a.lease, inverse: `maintainer re-link of ${a.lease} (${a.task} slot ${a.slot})` };
    case "pr": return { type: `pr.${a.proposal}`, object: a.objects.join(","), inverse: `close PR on ${a.branch}` };
  }
}
