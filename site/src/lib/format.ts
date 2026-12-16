// Small text helpers shared by every page: counts with the right plural, and UTC timestamps without milliseconds.

/** A count as a reader sees it, with thousands separators: num(23649) is "23,649". Not for IDs, years or machine output. */
export const num = (n: number): string => n.toLocaleString("en-US");

/**
 * A count with its noun: plural(1, "active lease") is "1 active lease", plural(2400, "active lease") is
 * "2,400 active leases". Give the plural form when adding "s" is wrong: plural(2, "entry", "entries").
 */
export function plural(n: number, one: string, many?: string): string {
  return `${num(n)} ${noun(n, one, many)}`;
}

/** The noun alone, for a count that is printed apart from it: noun(2, "Active lease") is "Active leases". */
export function noun(n: number, one: string, many?: string): string {
  return n === 1 ? one : (many ?? `${one}s`);
}

/**
 * A copy line cut where it may wrap: after the "://" of an address and after each later slash, never inside a word.
 * Pages join the parts with <wbr>, so copying the line still gives the exact text.
 */
export function lineParts(line: string): string[] {
  return line.split(/(?<=:\/\/)|(?<=[^:/]\/)/);
}

export interface UtcTime {
  /** Machine-readable value for <time datetime>: the instant in UTC, to the second, or the date for a date-only input. */
  iso: string;
  /** What a reader sees: "2026-12-11 04:10 UTC", or "2026-12-11" for a date-only input. */
  text: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A timestamp for display. Seconds and milliseconds are never shown. An input that is not a date comes back
 * unchanged in both fields, so a bad record shows what it holds instead of "Invalid Date".
 */
export function utc(iso: string | number | Date): UtcTime {
  if (typeof iso === "string" && DATE_ONLY.test(iso.trim())) return { iso: iso.trim(), text: iso.trim() };
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return { iso: String(iso), text: String(iso) };
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return { iso: `${date}T${hm}:${pad(d.getUTCSeconds())}Z`, text: `${date} ${hm} UTC` };
}
