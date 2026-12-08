import { getDb, nowIso, parseJson, Row } from "../db/index.js";
import { getChannelType } from "./channels.js";
import type { NotifyEvent } from "./format.js";
import { log } from "../log.js";

interface Rule {
  site_id: number | null;
  event_types: string[] | null;
  min_change_pct: number | null;
  keywords: string[];
  /** Only sites carrying this tag (lower-case). */
  tag?: string | null;
}

/** SQLite allows at most 32,766 "?" values in one query, so big batches are read in chunks. */
const CHUNK = 10_000;

export function loadEvents(ids: number[]): NotifyEvent[] {
  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    rows.push(
      ...(getDb()
        .prepare(
          `SELECT e.*, s.name AS site_name, s.url AS site_url, s.tags AS site_tags, p.currency, p.url AS product_url, p.image AS product_image
           FROM change_events e JOIN sites s ON s.id = e.site_id LEFT JOIN products p ON p.id = e.product_id
           WHERE e.id IN (${part.map(() => "?").join(",")})`,
        )
        .all(...part) as Row[]),
    );
  }
  return rows.sort((a, b) => a.id - b.id).map(toNotifyEvent);
}

export function toNotifyEvent(r: Row): NotifyEvent {
  const details = parseJson<Record<string, any>>(r.details, {});
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    siteId: r.site_id,
    siteName: r.site_name,
    siteUrl: r.site_url ?? null,
    productId: r.product_id,
    oldValue: r.old_value,
    newValue: r.new_value,
    currency: r.currency ?? null,
    url: r.product_url ?? details.url ?? null,
    image: r.product_image ?? details.image ?? null,
    details,
    at: r.at,
    siteTags: parseTags(r.site_tags),
  };
}

export const parseTags = (s: unknown): string[] =>
  String(s ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

export function ruleMatches(rule: Rule, e: NotifyEvent): boolean {
  if (rule.site_id != null && rule.site_id !== e.siteId) return false;
  if (rule.tag && !(e.siteTags ?? []).includes(rule.tag)) return false;
  if (rule.event_types?.length && !rule.event_types.includes(e.type)) return false;
  if (rule.min_change_pct != null && (e.type === "PRICE_DROP" || e.type === "PRICE_INCREASE")) {
    if (Math.abs(Number(e.details?.pct ?? 0)) < rule.min_change_pct) return false;
  }
  if (rule.keywords.length) {
    const t = e.title.toLowerCase();
    if (!rule.keywords.some((k) => t.includes(k))) return false;
  }
  return true;
}

function loadRules(channelId: number): Rule[] {
  return (getDb().prepare("SELECT * FROM notification_rules WHERE channel_id = ?").all(channelId) as Row[]).map((r) => ({
    site_id: r.site_id,
    event_types: parseJson<string[] | null>(r.event_types, null),
    min_change_pct: r.min_change_pct,
    keywords: String(r.keywords ?? "")
      .split(",")
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean),
    tag: r.tag ? String(r.tag).trim().toLowerCase() : null,
  }));
}

/** Send events to every enabled channel whose rules match (a channel without rules gets everything). */
export async function dispatch(eventIds: number[]) {
  const events = loadEvents(eventIds);
  if (!events.length) return;
  const db = getDb();
  const channels = db.prepare("SELECT * FROM notification_channels WHERE enabled = 1").all() as Row[];
  await Promise.all(
    channels.map(async (ch) => {
      const rules = loadRules(ch.id);
      const matched = rules.length ? events.filter((e) => rules.some((r) => ruleMatches(r, e))) : events;
      if (!matched.length) return;
      // Digest channel: queue now, send everything together later. Instant channel: queue only if sending failed,
      // so flushDigests retries it instead of the alert being lost.
      if (Number(ch.digest_minutes) > 0 || !(await sendTo(ch, matched))) {
        const q = db.prepare("INSERT INTO notification_queue (channel_id, event_id, queued_at) VALUES (?, ?, ?)");
        const at = nowIso();
        for (const e of matched) q.run(ch.id, e.id, at);
      }
    }),
  );
}

async function sendTo(ch: Row, events: NotifyEvent[]): Promise<boolean> {
  const db = getDb();
  try {
    await getChannelType(ch.type).send(parseJson(ch.config, {}), events);
    db.prepare("UPDATE notification_channels SET last_sent_at = ?, last_error = NULL WHERE id = ?").run(nowIso(), ch.id);
    return true;
  } catch (e: any) {
    log.warn(`Notification via "${ch.name}" failed: ${e?.message ?? e}`);
    db.prepare("UPDATE notification_channels SET last_error = ? WHERE id = ?").run(String(e?.message ?? e), ch.id);
    return false;
  }
}

const lastFlushAttempt = new Map<number, number>();

/**
 * Send queued digests whose oldest change has waited `digest_minutes` (instant channels: failed sends, right away).
 * Failed sends stay queued and are retried at most every 5 minutes.
 */
export async function flushDigests(now = Date.now()) {
  const db = getDb();
  const due = db
    .prepare(
      `SELECT c.*, MIN(q.queued_at) AS oldest FROM notification_channels c JOIN notification_queue q ON q.channel_id = c.id
       WHERE c.enabled = 1 GROUP BY c.id`,
    )
    .all() as Row[];
  for (const ch of due) {
    if (new Date(ch.oldest).getTime() + ch.digest_minutes * 60_000 > now) continue;
    if (now - (lastFlushAttempt.get(ch.id) ?? 0) < 5 * 60_000) continue;
    lastFlushAttempt.set(ch.id, now);
    const rows = db.prepare("SELECT id, event_id FROM notification_queue WHERE channel_id = ? ORDER BY event_id").all(ch.id) as Row[];
    const events = loadEvents(rows.map((r) => r.event_id));
    const ok = events.length ? await sendTo(ch, events) : true;
    if (ok) {
      db.prepare("DELETE FROM notification_queue WHERE channel_id = ? AND id <= ?").run(ch.id, rows.reduce((m, r) => Math.max(m, r.id), 0));
      // rows queued while sending have higher ids and stay for the next flush
      lastFlushAttempt.delete(ch.id);
    }
  }
}

/** Sample event for the "Send test" button. */
export function testEvent(): NotifyEvent {
  return {
    id: 0,
    type: "PRICE_DROP",
    title: "Test product — WebWatch is connected 🎉",
    siteId: 0,
    siteName: "WebWatch test",
    productId: null,
    oldValue: "49.99",
    newValue: "39.99",
    currency: "USD",
    url: null,
    image: null,
    details: { pct: -20 },
    at: nowIso(),
  };
}
