// Read-only index over the API's last import of main (ctx.repo) for the MCP server (ADR 0029).
// No second data path: records come from the same RepoContent the API imported at start/after each merge, and tasks
// from the same DB rows the public /tasks route serves. Built once per imported repo object and cached.
import { createHash } from "node:crypto";
import { publicDesignation, type DesignationRow } from "../autoreview.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  buildKnowledgeAtlas, deriveAll, deriveFollowUps, type DerivedLead, type FindingOutcome, type KnowledgeAtlas, type Link, type PinRef, type RepoContent,
} from "@shrincs/checker";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Ctx } from "../context.ts";
import { runSqlRead } from "../sqlite-reads.ts";
import { deriveCtx, memoizedReads } from "../tasks.ts";

/** Kinds the MCP tools filter on. `node` covers the curated graph (SPC, CON, COD, IMP, QST, EXP, PRF, TVS, ADP). */
export const ENTRY_KINDS = ["finding", "review", "decision", "lead", "follow-up", "graveyard", "coverage", "task", "node", "pin"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export interface Entry {
  id: string;
  kind: EntryKind;
  /** Record `type` (spec-section, concept, ...) or the kind for derived entries. */
  type: string;
  path: string | null;
  baseline: string | null;
  /** Derived state (finding outcome, lead state, follow-up state, task state at import, review verdict). */
  state: string | null;
  severity: string | null;
  created: string;
  updated: string;
  authors: number[];
  targets: string[];
  links: Link[];
  pins: PinRef[];
  /** Contributor-written text by field name; never returned raw (envelopes, views.ts). */
  text: Record<string, string>;
  /** Maintainer-gated text (baseline pins, maintainer-scoped tasks): returned as is. */
  trusted: boolean;
  /** Extra structured, non-prose fields safe to return as is (enums, IDs, numbers). */
  facts: Record<string, unknown>;
}

export interface SpecVersions {
  baseline: string;
  repo: string;
  chain: { commit: string; date: string; subject?: string; label: string; used_by: string[]; commits_to_next: number | null; commits_behind_r1?: number }[];
  fingerprint_change?: string;
}

export interface Corpus {
  entries: Map<string, Entry>;
  /** target/link-target ID -> IDs of entries pointing at it (links, targets, subject). */
  incoming: Map<string, Set<string>>;
  outcomes: Map<string, FindingOutcome>;
  followUps: DerivedLead[];
  atlas: KnowledgeAtlas;
  baselineCurrent: string;
  baselines: string[];
  specVersions: Record<string, SpecVersions>;
  lastUpdated: string;
  builtAt: string;
}

interface StaticCorpus {
  entries: Map<string, Entry>;
  incoming: Map<string, Set<string>>;
  followUps: DerivedLead[];
  baselines: string[];
  specVersions: Record<string, SpecVersions>;
  lastUpdated: string;
}

const staticCache = new WeakMap<RepoContent, StaticCorpus>();
const cache = new WeakMap<RepoContent, { c: Corpus; dver: string }>();
function designationVersion(ctx: Ctx): string {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{
        object: string;
        verdict: string;
        severity: string | null;
        effect: string;
        confirmed_at: string | null;
        prover_verified_at: string | null;
        at: string;
      }>`
        SELECT object, verdict, severity, effect, confirmed_at, prover_verified_at, at
        FROM designations
        ORDER BY object
      `;
    }),
  );
  let maxAt = "";
  let maxConfirmed = "";
  let maxProver = "";
  const hash = createHash("sha256");
  for (const r of rows) {
    if (r.at > maxAt) maxAt = r.at;
    if (r.confirmed_at && r.confirmed_at > maxConfirmed) maxConfirmed = r.confirmed_at;
    if (r.prover_verified_at && r.prover_verified_at > maxProver) maxProver = r.prover_verified_at;
    hash.update(
      `${r.object}\0${r.verdict}\0${r.severity ?? ""}\0${r.effect}\0${r.confirmed_at ?? ""}\0${r.prover_verified_at ?? ""}\0${r.at}\n`,
    );
  }
  return `${rows.length}:${maxAt}:${maxConfirmed}:${maxProver}:${hash.digest("hex")}`;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : []);
const objs = <T>(v: unknown): T[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as T[]) : []);
const date = (v: unknown): string => (typeof v === "string" ? v : v instanceof Date ? v.toISOString().slice(0, 10) : "");

