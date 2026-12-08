import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { getDb, nowIso, parseJson, Row, tx } from "../db/index.js";
import { adapters, detectAdapter, getAdapter, liveContext, rememberContext, takeRememberedContext } from "../adapters/index.js";
import { runCheck, isRunning, replayForLaterProducts, scopeSignature } from "../engine/checker.js";
import { getSite, toSite } from "../engine/sites.js";
import { scheduleSoon } from "../engine/scheduler.js";
import { bulkJobs, startBulkAdd } from "../engine/bulk.js";
import { parseTags } from "../notify/dispatcher.js";
import { getSettings, updateSettings } from "../settings.js";
import { channelTypes, getChannelType } from "../notify/channels.js";
import { testEvent, toNotifyEvent } from "../notify/dispatcher.js";
import { browserAvailable } from "../fetch/browser.js";
import { deleteSubscription, getVapid, listSubscriptions, saveSubscription, sendPush, SubscriptionInput } from "../notify/push.js";
import { paths, VERSION } from "../config.js";
import { EVENT_TYPES, type ScanResult } from "../types.js";

class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}
const bad = (msg: string) => new HttpError(400, msg);
const notFound = (what: string) => new HttpError(404, `${what} not found`);

function normaliseUrl(raw: unknown): string {
  let s = String(raw ?? "").trim();
  if (!s) throw bad("URL is required");
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error();
    return u.toString();
  } catch {
    throw bad("That doesn't look like a valid web address");
  }
}

/** What the Add-a-site preview shows from a quick scan. `more`: the full check will find more products. */
function previewBody(scan: ScanResult) {
  return {
    count: scan.products.length,
    estimatedTotal: scan.estimatedTotal,
    more: !scan.page && !scan.complete,
    preview: scan.products.slice(0, 12),
    page: scan.page ? { text: scan.page.text.slice(0, 2000) } : undefined,
    complete: scan.complete,
    warnings: scan.warnings ?? [],
  };
}

/** Hide secrets in channel configs when sending them to the browser. */
function redactChannel(r: Row) {
  const type = channelTypes.find((t) => t.id === r.type);
  const cfg = parseJson<Record<string, any>>(r.config, {});
  for (const f of type?.fields ?? []) if (f.type === "password" && cfg[f.key]) cfg[f.key] = "••••••";
  return { ...r, config: cfg, enabled: !!r.enabled };
}

function eventRow(r: Row) {
  const e = toNotifyEvent(r);
  return { ...e, snapshot: r.snapshot, seen: !!r.seen };
}

interface ProductQuery {
  filter?: string;
  q?: string;
  watched?: string | boolean;
  type?: string;
  min_price?: string | number;
  max_price?: string | number;
}

/** Shared WHERE clause for listing products and bulk watch/unwatch. */
function productWhere(siteId: number, f: ProductQuery): { where: string; params: any[] } {
  const where = ["site_id = ?"];
  const params: any[] = [siteId];
  const filter = f.filter ?? "active";
  // Products set aside by a category change are neither active nor "removed" from the store.
  if (filter === "removed") where.push("removed_at IS NOT NULL AND out_of_scope_at IS NULL");
  else if (filter !== "all") where.push("removed_at IS NULL");
  if (filter === "in_stock") where.push("available = 1");
  if (filter === "out_of_stock") where.push("available = 0");
  if (filter === "new") {
    where.push("first_seen_at >= ?");
    params.push(new Date(Date.now() - 7 * 86400_000).toISOString());
  }
  if (f.q) {
    where.push("(title LIKE ? OR tags LIKE ? OR product_type LIKE ?)");
    params.push(`%${f.q}%`, `%${f.q}%`, `%${f.q}%`);
  }
  if (f.watched === "1" || f.watched === true) where.push("watched = 1");
  if (f.watched === "0" || f.watched === false) where.push("watched = 0");
  if (f.type) {
    where.push("product_type = ?");
    params.push(f.type);
  }
  if (f.min_price !== undefined && f.min_price !== "" && Number.isFinite(Number(f.min_price))) {
    where.push("price >= ?");
    params.push(Number(f.min_price));
  }
  if (f.max_price !== undefined && f.max_price !== "" && Number.isFinite(Number(f.max_price))) {
    where.push("price <= ?");
    params.push(Number(f.max_price));
  }
  return { where: where.join(" AND "), params };
}

/**
 * Delete sites. Their site-only notification rules go with them (foreign key), and a channel without rules gets
 * every alert, so a channel left with no rules is turned off instead of suddenly sending everything.
 */
