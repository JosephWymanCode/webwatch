import { getDb, Row } from "./db/index.js";

export interface Settings {
  defaultIntervalMinutes: number;
  minIntervalMinutes: number;
  retentionDays: number;
  userAgent: string;
  respectRobots: boolean;
  maxConcurrentChecks: number;
  /** Delay between requests to the same site (ms) — keeps us polite. */
  requestDelayMs: number;
  /** Take Playwright screenshots of newly found products (needs the browser installed). */
  screenshotNewProducts: boolean;
  /** Max individual events per notification before collapsing into a summary. */
  maxEventsPerMessage: number;
}

export const defaultSettings: Settings = {
  defaultIntervalMinutes: 60,
  minIntervalMinutes: 5,
  retentionDays: 90,
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 WebWatch/0.1",
  respectRobots: true,
  maxConcurrentChecks: 4,
  requestDelayMs: 1000,
  screenshotNewProducts: false,
  maxEventsPerMessage: 8,
};

/** Upper limits, so a typo can't break cleanup (invalid date) or hammer stores and the browser. */
const MAX: Partial<Record<keyof Settings, number>> = {
  defaultIntervalMinutes: 525_600,
  minIntervalMinutes: 525_600,
  retentionDays: 3650,
  maxConcurrentChecks: 16,
  requestDelayMs: 60_000,
  maxEventsPerMessage: 50,
};

export function getSettings(): Settings {
  const rows = getDb().prepare("SELECT key, value FROM settings").all() as Row[];
  const s: any = { ...defaultSettings };
  for (const r of rows) {
    if (r.key in defaultSettings) {
      try {
        s[r.key] = JSON.parse(r.value);
      } catch {
        /* ignore corrupt value */
      }
    }
  }
  return s;
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const db = getDb();
  const stmt = db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in defaultSettings)) continue;
    const def = (defaultSettings as any)[k];
    if (typeof v !== typeof def) continue;
    // 0 would stop all checks or delete all history; only the request delay may be 0.
    stmt.run(k, JSON.stringify(typeof v === "number" ? Math.min(MAX[k as keyof Settings] ?? Infinity, Math.max(k === "requestDelayMs" ? 0 : 1, v)) : v));
  }
  return getSettings();
}