function mk(p: Partial<Entry> & Pick<Entry, "id" | "kind">): Entry {
  const text = p.text ?? {};
  return {
    type: p.kind, path: null, baseline: null, state: null, severity: null, created: "", updated: "", authors: [], targets: [], links: [], pins: [],
    trusted: false, facts: {}, ...p, text,
  };
}

const textSources = new WeakMap<object, object>();

/** The shared, frozen record an entry's text was made from. The same record always gives the same text. */
export function textSource(text: Entry["text"]): object | undefined {
  return textSources.get(text);
}

interface BodySource {
  readonly body: string;
}

/**
 * `text` with a `body` field that reads the record's body on access. On the API host bodies are kept on disk
 * (LeanRecordCache); copying them here would bring all of them back into the heap.
 */
function withBody(text: Record<string, string>, rec: BodySource): Record<string, string> {
  if (Object.isFrozen(rec)) textSources.set(text, rec);
  return Object.defineProperty(text, "body", { enumerable: true, get: () => rec.body });
}

function common(d: Record<string, unknown>) {
  return {
    baseline: typeof d.baseline === "string" ? d.baseline : null,
    created: date(d.created),
    updated: date(d.updated) || date(d.created),
    authors: nums(d.authors),
    targets: strs(d.targets),
    links: objs<Link>(d.links),
    pins: objs<PinRef>(d.pins),
  };
}

export function corpus(ctx: Ctx): Corpus {
  const repo = ctx.repo;
  if (!repo) return emptyCorpus(ctx);
  // ADR 0035: designations change outcomes without a new import, so they are part of the cache key.
  const dver = designationVersion(ctx);
  const hit = cache.get(repo);
  if (hit && hit.dver === dver) return hit.c;
  const c = build(ctx, repo);
  cache.set(repo, { c, dver });
  return c;
}

function emptyCorpus(ctx: Ctx): Corpus {
  const emptyRepo: RepoContent = {
    root: ctx.repoRoot, baselineCurrent: "R0", pins: [], tasks: [], findings: [], reviews: [], decisions: [], leads: [], graveyard: [], nodes: [], coverage: [], people: [],
    governance: ctx.governance,
  };
  return {
    entries: new Map(), incoming: new Map(), outcomes: new Map(), followUps: [],
    atlas: buildKnowledgeAtlas(emptyRepo, { policy: ctx.policy }),
    baselineCurrent: "R0", baselines: [], specVersions: {}, lastUpdated: "", builtAt: ctx.now().toISOString(),
  };
}

