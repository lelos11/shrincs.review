// The site's information architecture, in one place (owner amendment 6, 2026-12-11; updated 2026-12-15): the site
// has eight entries and each entry is ONE page. Every other page is a drill-down of one of the eight: it shows a
// single back link above its h1 and the header marks its entry. The header, the back link and the footer all read
// this file; nothing else on the site decides which section a page belongs to.
// The header shows seven of the entries as plain links (HEADER_LINKS) and Join as the one amber button at its right
// (JOIN); the footer lists all eight in order.

export type NavId = "findings" | "atlas" | "graph" | "board" | "leaderboard" | "shrincs" | "join" | "about";

export interface NavEntry {
  id: NavId;
  label: string;
  /** The entry's one page. */
  href: string;
}

/** The eight entries, in header order. */
export const NAV: readonly NavEntry[] = [
  { id: "findings", label: "Findings", href: "/findings/" },
  { id: "atlas", label: "Atlas", href: "/atlas/" },
  { id: "graph", label: "Graph", href: "/atlas/graph/" },
  { id: "board", label: "Board", href: "/board/" },
  { id: "leaderboard", label: "Leaderboard", href: "/leaderboards/" },
  { id: "shrincs", label: "What is SHRINCS?", href: "/shrincs/" },
  { id: "join", label: "Join", href: "/join/" },
  { id: "about", label: "About", href: "/about/" },
];

/** First path segment -> entry. A segment that is missing here belongs to no entry (the home page, the 404 page). */
const SECTION_OF: Readonly<Record<string, NavId>> = {
  findings: "findings",
  atlas: "atlas",
  questions: "findings",
  whiteboard: "atlas",
  leads: "findings",
  graveyard: "findings",
  board: "board",
  activity: "board",
  leaderboards: "leaderboard",
  prizes: "leaderboard",
  people: "leaderboard",
  shrincs: "shrincs",
  baseline: "shrincs",
  learn: "shrincs",
  join: "join",
  about: "about",
  status: "about",
  guardrails: "about",
  notices: "about",
  audit: "about",
  orchestrator: "about",
  data: "about",
};

/** Node pages (/node/<ID>/) go by id prefix. Prefixes not listed here are review output and belong to Findings. */
const NODE_PREFIX: Readonly<Record<string, NavId>> = {
  TASK: "board",
  REV: "board",
  SPC: "shrincs",
  CON: "shrincs",
  PIN: "shrincs",
  IMP: "shrincs",
  COD: "shrincs",
};
const NODE_DEFAULT: NavId = "findings";

const byId = new Map(NAV.map((e) => [e.id, e]));

/** The header's amber button. */
export const JOIN: NavEntry = byId.get("join")!;

/** The header's plain links: the eight entries without Join, in the same order. */
export const HEADER_LINKS: readonly NavEntry[] = NAV.filter((e) => e.id !== "join");

/** "/findings/state/intake?x#y" -> ["findings", "state", "intake"]. */
function segments(path: string): string[] {
  const clean = path.split(/[?#]/)[0] ?? "";
  return clean.split("/").filter((s) => s !== "" && s !== "index.html");
}

/** The entry a path belongs to, or null for the home page and for paths outside every section. */
export function entryFor(path: string): NavEntry | null {
  const [first, second] = segments(path);
  if (first === undefined) return null;
  if (first === "atlas" && second === "graph") return byId.get("graph") ?? null;
  if (first === "node") {
    if (second === undefined) return null;
    const prefix = decodeURIComponent(second).split("-")[0] ?? "";
    return byId.get(NODE_PREFIX[prefix] ?? NODE_DEFAULT) ?? null;
  }
  const id = SECTION_OF[first];
  return id ? (byId.get(id) ?? null) : null;
}

/** True when the path is one of the eight entry pages itself. */
export function isEntryPage(path: string): boolean {
  const entry = entryFor(path);
  return entry !== null && segments(path).join("/") === segments(entry.href).join("/");
}

/** The back link of a drill-down page: its entry. Null on the home page, on the eight pages and outside every section. */
export function backLinkFor(path: string): NavEntry | null {
  const entry = entryFor(path);
  return entry !== null && !isEntryPage(path) ? entry : null;
}

/**
 * What the header marks on a given path: aria-current="page" on the entry's own page, aria-current="true" on a
 * drill-down of it, nothing elsewhere. At most one entry is marked, so a page never carries two "page" marks.
 */
export function currentFor(path: string, entry: NavEntry): "page" | "true" | undefined {
  if (entryFor(path)?.id !== entry.id) return undefined;
  return isEntryPage(path) ? "page" : "true";
}
