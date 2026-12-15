import type { Envelope } from "./envelope.ts";
import type { KnowledgeAtlas } from "./knowledge-web.ts";

export const WHITEBOARD_SIZE = 12;
export const BLOCKER_LIMIT = 24;
export const BLOCKER_DAYS = 14;
export interface ResearchBlocker {
  task: string;
  kind: string;
  holders: number;
  releases: { "blocked-knowledge": number; "blocked-tool": number; "premise-doubtful": number };
}
export interface ResearchQuestion {
  task: string;
  source: string;
  targets: string[];
  priority: number;
  available_at: string;
}
export interface ResearchBoard {
  baseline: string;
  /** Hash of the ordered questions, their inputs, and the active baseline. Excludes envelope randomness. */
  revision: string;
  questions: (ResearchQuestion & { text: Envelope })[];
  blockers: ResearchBlocker[];
  eligible: number;
  blocked: number;
  flagged: number;
  omitted: number;
}
export const COUNCIL_ROLES = ["scope", "evidence", "coverage"] as const;
export const COUNCIL_REASONS = ["clarify-scope", "check-assumptions", "compare-revisions", "seek-controls", "check-prior-work"] as const;
export interface ResearchCouncil {
  revision: string;
  assessments: {
    role: (typeof COUNCIL_ROLES)[number];
    selection: { task: string; reason: (typeof COUNCIL_REASONS)[number] } | null;
  }[];
}

/** Stable interleaving prevents one busy target from filling the whole shortlist. */
export function rankQuestions(rows: readonly ResearchQuestion[]): ResearchQuestion[] {
  const counts = new Map<string, number>();
  return [...rows].sort((a, b) => b.priority - a.priority ||
    a.available_at.localeCompare(b.available_at) || a.task.localeCompare(b.task))
    .map((row) => {
      const target = row.targets[0] ?? "";
      const turn = counts.get(target) ?? 0;
      counts.set(target, turn + 1);
      return { row, turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .slice(0, WHITEBOARD_SIZE).map(({ row }) => row);
}

/** One sweep over the Atlas per publish. A related record is context, never an answer to the question. */
export function questionEvidence(board: ResearchBoard, atlas: KnowledgeAtlas) {
  const byTarget = new Map<string, Set<string>>();
  const evidence = new Map<string, { accepted: number; verified: number; disputed: number; mixed: number; examples: string[] }>();
  for (const q of board.questions) {
    evidence.set(q.task, { accepted: 0, verified: 0, disputed: 0, mixed: 0, examples: [] });
    for (const target of q.targets) {
      const tasks = byTarget.get(target) ?? new Set<string>();
      tasks.add(q.task);
      byTarget.set(target, tasks);
    }
  }
  for (const record of atlas.records.values()) {
    const s = record.evidence_summary;
    if (!s || s.group === "superseded") continue;
    // A question can name a finding itself, one of its targets, or both. Count each record once.
    const matches = new Set<string>(byTarget.get(record.id));
    for (const id of record.targets) for (const task of byTarget.get(id) ?? []) matches.add(task);
    for (const task of matches) {
      const e = evidence.get(task)!;
      if (s.group === "accepted") e.accepted++;
      if (s.group === "verified") e.verified++;
      if (s.group === "disputed") e.disputed++;
      if (s.reproduction === "mixed" || s.conflicting_verdicts) e.mixed++;
      if (s.group === "disputed" || s.reproduction === "mixed" || s.conflicting_verdicts) {
        e.examples.push(record.id);
        e.examples.sort();
        e.examples.length = Math.min(3, e.examples.length);
      }
    }
  }
  return evidence;
}

/** Reuse only matching, valid responses from the last day. A missing seat stays empty. */
export function recentCouncil(board: ResearchBoard, runs: readonly { at: string; council?: ResearchCouncil }[], now: Date) {
  const done = new Map<string, ResearchCouncil["assessments"][number]>();
  const ids = new Set(board.questions.map((q) => q.task));
  for (const run of runs.filter((r) => typeof r?.at === "string" && r.council).sort((a, b) => b.at.localeCompare(a.at))) {
    const age = +now - Date.parse(run.at);
    if (!(age >= 0 && age < 86_400_000) || run.council?.revision !== board.revision || !Array.isArray(run.council.assessments)) continue;
    for (const a of run.council.assessments) {
      if (!a?.selection || !COUNCIL_ROLES.includes(a.role) || done.has(a.role)) continue;
      if (ids.has(a.selection.task) && COUNCIL_REASONS.includes(a.selection.reason)) done.set(a.role, a);
    }
  }
  return [...done.values()];
}