function buildStatic(ctx: Ctx, repo: RepoContent): StaticCorpus {
  const hit = staticCache.get(repo);
  if (hit) return hit;
  const entries = new Map<string, Entry>();
  const put = (e: Entry) => {
    if (!entries.has(e.id)) entries.set(e.id, e);
  };
  for (const b of repo.findings) {
    const d = b.finding.data as unknown as Record<string, unknown>;
    put(mk({
      id: String(d.id), kind: "finding", type: "finding", path: b.finding.path, ...common(d),
      state: "intake", severity: str(d.claimed_severity),
      text: withBody({ title: str(d.title), summary: str(d.summary), claim: str(d.claim) }, b.finding),
      facts: {
        finding_type: d.finding_type, claimed_severity: d.claimed_severity, verified_severity: null, task: d.task,
        lease: typeof d.lease === "string" && d.lease ? d.lease : null,
        review_round: 1, reviews: b.reviews.map((r) => r.data.id), decisions: b.decisions.map((x) => x.data.id),
        evidence: b.evidence, withdrawn: !!b.withdrawal, duplicate_of: null, designation: null,
      },
    }));
    for (const r of b.reviews) putReview(r.data as unknown as Record<string, unknown>, r.path, r);
    for (const x of b.decisions) putDecision(x.data as unknown as Record<string, unknown>, x.path, x);
  }
  function putReview(d: Record<string, unknown>, path: string, rec: BodySource) {
    const sev = (d.severity_assessment as { level?: string } | undefined)?.level ?? null;
    put(mk({
      id: String(d.id), kind: "review", type: "review", path, ...common(d), targets: [str(d.subject), ...strs(d.targets)].filter(Boolean),
      state: str(d.verdict) || null, severity: sev,
      text: withBody({ title: str(d.title), summary: str(d.summary), narrower_claim: str(d.narrower_claim) }, rec),
      facts: { subject: d.subject, verdict: d.verdict, reproduction: d.reproduction, review_round: d.review_round, duplicate_of: d.duplicate_of ?? null },
    }));
  }
  function putDecision(d: Record<string, unknown>, path: string, rec: BodySource) {
    put(mk({
      id: String(d.id), kind: "decision", type: "decision", path, ...common(d), targets: [str(d.subject)].filter(Boolean), state: str(d.outcome) || null,
      severity: str(d.verified_severity) || null,
      text: withBody({ title: str(d.title), summary: str(d.summary), reason: str(d.reason) }, rec),
      facts: { subject: d.subject, decision_kind: d.kind, outcome: d.outcome },
    }));
  }
  for (const r of repo.reviews) putReview(r.data as unknown as Record<string, unknown>, r.path, r);
  for (const x of repo.decisions) putDecision(x.data as unknown as Record<string, unknown>, x.path, x);

  for (const l of repo.leads) {
    const d = l.data as unknown as Record<string, unknown>;
    put(mk({
      id: String(d.id), kind: "lead", type: "lead", path: l.path, ...common(d), state: str(d.state) || null,
      text: withBody({ title: str(d.title), summary: str(d.summary), hypothesis: str(d.hypothesis) }, l),
      facts: { suggested_kind: d.suggested_kind, resulting_tasks: strs(d.resulting_tasks), resulting_findings: strs(d.resulting_findings), from_follow_ups: strs(d.from_follow_ups) },
    }));
  }
  const followUps = deriveFollowUps(repo);
  for (const f of followUps) {
    put(mk({
      id: f.id, kind: "follow-up", type: "follow-up", path: f.source_path, created: f.created, updated: f.created, authors: f.credited, targets: f.targets,
      state: f.state, severity: f.severity_guess, links: [{ type: "derived-from", target: f.source }],
      text: { title: f.title, question: f.question, why: f.why },
      facts: { source: f.source, suggested_kind: f.suggested_kind, promoted_to: f.promoted_to, points: 0, task: null, asker_credit_centipoints: Number((ctx.policy.points as Record<string, unknown>).follow_up_credit ?? 0) },
    }));
  }
  for (const g of repo.graveyard) {
    const d = g.data as unknown as Record<string, unknown>;
    put(mk({
      id: String(d.id), kind: "graveyard", type: "graveyard", path: g.path, ...common(d), targets: [str(d.subject), ...strs(d.targets)].filter(Boolean),
      state: str(d.kind) || null,
      text: withBody({ title: str(d.title), summary: str(d.summary), what_was_tried: str(d.what_was_tried), where_it_broke: str(d.where_it_broke), reusable_parts: str(d.reusable_parts) }, g),
      facts: { graveyard_kind: d.kind, reason_code: d.reason_code, subject: d.subject, lease: typeof d.lease === "string" && d.lease ? d.lease : null },
    }));
  }
  for (const cv of repo.coverage) {
    const d = cv.data;
    const fnd = strs(d.findings);
    put(mk({
      id: String(d.id), kind: "coverage", type: "coverage", path: cv.path, ...common(d), state: fnd.length ? "produced-findings" : "null-result",
      text: withBody({ title: str(d.title), summary: str(d.summary) }, cv),
      facts: { task: d.task, lease: d.lease, findings: fnd },
    }));
  }
  for (const t of repo.tasks) {
    const d = t.data as unknown as Record<string, unknown>;
    put(mk({
      id: String(d.id), kind: "task", type: "task", path: t.path, ...common(d), state: d.retired ? "retired" : d.paused ? "paused" : "open",
      trusted: d.scope_author_maintainer === true,
      text: { title: str(d.title), summary: str(d.summary), scope: str(d.scope), deliverable: str(d.deliverable) },
      facts: { task_kind: d.kind, min_tier: d.min_tier, skill_track: d.skill_track, slots: d.slots, priority: d.priority, source: d.source, points_basis: d.points_basis, parent: d.parent ?? null },
    }));
  }
  for (const n of repo.nodes) {
    const d = n.data as unknown as Record<string, unknown>;
    put(mk({
      id: String(d.id), kind: "node", type: str(d.type) || "node", path: n.path, ...common(d), state: null,
      text: withBody({ title: str(d.title), summary: str(d.summary) }, n),
      facts: { designation: null },
    }));
  }
  for (const p of repo.pins) {
    const d = p.data;
    put(mk({
      id: d.id, kind: "pin", type: "baseline-pin", path: p.path, baseline: d.baseline, created: date(d.date_pinned), updated: date(d.date_pinned), trusted: true,
      state: d.lane ?? "spec",
      text: { title: d.title, summary: d.summary, role: d.role },
      facts: {
        key: d.key, lane: d.lane ?? "spec", repo: d.repo, branch: d.branch ?? null, commit: d.commit, object_format: d.object_format, first_party: d.first_party === true,
        upstream_pr: d.upstream_pr ?? null, upstream_state: d.upstream_state ?? null, license: d.license, family: d.family, tier: d.tier ?? null,
        paths: Object.keys(d.paths ?? {}), unverified: d.unverified ?? [],
      },
    }));
  }

  const incoming = new Map<string, Set<string>>();
  const addIn = (to: string, from: string) => {
    if (!to || to === from) return;
    let s = incoming.get(to);
    if (!s) incoming.set(to, (s = new Set()));
    s.add(from);
  };
  let lastUpdated = "";
  for (const e of entries.values()) {
    for (const t of e.targets) addIn(t, e.id);
    for (const l of e.links) addIn(l.target, e.id);
    for (const p of e.pins) addIn(p.pin, e.id);
    if (e.updated > lastUpdated) lastUpdated = e.updated;
  }

  const baselineDir = join(repo.root, "baseline");
  const baselines = existsSync(baselineDir) ? readdirSync(baselineDir).filter((x) => /^R\d+$/.test(x)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))) : [];
  const specVersions: Record<string, SpecVersions> = {};
  for (const b of baselines) {
    const f = join(baselineDir, b, "spec-versions.json");
    if (existsSync(f)) {
      try {
        specVersions[b] = JSON.parse(readFileSync(f, "utf8")) as SpecVersions;
      } catch {
        // malformed file: validate reports it; the MCP server just omits the map
      }
    }
  }
  const built: StaticCorpus = { entries, incoming, followUps, baselines, specVersions, lastUpdated };
  staticCache.set(repo, built);
  return built;
}