export function deleteSites(ids: number[]) {
  const d = getDb();
  const marks = ids.map(() => "?").join(",");
  tx(d, () => {
    const affected = (d.prepare(`SELECT DISTINCT channel_id FROM notification_rules WHERE site_id IN (${marks})`).all(...ids) as Row[]).map((r) => r.channel_id);
    d.prepare(`DELETE FROM sites WHERE id IN (${marks})`).run(...ids);
    const off = d.prepare(
      `UPDATE notification_channels SET enabled = 0, last_error = 'Turned off: its rules were only for sites you deleted. Add a rule or turn it back on.'
       WHERE id = ? AND NOT EXISTS (SELECT 1 FROM notification_rules WHERE channel_id = ?)`,
    );
    for (const id of affected) off.run(id, id);
  });
  // Their events are gone, so cleanup() can no longer find these screenshots.
  for (const id of ids) fs.rmSync(path.join(paths.snapshots, `site-${id}`), { recursive: true, force: true });
}

const EVENT_SELECT =`SELECT e.*, s.name AS site_name, p.currency, p.url AS product_url, p.image AS product_image
  FROM change_events e JOIN sites s ON s.id = e.site_id LEFT JOIN products p ON p.id = e.product_id`;

export async function registerRoutes(app: FastifyInstance) {
  const db = () => getDb();

  app.setErrorHandler((err: any, _req, reply) => {
    const code = err.statusCode ?? 500;
    if (code >= 500) app.log.error(err);
    reply.status(code).send({ error: err.message ?? "Server error" });
  });

  // ---------- system ----------
  app.get("/api/system", async () => ({
    version: VERSION,
    browser: await browserAvailable(),
    adapters: adapters.map(({ id, name, description, configFields }) => ({ id, name, description, configFields })),
    channelTypes: channelTypes.map(({ id, name, description, fields, free }) => ({ id, name, description, fields, free })),
    eventTypes: EVENT_TYPES,
  }));

  app.get("/api/stats", async () => {
    const d = db();
    const one = (sql: string, ...p: any[]) => (d.prepare(sql).get(...p) as Row).c as number;
    const dayAgo = new Date(Date.now() - 86400_000).toISOString();
    const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
    const byType = d.prepare("SELECT type, COUNT(*) c FROM change_events WHERE at >= ? GROUP BY type").all(weekAgo) as Row[];
    const daily = d
      .prepare("SELECT substr(at, 1, 10) day, COUNT(*) c FROM change_events WHERE at >= ? GROUP BY day ORDER BY day")
      .all(new Date(Date.now() - 14 * 86400_000).toISOString()) as Row[];
    return {
      sites: one("SELECT COUNT(*) c FROM sites"),
      sitesWithErrors: one("SELECT COUNT(*) c FROM sites WHERE enabled = 1 AND last_status = 'error'"),
      products: one("SELECT COUNT(*) c FROM products WHERE removed_at IS NULL"),
      inStock: one("SELECT COUNT(*) c FROM products WHERE removed_at IS NULL AND available = 1"),
      changes24h: one("SELECT COUNT(*) c FROM change_events WHERE at >= ?", dayAgo),
      unseen: one("SELECT COUNT(*) c FROM change_events WHERE seen = 0"),
      byType: Object.fromEntries(byType.map((r) => [r.type, r.c])),
      daily: daily.map((r) => ({ day: r.day, count: r.c })),
    };
  });

  // ---------- sites ----------
  app.get("/api/sites", async () => {
    // One grouped pass over products and events (instead of a sub-query per site) keeps this fast with hundreds of sites.
    const rows = db()
      .prepare(
        `SELECT s.*,
           COALESCE(pc.product_count, 0) AS product_count, COALESCE(pc.in_stock_count, 0) AS in_stock_count,
           COALESCE(pc.watched_count, 0) AS watched_count,
           COALESCE(ec.unseen_count, 0) AS unseen_count, ec.last_change_at
         FROM sites s
         LEFT JOIN (SELECT site_id, COUNT(*) product_count, SUM(available = 1) in_stock_count, SUM(watched = 1) watched_count
                    FROM products WHERE removed_at IS NULL GROUP BY site_id) pc ON pc.site_id = s.id
         LEFT JOIN (SELECT site_id, SUM(seen = 0) unseen_count, MAX(at) last_change_at
                    FROM change_events GROUP BY site_id) ec ON ec.site_id = s.id
         ORDER BY s.name COLLATE NOCASE`,
      )
      .all() as Row[];
    return rows.map((r) => ({ ...toSite(r), running: isRunning(r.id) }));
  });

  app.get("/api/tags", async () => {
    const counts = new Map<string, number>();
    for (const r of db().prepare("SELECT tags FROM sites WHERE tags != ''").all() as Row[]) {
      for (const t of parseTags(r.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
  });

  /** Apply one action to many sites at once. */
  app.post<{ Body: { ids: number[]; action: string; value?: any } }>("/api/sites/bulk-action", async (req) => {
    const ids = (req.body?.ids ?? []).map(Number).filter(Number.isFinite);
    if (!ids.length) throw bad("Select at least one site");
    const d = db();
    const each = (sql: string, ...extra: any[]) => {
      const stmt = d.prepare(sql);
      tx(d, () => ids.forEach((id) => stmt.run(...extra, id)));
    };
    switch (req.body.action) {
      case "check":
        scheduleSoon(ids); // the scheduler runs them politely (per-store limits)
        break;
      case "pause":
        each("UPDATE sites SET enabled = 0 WHERE id = ?");
        break;
      case "resume":
        each("UPDATE sites SET enabled = 1, error_count = 0 WHERE id = ?");
        break;
      case "interval": {
        const m = Math.max(getSettings().minIntervalMinutes, Number(req.body.value) || 0);
        if (!m) throw bad("Choose an interval");
        each("UPDATE sites SET interval_minutes = ? WHERE id = ?", m);
        break;
      }
      case "tag":
      case "untag": {
        const tag = String(req.body.value ?? "").trim().toLowerCase();
        if (!tag || tag.includes(",")) throw bad("Tags can't be empty or contain commas");
        const rows = d.prepare(`SELECT id, tags FROM sites WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as Row[];
        const stmt = d.prepare("UPDATE sites SET tags = ? WHERE id = ?");
        tx(d, () =>
          rows.forEach((r) => {
            const set = new Set(parseTags(r.tags));
            if (req.body.action === "tag") set.add(tag);
            else set.delete(tag);
            stmt.run([...set].join(", "), r.id);
          }),
        );
        break;
      }
      case "delete":
        deleteSites(ids);
        break;
      default:
        throw bad("Unknown action");
    }
    return { ok: true, count: ids.length };
  });

  /** Add many sites from a list of URLs; detection runs in the background. */
  app.post<{ Body: { urls: string[] | string; interval_minutes?: number; tags?: string } }>("/api/sites/bulk", async (req) => {
    const raw = Array.isArray(req.body?.urls) ? req.body.urls : String(req.body?.urls ?? "").split(/[\s,]+/);
    const urls: string[] = [];
    // Only tokens that look like web addresses (scheme, or a dotted host) — stray words are ignored.
    const looksLikeUrl = (s: string) => /^https?:\/\//i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$)/i.test(s);
    for (const u of raw.map((x) => String(x).trim()).filter(looksLikeUrl)) {
      try {
        const n = normaliseUrl(u);
        if (!urls.includes(n)) urls.push(n);
      } catch {
        /* skipped below as invalid */
      }
    }
    if (!urls.length) throw bad("Paste at least one web address");
    if (urls.length > 500) throw bad("Up to 500 addresses at a time");
    return { id: startBulkAdd(urls, Number(req.body?.interval_minutes) || getSettings().defaultIntervalMinutes, String(req.body?.tags ?? "")) };
  });

  app.get<{ Params: { id: string } }>("/api/sites/bulk/:id", async (req) => {
    const job = bulkJobs.get(req.params.id);
    if (!job) throw notFound("Import");
    return job;
  });

  app.post<{ Body: { url: string } }>("/api/sites/detect", async (req) => {
    const url = normaliseUrl(req.body?.url);
    // Quick look only (first page, no per-product requests); the full read happens in the first check,
    // which reuses what was downloaded here.
    const ctx = liveContext({ record: true });
    const adapter = await detectAdapter(url, ctx);
    const scan = await adapter.scan(url, {}, ctx, { quick: true }).catch((e) => ({ products: [], complete: false, warnings: [String(e.message)] }) as any);
    rememberContext(url, ctx);
    let name = new URL(url).hostname.replace(/^www\./, "");
    return { url, adapter: adapter.id, name, ...previewBody(scan) };
  });

  app.post<{ Body: { url: string; adapter: string; config?: Record<string, any> } }>("/api/sites/preview", async (req) => {
    const url = normaliseUrl(req.body?.url);
    const adapter = getAdapter(req.body.adapter);
    const ctx = liveContext({ record: true });
    const scan = await adapter.scan(url, req.body.config ?? {}, ctx, { quick: true });
    rememberContext(url, ctx);
    return previewBody(scan);
  });

  app.post<{ Body: Record<string, any> }>("/api/sites", async (req, reply) => {
    const b = req.body ?? {};
    const url = normaliseUrl(b.url);
    getAdapter(b.adapter);
    const s = getSettings();
    const interval = Math.max(s.minIntervalMinutes, Number(b.interval_minutes) || s.defaultIntervalMinutes);
    const name = String(b.name || new URL(url).hostname).trim();
    // "Only watch these" (from the visual picker): saved with the site so every baseline batch follows it,
    // even if the first check fails part-way or the server restarts.
    const config = { ...(b.config ?? {}), ...(Array.isArray(b.watch_only) ? { watchOnly: b.watch_only.map(String).slice(0, 5000) } : {}) };
    const r = db()
      .prepare("INSERT INTO sites (name, url, adapter, config, interval_minutes, enabled, next_check_at, tags) VALUES (?, ?, ?, ?, ?, 1, ?, ?)")
      .run(name, url, b.adapter, JSON.stringify(config), interval, nowIso(), parseTags(b.tags).join(", "));
    const id = Number(r.lastInsertRowid);
    // Picking only some products doesn't turn off watching new ones; only an explicit choice does.
    if (b.auto_watch_new === false) db().prepare("UPDATE sites SET auto_watch_new = 0 WHERE id = ?").run(id);
    // Run the first (baseline) check right away in the background, starting from what the preview already read.
    void runCheck(id, takeRememberedContext(url));
    reply.status(201);
    return getSite(id);
  });

  app.get<{ Params: { id: string } }>("/api/sites/:id", async (req) => {
    const site = getSite(Number(req.params.id));
    if (!site) throw notFound("Site");
    const d = db();
    const runs = d.prepare("SELECT * FROM check_runs WHERE site_id = ? ORDER BY id DESC LIMIT 20").all(site.id);
    const counts = d
      .prepare(
        `SELECT COUNT(*) total, SUM(available = 1) in_stock, SUM(available = 0) out_of_stock,
           SUM(first_seen_at >= ?) new_7d, SUM(watched) watched FROM products WHERE site_id = ? AND removed_at IS NULL`,
      )
      .get(new Date(Date.now() - 7 * 86400_000).toISOString(), site.id) as Row;
    const removed = (d.prepare("SELECT COUNT(*) c FROM products WHERE site_id = ? AND removed_at IS NOT NULL AND out_of_scope_at IS NULL").get(site.id) as Row).c;
    const page = site.adapter === "page"
      ? d.prepare("SELECT at, text FROM page_states WHERE site_id = ? ORDER BY id DESC LIMIT 1").get(site.id)
      : undefined;
    return { ...site, running: isRunning(site.id), runs, counts: { ...counts, removed }, page };
  });

  app.patch<{ Params: { id: string }; Body: Record<string, any> }>("/api/sites/:id", async (req) => {
    const site = getSite(Number(req.params.id));
    if (!site) throw notFound("Site");
    const b = req.body ?? {};
    const s = getSettings();
    const next = {
      name: b.name != null ? String(b.name).trim() || site.name : site.name,
      url: b.url != null ? normaliseUrl(b.url) : site.url,
      adapter: b.adapter != null ? getAdapter(b.adapter).id : site.adapter,
      // keep the picker's "only watch these" (used until the first check finishes)
      config: b.config != null ? { watchOnly: site.config.watchOnly, ...b.config } : site.config,
      interval: b.interval_minutes != null ? Math.max(s.minIntervalMinutes, Number(b.interval_minutes) || site.interval_minutes) : site.interval_minutes,
      enabled: b.enabled != null ? !!b.enabled : site.enabled,
      autoWatch: b.auto_watch_new != null ? !!b.auto_watch_new : site.auto_watch_new,
      tags: b.tags != null ? parseTags(Array.isArray(b.tags) ? b.tags.join(",") : b.tags).join(", ") : site.tags.join(", "),
    };
    // Sites checked before category tracking existed: remember what they covered, so a change now is noticed.
    if (site.baseline_done && site.scanned_scope == null) {
      db().prepare("UPDATE sites SET scanned_scope = ? WHERE id = ?").run(scopeSignature(site), site.id);
    }
    db()
      .prepare("UPDATE sites SET name = ?, url = ?, adapter = ?, config = ?, interval_minutes = ?, enabled = ?, auto_watch_new = ?, tags = ? WHERE id = ?")
      .run(next.name, next.url, next.adapter, JSON.stringify(next.config), next.interval, next.enabled ? 1 : 0, next.autoWatch ? 1 : 0, next.tags, site.id);
    return getSite(site.id);
  });

  app.delete<{ Params: { id: string } }>("/api/sites/:id", async (req) => {
    deleteSites([Number(req.params.id)]);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/sites/:id/check", async (req) => {
    const id = Number(req.params.id);
    if (!getSite(id)) throw notFound("Site");
    return runCheck(id);
  });

  // ---------- products ----------
  app.get<{ Params: { id: string }; Querystring: ProductQuery & { sort?: string; limit?: string; offset?: string } }>(
    "/api/sites/:id/products",
    async (req) => {
      const { sort = "title" } = req.query;
      const { where, params } = productWhere(Number(req.params.id), req.query);
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const order =
        { price: "price IS NULL, price", price_desc: "price DESC", newest: "first_seen_at DESC", updated: "last_seen_at DESC" }[sort] ??
        "title COLLATE NOCASE";
      const rows = db()
        .prepare(
          `SELECT products.*,
             (SELECT MAX(v.price) FROM variants v WHERE v.product_id = products.id AND v.removed_at IS NULL) AS price_max,
             (SELECT COUNT(*) FROM variants v WHERE v.product_id = products.id AND v.removed_at IS NULL) AS variant_count
           FROM products WHERE ${where} ORDER BY ${order}, id LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Row[];
      const total = (db().prepare(`SELECT COUNT(*) c FROM products WHERE ${where}`).get(...params) as Row).c;
      return {
        total,
        items: rows.map(({ variants: _legacy, ...r }) => ({ ...r, available: r.available == null ? null : !!r.available, watched: !!r.watched })),
      };
    },
  );

  /** Counts and categories for the product chooser. */
  app.get<{ Params: { id: string } }>("/api/sites/:id/product-facets", async (req) => {
    const id = Number(req.params.id);
    const d = db();
    const c = d
      .prepare("SELECT COUNT(*) total, SUM(watched) watched FROM products WHERE site_id = ? AND removed_at IS NULL")
      .get(id) as Row;
    const types = d
      .prepare(
        `SELECT product_type AS name, COUNT(*) count FROM products WHERE site_id = ? AND removed_at IS NULL AND product_type IS NOT NULL AND product_type != ''
         GROUP BY product_type ORDER BY count DESC, name LIMIT 100`,
      )
      .all(id);
    return { total: c.total ?? 0, watched: c.watched ?? 0, types };
  });

  /** Watch / unwatch products by id, or everything matching a filter. */
  app.post<{ Params: { id: string }; Body: { watched: boolean; ids?: number[]; filter?: ProductQuery } }>(
    "/api/sites/:id/products/watch",
    async (req) => {
      const siteId = Number(req.params.id);
      if (!getSite(siteId)) throw notFound("Site");
      const b = req.body ?? ({} as any);
      if (typeof b.watched !== "boolean") throw bad("watched must be true or false");
      const flag = b.watched ? 1 : 0;
      let changes = 0;
      if (Array.isArray(b.ids)) {
        if (!b.ids.length) return { updated: 0 };
        const ids = b.ids.map(Number).filter(Number.isFinite);
        changes = Number(
          db()
            .prepare(`UPDATE products SET watched = ? WHERE site_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
            .run(flag, siteId, ...ids).changes,
        );
      } else {
        const { where, params } = productWhere(siteId, b.filter ?? {});
        changes = Number(db().prepare(`UPDATE products SET watched = ? WHERE ${where}`).run(flag, ...params).changes);
        // Still loading the store? Apply the same choice to matching products as they arrive.
        replayForLaterProducts(siteId, (newIds) => {
          db()
            .prepare(`UPDATE products SET watched = ? WHERE ${where} AND id IN (${newIds.map(() => "?").join(",")})`)
            .run(flag, ...params, ...newIds);
        });
      }
      return { updated: changes };
    },
  );

  app.get<{ Params: { id: string } }>("/api/products/:id", async (req) => {
    const d = db();
    const p = d.prepare("SELECT p.*, s.name AS site_name FROM products p JOIN sites s ON s.id = p.site_id WHERE p.id = ?").get(
      Number(req.params.id),
    ) as Row | undefined;
    if (!p) throw notFound("Product");
    const toBool = (v: unknown) => (v == null ? null : !!v);
    const history = d.prepare("SELECT at, price, available, quantity FROM product_states WHERE product_id = ? ORDER BY at").all(p.id) as Row[];
    const events = (d.prepare(`${EVENT_SELECT} WHERE e.product_id = ? ORDER BY e.id DESC LIMIT 100`).all(p.id) as Row[]).map(eventRow);
    const vrows = d.prepare("SELECT * FROM variants WHERE product_id = ? ORDER BY removed_at IS NOT NULL, id").all(p.id) as Row[];
    const vstates = d
      .prepare("SELECT vs.variant_id, vs.at, vs.price, vs.available, vs.quantity FROM variant_states vs JOIN variants v ON v.id = vs.variant_id WHERE v.product_id = ? ORDER BY vs.at")
      .all(p.id) as Row[];
    const statesByVariant = new Map<number, Row[]>();
    for (const s of vstates) {
      if (!statesByVariant.has(s.variant_id)) statesByVariant.set(s.variant_id, []);
      statesByVariant.get(s.variant_id)!.push(s);
    }
    const variants = vrows.map((v) => {
      const h = (statesByVariant.get(v.id) ?? []).map((s) => ({ at: s.at, price: s.price, available: toBool(s.available), quantity: s.quantity }));
      const vp = h.map((x) => x.price).filter((x): x is number => x != null);
      return {
        id: v.id,
        external_id: v.external_id,
        title: v.title,
        sku: v.sku,
        price: v.price,
        compare_at_price: v.compare_at_price,
        available: toBool(v.available),
        quantity: v.quantity,
        first_seen_at: v.first_seen_at,
        removed_at: v.removed_at,
        low: vp.length ? Math.min(...vp) : null,
        high: vp.length ? Math.max(...vp) : null,
        history: h,
      };
    });
    const prices = [...history.map((h) => h.price), ...vstates.map((s) => s.price)].filter((x) => x != null) as number[];
    return {
      ...p,
      available: toBool(p.available),
      variants: variants.length > 1 ? variants : null,
      history: history.map((h) => ({ ...h, available: toBool(h.available) })),
      events,
      priceStats: prices.length ? { min: Math.min(...prices), max: Math.max(...prices), first: history[0]?.price ?? prices[0] } : null,
    };
  });

  // ---------- change events ----------
  app.get<{ Querystring: { site_id?: string; type?: string; unseen?: string; limit?: string; before?: string } }>(
    "/api/events",
    async (req) => {
      const { site_id, type, unseen, before } = req.query;
      const limit = Math.min(500, Number(req.query.limit) || 100);
      const where: string[] = [];
      const params: any[] = [];
      if (site_id) {
        where.push("e.site_id = ?");
        params.push(Number(site_id));
      }
      if (type) {
        const types = type.split(",").filter((t) => (EVENT_TYPES as string[]).includes(t));
        if (types.length) {
          where.push(`e.type IN (${types.map(() => "?").join(",")})`);
          params.push(...types);
        }
      }
      if (unseen === "1") where.push("e.seen = 0");
      if (before) {
        where.push("e.id < ?");
        params.push(Number(before));
      }
      const rows = db()
        .prepare(`${EVENT_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY e.id DESC LIMIT ?`)
        .all(...params, limit) as Row[];
      return rows.map(eventRow);
    },
  );

  app.get<{ Params: { id: string } }>("/api/events/:id", async (req) => {
    const r = db().prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(Number(req.params.id)) as Row | undefined;
    if (!r) throw notFound("Event");
    return eventRow(r);
  });

  app.post<{ Body: { ids?: number[]; site_id?: number; all?: boolean } }>("/api/events/mark-seen", async (req) => {
    const b = req.body ?? {};
    if (b.all) db().prepare("UPDATE change_events SET seen = 1 WHERE seen = 0").run();
    else if (b.site_id) db().prepare("UPDATE change_events SET seen = 1 WHERE site_id = ?").run(b.site_id);
    else if (b.ids?.length) {
      db().prepare(`UPDATE change_events SET seen = 1 WHERE id IN (${b.ids.map(() => "?").join(",")})`).run(...b.ids.map(Number));
    }
    return { ok: true };
  });

  // ---------- notification channels & rules ----------
  app.get("/api/channels", async () => {
    const d = db();
    const rows = d.prepare("SELECT * FROM notification_channels ORDER BY id").all() as Row[];
    return rows.map((r) => ({
      ...redactChannel(r),
      rules: (d.prepare("SELECT * FROM notification_rules WHERE channel_id = ? ORDER BY id").all(r.id) as Row[]).map((x) => ({
        ...x,
        event_types: parseJson(x.event_types, null),
      })),
    }));
  });

  const mergeSecrets = (type: string, incoming: Record<string, any>, existing: Record<string, any>) => {
    const out = { ...incoming };
    for (const f of getChannelType(type).fields) if (f.type === "password" && out[f.key] === "••••••") out[f.key] = existing[f.key];
    return out;
  };

  app.post<{ Body: { name?: string; type: string; config?: Record<string, any> } }>("/api/channels", async (req, reply) => {
    const t = getChannelType(req.body?.type);
    const r = db()
      .prepare("INSERT INTO notification_channels (name, type, config) VALUES (?, ?, ?)")
      .run(req.body.name || t.name, t.id, JSON.stringify(req.body.config ?? {}));
    reply.status(201);
    return redactChannel(db().prepare("SELECT * FROM notification_channels WHERE id = ?").get(Number(r.lastInsertRowid)) as Row);
  });

  app.patch<{ Params: { id: string }; Body: Record<string, any> }>("/api/channels/:id", async (req) => {
    const id = Number(req.params.id);
    const ch = db().prepare("SELECT * FROM notification_channels WHERE id = ?").get(id) as Row | undefined;
    if (!ch) throw notFound("Channel");
    const b = req.body ?? {};
    const cfg = b.config ? mergeSecrets(ch.type, b.config, parseJson(ch.config, {})) : parseJson(ch.config, {});
    db()
      .prepare("UPDATE notification_channels SET name = ?, config = ?, enabled = ?, digest_minutes = ? WHERE id = ?")
      .run(b.name ?? ch.name, JSON.stringify(cfg), b.enabled == null ? ch.enabled : b.enabled ? 1 : 0,
        b.digest_minutes == null ? ch.digest_minutes : Math.max(0, Math.min(1440, Number(b.digest_minutes) || 0)), id);
    return redactChannel(db().prepare("SELECT * FROM notification_channels WHERE id = ?").get(id) as Row);
  });

  app.delete<{ Params: { id: string } }>("/api/channels/:id", async (req) => {
    db().prepare("DELETE FROM notification_channels WHERE id = ?").run(Number(req.params.id));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/channels/:id/test", async (req) => {
    const ch = db().prepare("SELECT * FROM notification_channels WHERE id = ?").get(Number(req.params.id)) as Row | undefined;
    if (!ch) throw notFound("Channel");
    try {
      await getChannelType(ch.type).send(parseJson(ch.config, {}), [testEvent()]);
      db().prepare("UPDATE notification_channels SET last_sent_at = ?, last_error = NULL WHERE id = ?").run(nowIso(), ch.id);
      return { ok: true };
    } catch (e: any) {
      db().prepare("UPDATE notification_channels SET last_error = ? WHERE id = ?").run(String(e?.message ?? e), ch.id);
      throw bad(`Test failed: ${e?.message ?? e}`);
    }
  });

  app.post<{ Params: { id: string }; Body: Record<string, any> }>("/api/channels/:id/rules", async (req, reply) => {
    const b = req.body ?? {};
    const types = Array.isArray(b.event_types) ? b.event_types.filter((t: string) => (EVENT_TYPES as string[]).includes(t)) : null;
    const r = db()
      .prepare("INSERT INTO notification_rules (channel_id, site_id, event_types, min_change_pct, keywords, tag) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        Number(req.params.id),
        b.site_id ? Number(b.site_id) : null,
        types?.length ? JSON.stringify(types) : null,
        b.min_change_pct ? Number(b.min_change_pct) : null,
        b.keywords ? String(b.keywords) : null,
        b.tag ? String(b.tag).trim().toLowerCase() : null,
      );
    reply.status(201);
    return { id: Number(r.lastInsertRowid) };
  });

  app.delete<{ Params: { id: string } }>("/api/rules/:id", async (req) => {
    db().prepare("DELETE FROM notification_rules WHERE id = ?").run(Number(req.params.id));
    return { ok: true };
  });

  // ---------- browser push ----------
  app.get("/api/push/key", async () => ({ publicKey: getVapid().publicKey }));
  app.get("/api/push/subscriptions", async () => listSubscriptions());
  app.post<{ Body: { subscription: SubscriptionInput; label?: string } }>("/api/push/subscribe", async (req, reply) => {
    try {
      const id = saveSubscription(req.body?.subscription, req.body?.label, String(req.headers["user-agent"] ?? ""));
      reply.status(201);
      return { id };
    } catch (e: any) {
      throw bad(e.message);
    }
  });
  app.delete<{ Params: { id: string } }>("/api/push/subscriptions/:id", async (req) => {
    deleteSubscription(Number(req.params.id));
    return { ok: true };
  });
  app.post("/api/push/test", async () => {
    try {
      return await sendPush({
        title: "WebWatch is connected",
        body: "Browser notifications are working on this device.",
        url: "/notifications",
        tag: "ww-test",
      });
    } catch (e: any) {
      throw bad(e.message);
    }
  });

  // ---------- settings / backup ----------
  app.get("/api/settings", async () => getSettings());
  app.put<{ Body: Record<string, any> }>("/api/settings", async (req) => updateSettings(req.body ?? {}));

  app.get("/api/export", async (_req, reply) => {
    const d = db();
    reply.header("Content-Disposition", `attachment; filename="webwatch-config-${nowIso().slice(0, 10)}.json"`);
    return {
      app: "webwatch",
      version: VERSION,
      exportedAt: nowIso(),
      settings: getSettings(),
      sites: (d.prepare("SELECT name, url, adapter, config, interval_minutes, enabled, tags, auto_watch_new FROM sites").all() as Row[]).map((s) => ({
        ...s,
        config: parseJson(s.config, {}),
        enabled: !!s.enabled,
        auto_watch_new: !!s.auto_watch_new,
      })),
      channels: (d.prepare("SELECT id, name, type, config, enabled, digest_minutes FROM notification_channels").all() as Row[]).map((c) => ({
        ...c,
        config: parseJson(c.config, {}),
        enabled: !!c.enabled,
        // site_url: site ids differ between installs, so imports match the site by its address
        rules: (d.prepare(
          `SELECT r.site_id, s.url AS site_url, r.event_types, r.min_change_pct, r.keywords, r.tag
           FROM notification_rules r LEFT JOIN sites s ON s.id = r.site_id WHERE r.channel_id = ?`,
        ).all(c.id) as Row[]).map(
          (r) => ({ ...r, event_types: parseJson(r.event_types, null) }),
        ),
      })),
    };
  });

  app.post<{ Body: any }>("/api/import", async (req) => {
    const data = req.body as any;
    if (data?.app !== "webwatch") throw bad("This is not a WebWatch export file");
    const d = db();
    let sites = 0;
    let channels = 0;
    tx(d, () => {
      if (data.settings) updateSettings(data.settings);
      // Importing the same backup twice must not double every site (twice the requests and alerts).
      const have = new Set((d.prepare("SELECT url FROM sites").all() as Row[]).map((r) => r.url));
      const minInterval = getSettings().minIntervalMinutes;
      for (const s of data.sites ?? []) {
        let url: string;
        try {
          url = normaliseUrl(s.url);
        } catch {
          continue;
        }
        if (!adapters.some((a) => a.id === s.adapter) || have.has(url)) continue;
        have.add(url);
        // stagger first checks so a restored backup doesn't hit every store at once
        d.prepare(
          "INSERT INTO sites (name, url, adapter, config, interval_minutes, enabled, next_check_at, tags, auto_watch_new) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(s.name, url, s.adapter, JSON.stringify(s.config ?? {}), Math.max(minInterval, Number(s.interval_minutes) || 60), s.enabled ? 1 : 0,
          new Date(Date.now() + sites * 15_000).toISOString(), parseTags(s.tags).join(", "), s.auto_watch_new === false ? 0 : 1);
        sites++;
      }
      // Same type and settings = the same destination: importing it twice would send every alert twice.
      // Keys are sorted so a backup whose config lists the same settings in another order still matches.
      const channelKey = (type: string, config: unknown) => {
        const cfg = (config ?? {}) as Record<string, unknown>;
        return `${type} ${JSON.stringify(typeof cfg === "object" ? Object.fromEntries(Object.entries(cfg).sort(([a], [b]) => a.localeCompare(b))) : cfg)}`;
      };
      const siteIdByUrl = new Map((d.prepare("SELECT id, url FROM sites").all() as Row[]).map((r) => [r.url, r.id]));
      const haveChannels = new Set(
        (d.prepare("SELECT type, config FROM notification_channels").all() as Row[]).map((c) => channelKey(c.type, parseJson(c.config, {}))),
      );
      for (const c of data.channels ?? []) {
        if (!channelTypes.some((t) => t.id === c.type) || haveChannels.has(channelKey(c.type, c.config))) continue;
        haveChannels.add(channelKey(c.type, c.config));
        const r = d.prepare("INSERT INTO notification_channels (name, type, config, enabled, digest_minutes) VALUES (?, ?, ?, ?, ?)").run(
          c.name, c.type, JSON.stringify(c.config ?? {}), c.enabled ? 1 : 0, Number(c.digest_minutes) || 0);
        const channelId = Number(r.lastInsertRowid);
        let skipped = 0;
        let kept = 0;
        for (const rule of c.rules ?? []) {
          // A rule for one site must stay a rule for that site, never become "all sites".
          let siteId: number | null = null;
          if (rule.site_id != null) {
            let url: string | undefined;
            try {
              url = rule.site_url ? normaliseUrl(rule.site_url) : undefined;
            } catch {
              /* unusable address: skipped below */
            }
            siteId = (url && siteIdByUrl.get(url)) ?? null;
            if (siteId == null) {
              skipped++;
              continue;
            }
          }
          d.prepare("INSERT INTO notification_rules (channel_id, site_id, event_types, min_change_pct, keywords, tag) VALUES (?, ?, ?, ?, ?, ?)").run(
            channelId, siteId, rule.event_types ? JSON.stringify(rule.event_types) : null, rule.min_change_pct ?? null, rule.keywords ?? null,
            rule.tag ?? null);
          kept++;
        }
        // Like deleting sites: a channel without rules gets every alert, so turn it off instead.
        if (skipped && !kept) {
          d.prepare("UPDATE notification_channels SET enabled = 0, last_error = ? WHERE id = ?").run(
            "Turned off: its rules were for sites that aren't in this install. Add a rule or turn it back on.", channelId);
        }
        channels++;
      }
    });
    return { ok: true, sites, channels };
  });
}
