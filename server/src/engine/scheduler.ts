import fs from "node:fs";
import path from "node:path";
import { getDb, nowIso, Row } from "../db/index.js";
import { getSettings } from "../settings.js";
import { paths } from "../config.js";
import { isRunning, runCheck } from "./checker.js";
import { flushDigests } from "../notify/dispatcher.js";
import { log } from "../log.js";

let timer: NodeJS.Timeout | null = null;
let lastCleanup = 0;
const active = new Set<Promise<unknown>>();
/** Hosts with a scheduled check in progress — never hit the same store twice at once. */
const busyHosts = new Set<string>();

export const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url;
  }
};

/** Pick due sites, oldest first, at most one per host, up to the free slots. Exported for tests. */
export function pickDue(due: { id: number; url: string }[], free: number, busy: Set<string>, running: (id: number) => boolean) {
  const picked: { id: number; host: string }[] = [];
  const hosts = new Set(busy);
  for (const s of due) {
    if (picked.length >= free) break;
    if (running(s.id)) continue;
    const host = hostOf(s.url);
    if (hosts.has(host)) continue;
    hosts.add(host);
    picked.push({ id: s.id, host });
  }
  return picked;
}

export async function tick() {
  const s = getSettings();
  const free = s.maxConcurrentChecks - active.size;
  if (free > 0) {
    // All due sites, not just the first few: many due sites on one busy store must not hide the other stores.
    const due = getDb()
      .prepare(
        `SELECT id, url FROM sites WHERE enabled = 1 AND (next_check_at IS NULL OR next_check_at <= ?)
         ORDER BY COALESCE(next_check_at, '')`,
      )
      .all(nowIso()) as { id: number; url: string }[];
    for (const { id, host } of pickDue(due, free, busyHosts, isRunning)) {
      busyHosts.add(host);
      const p = runCheck(id)
        .catch((e) => log.error(e))
        .finally(() => {
          busyHosts.delete(host);
          active.delete(p);
        });
      active.add(p);
    }
  }
  try {
    await flushDigests();
  } catch (e) {
    log.error("Sending digests failed", e);
  }
  if (Date.now() - lastCleanup > 6 * 3600_000) {
    lastCleanup = Date.now();
    try {
      cleanup();
    } catch (e) {
      log.error("Cleanup failed", e);
    }
    try {
      backupDb();
    } catch (e) {
      log.error("Backup failed", e);
    }
  }
}

/** Save a consistent copy of the database once a day and keep the newest `keep`. File databases only. */
export function backupDb(dir = path.join(path.dirname(paths.db), "backups"), keep = 7, day = new Date().toISOString().slice(0, 10)) {
  const db = getDb();
  if (!(db.prepare("PRAGMA database_list").all() as Row[]).some((r) => r.name === "main" && r.file)) return;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `webwatch-${day}.db`);
  if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const all = fs.readdirSync(dir).filter((n) => /^webwatch-\d{4}-\d{2}-\d{2}\.db$/.test(n)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(dir, old), { force: true });
}

/** Ask for checks soon, spread out so a batch doesn't hit everything at the same moment. */
export function scheduleSoon(ids: number[], spacingSeconds = 15) {
  const stmt = getDb().prepare("UPDATE sites SET next_check_at = ? WHERE id = ?");
  ids.forEach((id, i) => stmt.run(new Date(Date.now() + i * spacingSeconds * 1000).toISOString(), id));
}

/** Delete old events/snapshots/runs past the retention window. Price history is kept. */
export function cleanup() {
  const db = getDb();
  const cutoff = new Date(Date.now() - getSettings().retentionDays * 86400_000).toISOString();
  const snaps = db.prepare("SELECT snapshot FROM change_events WHERE at < ? AND snapshot IS NOT NULL").all(cutoff) as Row[];
  for (const { snapshot } of snaps) {
    const file = path.join(paths.snapshots, snapshot);
    if (file.startsWith(paths.snapshots)) fs.rmSync(file, { force: true });
  }
  db.prepare("DELETE FROM change_events WHERE at < ?").run(cutoff);
  db.prepare("DELETE FROM check_runs WHERE started_at < ?").run(cutoff);
  // keep the 20 most recent page states per site
  db.exec(`DELETE FROM page_states WHERE id NOT IN (
    SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY site_id ORDER BY id DESC) rn FROM page_states) WHERE rn <= 20)`);
}

export function startScheduler() {
  if (timer) return;
  timer = setInterval(() => void tick(), 15_000);
  setTimeout(() => void tick(), 2_000);
  log.info("Scheduler started");
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