function build(ctx: Ctx, repo: RepoContent): Corpus {
  const base = buildStatic(ctx, repo);
  const entries = new Map(base.entries);
  // Copy-on-write per key so rebuilding on designation changes does not clone every incoming Set in base.
  const incoming = new Map<string, Set<string>>(base.incoming);
  const clonedIncoming = new Set<string>();

  const assessment = memoizedReads(deriveCtx(ctx, repo));
  const derived = deriveAll(repo, assessment);
  const outcomes = new Map(derived.findings.map((o) => [o.id, o]));

  // Bulk-fetch synthetic follow-up tasks, repo task states, and designations in three SQLite queries instead of N+1 per-record queries.
  const fuTaskBySubject = new Map<string, { id: string; state: string }>();
  try {
    const rows = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: string; base_state: string; subject: string | null; synthetic: number }>`
          SELECT id, base_state, subject, synthetic FROM tasks WHERE synthetic = 0 OR (synthetic = 1 AND kind = 'lead-research' AND subject IS NOT NULL)
        `;
      }),
    );
    for (const row of rows) {
      if (row.synthetic === 1 && row.subject) {
        fuTaskBySubject.set(row.subject, { id: row.id, state: row.base_state });
      } else if (row.synthetic === 0) {
        const prevTask = entries.get(row.id);
        if (prevTask && prevTask.kind === "task" && prevTask.state !== row.base_state) {
          entries.set(row.id, { ...prevTask, state: row.base_state });
        }
      }
    }
  } catch {
    // empty/uninitialized db fallback
  }

  const designationByObject = new Map<string, DesignationRow>();
  try {
    const rows = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<DesignationRow>`SELECT * FROM designations`;
      }),
    );
    for (const row of rows) {
      designationByObject.set(row.object, row);
    }
  } catch {
    // empty/uninitialized db fallback
  }

  for (const b of repo.findings) {
    const id = String(b.finding.data.id);
    const prev = entries.get(id);
    if (!prev) continue;
    const o = outcomes.get(id);
    entries.set(id, {
      ...prev,
      state: o?.state ?? "intake",
      severity: o?.verified_severity ?? str(b.finding.data.claimed_severity),
      facts: {
        ...prev.facts,
        verified_severity: o?.verified_severity ?? null,
        review_round: o?.review_round ?? 1,
        duplicate_of: o?.duplicate_of ?? null,
        designation: publicDesignation(designationByObject.get(id), b.finding.data.claimed_severity),
      },
    });
  }
  for (const f of base.followUps) {
    const prev = entries.get(f.id);
    if (!prev) continue;
    const task = fuTaskBySubject.get(f.id) ?? null;
    if (prev.facts.task !== task) entries.set(f.id, { ...prev, facts: { ...prev.facts, task } });
  }
  for (const n of repo.nodes) {
    const id = String(n.data.id);
    const prev = entries.get(id);
    if (!prev) continue;
    entries.set(id, {
      ...prev,
      state: derived.nodes[id] ?? null,
      facts: { ...prev.facts, designation: publicDesignation(designationByObject.get(id)) },
    });
  }
  for (const g of derived.graveyard.filter((x) => x.derived)) {
    if (entries.has(g.id)) continue;
    const e = mk({
      id: g.id, kind: "graveyard", type: "graveyard", created: g.at.slice(0, 10), updated: g.at.slice(0, 10), authors: g.authors, targets: [g.subject],
      state: g.kind, text: { summary: g.summary }, facts: { graveyard_kind: g.kind, reason_code: g.reason_code, subject: g.subject, derived: true },
    });
    entries.set(e.id, e);
    for (const t of e.targets) {
      let s = incoming.get(t);
      if (!s) {
        s = new Set();
        incoming.set(t, s);
        clonedIncoming.add(t);
      } else if (!clonedIncoming.has(t)) {
        s = new Set(s);
        incoming.set(t, s);
        clonedIncoming.add(t);
      }
      s.add(e.id);
    }
  }

  const atlas = buildKnowledgeAtlas(repo, {
    policy: ctx.policy,
    ctx: assessment,
    outcomes: derived.findings,
    nodeStatuses: derived.nodes,
    followUps: base.followUps,
  });
  return {
    entries, incoming, outcomes, followUps: base.followUps, atlas,
    baselineCurrent: repo.baselineCurrent, baselines: base.baselines, specVersions: base.specVersions,
    lastUpdated: base.lastUpdated, builtAt: ctx.now().toISOString(),
  };
}

function isWordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

/** True when `tok` (lowercase ASCII/alnum token) occurs as a standalone word in `lower`. */
function hasWord(lower: string, tok: string): boolean {
  let pos = lower.indexOf(tok);
  while (pos >= 0) {
    const leftOk = pos === 0 || !isWordChar(lower.charCodeAt(pos - 1));
    const end = pos + tok.length;
    const rightOk = end === lower.length || !isWordChar(lower.charCodeAt(end));
    if (leftOk && rightOk) return true;
    pos = lower.indexOf(tok, pos + 1);
  }
  return false;
}

/**
 * Query tokens scored per entry. Each token is a full scan of every entry's text on the shared event loop, and the
 * MCP tools are unauthenticated: 250 distinct 3-letter words in a `context_pack` question took 6.5 s per call.
 */
export const MAX_QUERY_TOKENS = 16;

/** Score an entry against a query token set (title hits weigh 3, other text 1; exact ID match wins). */
export function score(e: Entry, q: Set<string>, raw: string): number {
  if (raw && e.id.toLowerCase() === raw.toLowerCase()) return 1000;
  if (q.size === 0) return 0;
  const lowerTitle = (e.text.title ?? "").toLowerCase();
  // The body is read last, and only for a token that the ID and the short fields do not contain.
  let lowerShort: string | undefined;
  let lowerBody: string | undefined;
  const inShort = (t: string) => hasWord((lowerShort ??= `${e.id} ${Object.keys(e.text).filter((k) => k !== "body").map((k) => e.text[k]).join("\n")}`.toLowerCase()), t);
  const inBody = (t: string) => hasWord((lowerBody ??= (e.text.body ?? "").toLowerCase()), t);
  let s = 0;
  let n = 0;
  for (const t of q) {
    if (++n > MAX_QUERY_TOKENS) break;
    if (lowerTitle && hasWord(lowerTitle, t)) s += 3;
    else if (inShort(t) || inBody(t)) s += 1;
  }
  return s;
}

/** `score` as a lookup over the whole corpus: from the word index on a read worker, entry by entry elsewhere. */
export function scorer(ctx: Ctx, c: Corpus, q: Set<string>, raw: string): (e: Entry) => number {
  const scores = ctx.searchIndex?.scores(c.entries, q, raw);
  return scores ? (e) => scores.get(e.id) ?? 0 : (e) => score(e, q, raw);
}
