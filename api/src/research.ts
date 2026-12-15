// Both the publisher and the scheduled worker use this projection. No holds, mutations, model calls or user lookups.
import {
  BLOCKER_DAYS, BLOCKER_LIMIT, envelope, newBoundary, rankQuestions, recentCouncil,
  type ResearchBlocker, type ResearchBoard, type ResearchQuestion,
} from "@shrincs/checker";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { mode, pauses } from "./controls.ts";
import { readTaskCatalog, taskDuplicateTexts } from "./tasks.ts";
import { DAY, iso, sha256 } from "./util.ts";

export const readResearchBoard = Effect.fn("Research.board")(function* (ctx: Ctx) {
  const sql = yield* SqlClient.SqlClient;
  const now = ctx.now();
  const baseline = ctx.repo?.baselineCurrent ?? "";
  const since = iso(new Date(+now - BLOCKER_DAYS * DAY));
  // Distinct across reasons too. No holder identities, notes or guardrail releases reach the worker.
  const rows = yield* sql<{ task: string; holders: number; tools: number; knowledge: number; premise: number }>`
    SELECT l.task, COUNT(DISTINCT l.holder) AS holders,
      COUNT(DISTINCT CASE WHEN l.release_reason = 'blocked-tool' THEN l.holder END) AS tools,
      COUNT(DISTINCT CASE WHEN l.release_reason = 'blocked-knowledge' THEN l.holder END) AS knowledge,
      COUNT(DISTINCT CASE WHEN l.release_reason = 'premise-doubtful' THEN l.holder END) AS premise
    FROM leases l JOIN tasks t ON l.task = t.id
    WHERE l.state = 'released' AND t.base_state = 'open' AND l.ended_at BETWEEN ${since} AND ${iso(now)}
      AND l.release_reason IN ('blocked-tool', 'blocked-knowledge', 'premise-doubtful')
      AND NOT EXISTS (SELECT 1 FROM audit a WHERE a.object = t.id AND a.op = 'task.rebaseline' AND a.at >= l.issued_at)
    GROUP BY l.task HAVING COUNT(DISTINCT l.holder) >= 2`;
  const counts = new Map(rows.map((r) => [r.task, r]));
  const paused = new Set(pauses(ctx).map((p) => p.scope));
  const tasks = yield* readTaskCatalog(ctx, undefined, "strict", false, [...counts.keys()]);
  const candidates: ResearchQuestion[] = [];
  const lookup = new Map(tasks.map((t) => [t.id, t]));
  const blockers: ResearchBlocker[] = [];
  let flagged = 0;
  let omitted = 0;
  const enabled = !!baseline && mode(ctx) === "normal";
  for (const t of tasks) {
    if (!enabled || t.state !== "open" || t.active || t.fulfilled || t.withheld || t.baseline !== baseline ||
        paused.has("kind:" + t.kind) || paused.has("task:" + t.id) || !(Date.parse(t.available_at) <= +now)) {
      if (t.kind === "lead-research") omitted++;
      continue;
    }
    const r = counts.get(t.id);
    if (r) {
      blockers.push({ task: t.id, kind: t.kind, holders: r.holders, releases: {
        "blocked-knowledge": r.knowledge, "blocked-tool": r.tools, "premise-doubtful": r.premise,
      } });
    }
    if (t.kind !== "lead-research") continue;
    if (t.synthetic && /#(?:sourcing|misalignment)$/.test(t.subject ?? "")) { omitted++; continue; }
    if (t.flagged) flagged++;
    if (r || t.flagged) { omitted++; continue; }
    candidates.push({
      task: t.id, source: t.subject?.split("#")[0] || t.id, targets: t.targets.slice(0, 12),
      priority: Number(t.priority), available_at: t.available_at,
    });
  }
  const boundary = newBoundary();
  const selected = rankQuestions(candidates).map((q) => {
    const t = lookup.get(q.task)!;
    const text = taskDuplicateTexts(ctx, { ...t, synthetic: Number(t.synthetic) }).join("\n").slice(0, 800);
    return { ...q, text };
  });
  return {
    baseline, revision: sha256(JSON.stringify([baseline, selected])),
    questions: selected.map((q) => ({ ...q, text: envelope(q.text, q.task, null, boundary) })),
    eligible: candidates.length, flagged, omitted, blocked: blockers.length,
    blockers: blockers.sort((a, b) => b.holders - a.holders || a.task.localeCompare(b.task)).slice(0, BLOCKER_LIMIT),
  } satisfies ResearchBoard;
});

/** Only role names go back to the scheduler. A new assessment never receives an earlier answer. */
export const readResearchBrief = Effect.fn("Research.brief")(function* (ctx: Ctx) {
  const sql = yield* SqlClient.SqlClient;
  const board = yield* readResearchBoard(ctx);
  const since = iso(new Date(+ctx.now() - DAY));
  const runs = yield* sql<{ data: string }>`SELECT data FROM orchestrator_runs WHERE at >= ${since} ORDER BY at DESC LIMIT 64`;
  const completed = recentCouncil(board, runs.map((r) => JSON.parse(r.data)), ctx.now()).map((a) => a.role);
  return { ...board, completed };
});
