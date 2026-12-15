import { getDb, parseJson, Row } from "../db/index.js";
import { parseTags } from "../notify/dispatcher.js";
import type { SiteRow } from "../types.js";

export function toSite(r: Row): SiteRow {
  return {
    ...(r as any),
    config: parseJson(r.config, {}),
    enabled: !!r.enabled,
    baseline_done: !!r.baseline_done,
    auto_watch_new: r.auto_watch_new == null ? true : !!r.auto_watch_new,
    tags: parseTags(r.tags),
  };
}

export function getSite(id: number): SiteRow | null {
  const r = getDb().prepare("SELECT * FROM sites WHERE id = ?").get(id) as Row | undefined;
  return r ? toSite(r) : null;
}

/** Next check time with ±10% jitter so many sites don't fire at the same instant. */
export function nextCheckAt(intervalMinutes: number, from = Date.now()): string {
  const ms = intervalMinutes * 60_000;
  const jitter = (Math.random() * 0.2 - 0.1) * ms;
  return new Date(from + ms + jitter).toISOString();
}
