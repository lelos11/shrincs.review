// Site-side Knowledge Web index:
// Builds the 4-zone Knowledge Atlas (Spec & Formal Proofs, Core Consensus, Core Node Impl, Auxiliary Apps) once per
// Astro build. The Atlas pages' data is lib/atlas-pages.ts; the Graph page's data is lib/graph-data.ts.
import {
  STRATA,
  buildKnowledgeAtlas,
  planDigestShards,
  type DigestShardPlan,
  type KnowledgeAtlas,
  type NodeStatus,
  type Stratum,
  type TopicCluster,
} from "@shrincs/checker";
import { blobUrl } from "./config.ts";
import {
  askedQuestions,
  deriveCtx,
  findings,
  followUps,
  nodeIndex,
  nodeStatus,
  outcomes,
  policy,
  repo,
  sha256,
  tasks,
} from "./data.ts";

const nodeStatuses: Record<string, NodeStatus> = {};
for (const id of nodeIndex.keys()) {
  const st = nodeStatus(id);
  if (st) nodeStatuses[id] = st;
}

const liveTaskStates = new Map<string, string>(tasks.map((t) => [t.id, t.state]));

export const knowledgeAtlas: KnowledgeAtlas = buildKnowledgeAtlas(repo, {
  policy,
  ctx: deriveCtx,
  outcomes: [...outcomes.values()],
  nodeStatuses,
  followUps,
  liveTaskStates,
  computeAllShas: true,
});

export const digestShards: DigestShardPlan[] = planDigestShards(knowledgeAtlas);

export { STRATA, type Stratum, type TopicCluster };

const findingIdSet = new Set(findings.map((f) => f.id));
const followUpIdSet = new Set(followUps.map((f) => f.id));
const askedIdSet = new Set(askedQuestions.map((x) => x.q.id));
const covPathById = new Map<string, string>(
  repo.coverage.map((c) => [String((c.data as Record<string, unknown>).id ?? ""), c.path]),
);

/** Canonical issue/record URL on shrincs.review (guaranteed non-404 fallback for every record type). */
export function recordHref(id: string): string {
  if (id.startsWith("FND-")) return findingIdSet.has(id) ? `/findings/${id}/` : `/findings/`;
  if (id.startsWith("LEAD-")) return nodeIndex.has(id) || followUpIdSet.has(id) ? `/leads/${id}/` : `/leads/`;
  if (id.startsWith("QST-")) return nodeIndex.has(id) ? `/questions/${id}/` : `/questions/`;
  if (id.startsWith("ASK-")) return askedIdSet.has(id) ? `/questions/#${id}` : `/questions/`;
  if (nodeIndex.has(id)) return `/node/${id}/`;
  if (id.startsWith("COV-") && covPathById.has(id)) return blobUrl(covPathById.get(id)!);
  if (id.startsWith("GRV-")) return `/graveyard/#${id}`;
  if (id.startsWith("TASK-")) return `/board/?task=${encodeURIComponent(id)}`;
  return `/findings/`;
}

export function topicFingerprint(t: TopicCluster): string {
  return sha256(
    JSON.stringify({
      id: t.id,
      stratum: t.stratum,
      sublayer: t.sublayer,
      authored: t.authored,
      freshness: t.freshness,
      counts: t.counts,
      findings: t.finding_ids,
      holds: t.hold_ids,
      upgraded: t.upgraded_graveyard_ids,
    }),
  );
}
