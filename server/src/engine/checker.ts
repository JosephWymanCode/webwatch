import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getDb, nowIso, parseJson, Row, tx } from "../db/index.js";
import { getAdapter, liveContext, AdapterContext } from "../adapters/index.js";
import { scopeOf, type ScanHints } from "../adapters/types.js";
import { diffProducts, KnownProduct, KnownVariant, DetectedEvent } from "../diff/products.js";
import { textDiff } from "../diff/text.js";
import { paths } from "../config.js";
import { getSettings } from "../settings.js";
import { browserAvailable, renderPage } from "../fetch/browser.js";
import { dispatch } from "../notify/dispatcher.js";
import { getSite, nextCheckAt } from "./sites.js";
import { log } from "../log.js";
import type { ProductSnapshot, ScanResult, SiteRow } from "../types.js";

export interface CheckOutcome {
  status: "ok" | "error";
  error?: string;
  items: number;
  changes: number;
  eventIds: number[];
  warnings: string[];
}

const running = new Set<number>();
export const isRunning = (siteId: number) => running.has(siteId);

/**
 * Bulk watch/unwatch actions the user took while the first check was still loading products.
 * Each is replayed on products that arrive later, so "Watch none" then ticking a few still means
 * "only these" once the whole store has loaded.
 */
const baselineActions = new Map<number, ((newIds: number[]) => void)[]>();

/** Remember a bulk action for products still to come; no-op unless the site's first check is running. */
export function replayForLaterProducts(siteId: number, apply: (newIds: number[]) => void) {
  if (!running.has(siteId) || getSite(siteId)?.baseline_done) return;
  const list = baselineActions.get(siteId) ?? [];
  list.push(apply);
  baselineActions.set(siteId, list);
}

function replayBaselineActions(siteId: number, newIds: number[]) {
  if (!newIds.length) return;
  for (const apply of baselineActions.get(siteId) ?? []) apply(newIds);
}

/** Minutes to wait after `errors` consecutive failures: interval × 2^(errors-1), capped at 24 h. */
export function backoffMinutes(interval: number, errors: number): number {
  if (errors <= 1) return interval;
  return Math.min(1440, interval * 2 ** Math.min(errors - 1, 10));
}
const formatWait = (m: number) => (m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`);

const b = (v: boolean | null | undefined) => (v == null ? null : v ? 1 : 0);
const fromB = (v: unknown) => (v == null ? null : !!v);

function saveSnapshot(siteId: number, buf: Buffer, label: string): string {
  const dir = path.join(paths.snapshots, `site-${siteId}`);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.jpg`;
  fs.writeFileSync(path.join(dir, name), buf);
  return `site-${siteId}/${name}`;
}

function insertEvent(siteId: number, productId: number | null, e: DetectedEvent, at: string, snapshot?: string): number {
  const r = getDb()
    .prepare(
      `INSERT INTO change_events (site_id, product_id, type, title, old_value, new_value, details, snapshot, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(siteId, productId, e.type, e.title, e.oldValue ?? null, e.newValue ?? null, JSON.stringify(e.details ?? {}), snapshot ?? null, at);
  return Number(r.lastInsertRowid);
}

/** Persist a product scan and return the new event ids. */
/**
 * What a check covers: the address plus the chosen categories. When this changes between checks the user changed
 * the tracked categories, and that check must not report products entering or leaving as new / removed.
 */
export function scopeSignature(site: Pick<SiteRow, "adapter" | "url" | "config">): string {
  const scope = scopeOf(site.config);
  let where = site.url;
  try {
    if (scope) where = new URL(site.url).origin; // explicit categories: the page the user pasted no longer matters
  } catch {
    /* keep the raw url */
  }
  return JSON.stringify({ adapter: site.adapter, where, categories: scope ? scope.map((c) => c.id).sort() : null, category: site.config?.category ?? null });
}

export function applyProductScan(
  site: SiteRow,
  scan: ScanResult,
  at = nowIso(),
  opts: { scopeChanged?: boolean } = {},
): { eventIds: number[]; newProductIds: Map<number, ProductSnapshot> } {
  const db = getDb();
  return tx(db, () => {
    const knownRows = db.prepare("SELECT * FROM products WHERE site_id = ?").all(site.id) as Row[];
    const variantRows = db
      .prepare("SELECT v.* FROM variants v JOIN products p ON p.id = v.product_id WHERE p.site_id = ?")
      .all(site.id) as Row[];
    const variantsByProduct = new Map<number, KnownVariant[]>();
    for (const v of variantRows) {
      const list = variantsByProduct.get(v.product_id) ?? [];
      list.push({
        id: v.id,
        externalId: v.external_id,
        title: v.title,
        price: v.price,
        available: fromB(v.available),
        quantity: v.quantity,
        removedAt: v.removed_at,
        missingCount: v.missing_count,
      });
      variantsByProduct.set(v.product_id, list);
    }
    const known: KnownProduct[] = knownRows.map((r) => ({
      id: r.id,
      externalId: r.external_id,
      title: r.title,
      price: r.price,
      available: fromB(r.available),
      quantity: r.quantity,
      variants: variantsByProduct.get(r.id) ?? [],
      removedAt: r.removed_at,
      missingCount: r.missing_count,
      watched: r.watched == null ? true : !!r.watched,
      outOfScope: !!r.out_of_scope_at,
    }));
    const idByExt = new Map(known.map((k) => [k.externalId, k]));
    const diff = diffProducts(known, scan.products, { complete: scan.complete, baseline: !site.baseline_done, scopeChanged: opts.scopeChanged });

    const insertProduct = db.prepare(
      `INSERT INTO products (site_id, external_id, title, url, image, currency, price, compare_at_price, available, quantity, variants,
         first_seen_at, last_seen_at, watched, product_type, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateProduct = db.prepare(
      `UPDATE products SET title = ?, url = ?, image = ?, currency = ?, price = ?, compare_at_price = ?, available = ?, quantity = ?,
         variants = ?, last_seen_at = ?, removed_at = NULL, out_of_scope_at = NULL, missing_count = 0, product_type = ?, tags = ? WHERE id = ?`,
    );
    const insertState = db.prepare("INSERT INTO product_states (product_id, at, price, available, quantity) VALUES (?, ?, ?, ?, ?)");

    const newProductIds = new Map<number, ProductSnapshot>();
    // Baseline: everything starts watched (the user then picks). Later: follow the site's auto-watch setting.
    // Picked in the visual picker: during the baseline only those start watched.
    const watchOnly = !site.baseline_done && Array.isArray(site.config?.watchOnly) ? new Set(site.config.watchOnly.map(String)) : null;
    const watchNew = !site.baseline_done || site.auto_watch_new ? 1 : 0;
    for (const p of scan.products) {
      const k = idByExt.get(p.externalId);
      const variants = p.variants ? JSON.stringify(p.variants) : null;
      const tags = p.tags?.length ? p.tags.join(", ") : null;
      if (!k) {
        const r = insertProduct.run(site.id, p.externalId, p.title, p.url ?? null, p.image ?? null, p.currency ?? null, p.price,
          p.compareAtPrice ?? null, b(p.available), p.quantity, variants, at, at, watchOnly ? (watchOnly.has(p.externalId) ? 1 : 0) : watchNew, p.productType ?? null, tags);
        const id = Number(r.lastInsertRowid);
        idByExt.set(p.externalId, { id } as KnownProduct);
        insertState.run(id, at, p.price, b(p.available), p.quantity);
        newProductIds.set(id, p);
      } else {
        updateProduct.run(p.title, p.url ?? null, p.image ?? null, p.currency ?? null, p.price, p.compareAtPrice ?? null,
          b(p.available), p.quantity, variants, at, p.productType ?? null, tags, k.id);
        // Only record history when something changed — keeps the table small.
        if (k.price !== p.price || k.available !== p.available || k.quantity !== p.quantity || k.removedAt) {
          insertState.run(k.id, at, p.price, b(p.available), p.quantity);
        }
      }
    }
    const markMissing = db.prepare("UPDATE products SET missing_count = ? WHERE id = ?");
    for (const [ext, count] of diff.missing) markMissing.run(count, idByExt.get(ext)!.id);
    const markRemoved = db.prepare("UPDATE products SET removed_at = ?, missing_count = missing_count + 1 WHERE id = ?");
    for (const ext of diff.removed) markRemoved.run(at, idByExt.get(ext)!.id);
    // Outside the newly chosen categories: set aside quietly (hidden from active and removed lists, history kept).
    const markOutOfScope = db.prepare("UPDATE products SET removed_at = ?, out_of_scope_at = ?, missing_count = 0 WHERE id = ?");
    for (const ext of diff.outOfScope) markOutOfScope.run(at, at, idByExt.get(ext)!.id);

    // ---- variants: upsert, history, missing/removed ----
    const insertVariant = db.prepare(
      `INSERT INTO variants (product_id, external_id, title, sku, price, compare_at_price, available, quantity, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateVariant = db.prepare(
      `UPDATE variants SET title = ?, sku = ?, price = ?, compare_at_price = ?, available = ?, quantity = ?, last_seen_at = ?,
         removed_at = NULL, missing_count = 0 WHERE id = ?`,
    );
    const insertVState = db.prepare("INSERT INTO variant_states (variant_id, at, price, available, quantity) VALUES (?, ?, ?, ?, ?)");
    for (const p of scan.products) {
      if (!p.variants?.length) continue;
      const productId = idByExt.get(p.externalId)!.id;
      const knownVariants = new Map((variantsByProduct.get(productId) ?? []).map((v) => [v.externalId, v]));
      for (const v of p.variants) {
        const kv = knownVariants.get(v.id);
        if (!kv) {
          const r = insertVariant.run(productId, v.id, v.title, v.sku ?? null, v.price, v.compareAtPrice ?? null, b(v.available), v.quantity, at, at);
          insertVState.run(Number(r.lastInsertRowid), at, v.price, b(v.available), v.quantity);
        } else {
          updateVariant.run(v.title, v.sku ?? null, v.price, v.compareAtPrice ?? null, b(v.available), v.quantity, at, kv.id);
          if (kv.price !== v.price || kv.available !== v.available || kv.quantity !== v.quantity || kv.removedAt) {
            insertVState.run(kv.id, at, v.price, b(v.available), v.quantity);
          }
        }
      }
    }
    const variantId = (productExt: string, variantExt: string) =>
      (variantsByProduct.get(idByExt.get(productExt)!.id) ?? []).find((v) => v.externalId === variantExt)?.id;
    const markVMissing = db.prepare("UPDATE variants SET missing_count = ? WHERE id = ?");
    for (const [pExt, m] of diff.variantMissing) for (const [vExt, count] of m) {
      const id = variantId(pExt, vExt);
      if (id) markVMissing.run(count, id);
    }
    const markVRemoved = db.prepare("UPDATE variants SET removed_at = ?, missing_count = missing_count + 1 WHERE id = ?");
    for (const [pExt, list] of diff.variantRemoved) for (const vExt of list) {
      const id = variantId(pExt, vExt);
      if (id) markVRemoved.run(at, id);
    }

    // Until the first check completes there's nothing to compare against (it may arrive in several batches).
    const events = site.baseline_done ? diff.events : [];
    const eventIds = events.map((e) => insertEvent(site.id, idByExt.get(e.externalId)?.id ?? null, e, at));
    return { eventIds, newProductIds };
  });
}

/** Persist a page/region scan; returns the PAGE_CHANGED event id if it changed. */
export function applyPageScan(site: SiteRow, page: NonNullable<ScanResult["page"]>, at = nowIso()): number[] {
  const db = getDb();
  const hash = crypto.createHash("sha256").update(page.text).digest("hex");
  const last = db.prepare("SELECT * FROM page_states WHERE site_id = ? ORDER BY id DESC LIMIT 1").get(site.id) as Row | undefined;
  if (last && last.hash === hash) return [];
  const snapshot = page.screenshot ? saveSnapshot(site.id, page.screenshot, "page") : undefined;
  return tx(db, () => {
    db.prepare("INSERT INTO page_states (site_id, at, hash, text) VALUES (?, ?, ?, ?)").run(site.id, at, hash, page.text);
    if (!last) return [];
    const d = textDiff(last.text, page.text);
    const prevSnap = db
      .prepare("SELECT snapshot FROM change_events WHERE site_id = ? AND type = 'PAGE_CHANGED' AND snapshot IS NOT NULL ORDER BY id DESC LIMIT 1")
      .get(site.id) as Row | undefined;
    return [
      insertEvent(site.id, null, {
        externalId: "",
        type: "PAGE_CHANGED",
        title: site.name,
        details: { added: d.added, removed: d.removed, diff: d.lines, previousSnapshot: prevSnap?.snapshot ?? last.snapshot ?? null },
      }, at, snapshot),
    ];
  });
}

async function screenshotNewProducts(site: SiteRow, newProducts: Map<number, ProductSnapshot>, eventIds: number[]) {
  if (!getSettings().screenshotNewProducts || !newProducts.size || !eventIds.length || !(await browserAvailable())) return;
  const db = getDb();
  // This check's events were inserted together, so "id >= the first one" avoids a huge IN list.
  const firstId = eventIds.reduce((m, id) => Math.min(m, id), Infinity);
  let n = 0;
  for (const [productId, p] of newProducts) {
    if (!p.url || n++ >= 5) break;
    const ev = db
      .prepare("SELECT id FROM change_events WHERE product_id = ? AND type = 'NEW' AND id >= ?")
      .get(productId, firstId) as Row | undefined;
    if (!ev) continue;
    try {
      const { screenshot } = await renderPage(p.url, { screenshot: "page" });
      if (screenshot) {
        db.prepare("UPDATE change_events SET snapshot = ? WHERE id = ?").run(saveSnapshot(site.id, screenshot, `p${productId}`), ev.id);
      }
    } catch (e: any) {
      log.warn(`Screenshot of ${p.url} failed: ${e?.message ?? e}`);
    }
  }
}

/** Tell adapters which products are watched (only when the user has narrowed it down). */
function scanHints(siteId: number): ScanHints {
  const unwatched = (getDb().prepare("SELECT COUNT(*) c FROM products WHERE site_id = ? AND watched = 0").get(siteId) as Row).c;
  if (!unwatched) return {};
  const rows = getDb().prepare("SELECT external_id FROM products WHERE site_id = ? AND watched = 1").all(siteId) as Row[];
  return { watchedIds: new Set(rows.map((r) => r.external_id)) };
}

export async function runCheck(siteId: number, ctx: AdapterContext = liveContext(), opts: { notify?: boolean } = {}): Promise<CheckOutcome> {
  const site = getSite(siteId);
  if (!site) throw new Error(`Site ${siteId} not found`);
  if (running.has(siteId)) return { status: "error", error: "A check is already running", items: 0, changes: 0, eventIds: [], warnings: [] };
  running.add(siteId);
  const db = getDb();
  const started = nowIso();
  const run = db.prepare("INSERT INTO check_runs (site_id, started_at) VALUES (?, ?)").run(siteId, started);
  const runId = Number(run.lastInsertRowid);
  try {
    const adapter = getAdapter(site.adapter);
    const scope = scopeSignature(site);
    const scopeChanged = !!site.baseline_done && site.scanned_scope != null && site.scanned_scope !== scope;
    const hints = scanHints(siteId);
    if (!site.baseline_done) {
      // First check: save products as they are read, so the user can start choosing while big stores load.
      hints.onProducts = (batch) => {
        try {
          const res = applyProductScan(getSite(siteId) ?? site, { products: batch, complete: false });
          replayBaselineActions(siteId, [...res.newProductIds.keys()]);
        } catch (e: any) {
          log.warn(`Saving early products for "${site.name}" failed: ${e?.message ?? e}`);
        }
      };
    }
    const scan = await adapter.scan(site.url, site.config, ctx, hints);
    let eventIds: number[] = [];
    if (scan.page) {
      eventIds = applyPageScan(site, scan.page);
    } else {
      const active = (db.prepare("SELECT COUNT(*) c FROM products WHERE site_id = ? AND removed_at IS NULL").get(siteId) as Row).c;
      if (scan.products.length === 0 && active > 0) {
        throw new Error("No products found this time — the store may be blocking requests or its layout changed. Nothing was marked removed.");
      }
      const res = applyProductScan(site, scan, nowIso(), { scopeChanged });
      if (!site.baseline_done) replayBaselineActions(siteId, [...res.newProductIds.keys()]);
      eventIds = res.eventIds;
      await screenshotNewProducts(site, res.newProductIds, eventIds);
    }
    const finished = nowIso();
    db.prepare(
      "UPDATE sites SET last_checked_at = ?, next_check_at = ?, last_status = 'ok', last_error = ?, baseline_done = 1, error_count = 0, scanned_scope = ? WHERE id = ?",
    ).run(finished, nextCheckAt(site.interval_minutes), scan.warnings?.length ? scan.warnings.join(" ") : null, scope, siteId);
    db.prepare("UPDATE check_runs SET finished_at = ?, status = 'ok', item_count = ?, change_count = ? WHERE id = ?").run(
      finished, scan.page ? 1 : scan.products.length, eventIds.length, runId);
    if (eventIds.length && opts.notify !== false) await dispatch(eventIds);
    log.info(`Checked "${site.name}": ${scan.page ? "page" : `${scan.products.length} products`}, ${eventIds.length} change(s)`);
    return { status: "ok", items: scan.page ? 1 : scan.products.length, changes: eventIds.length, eventIds, warnings: scan.warnings ?? [] };
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    const finished = nowIso();
    // Back off on repeated failures (blocked, down, layout changed): interval × 2ⁿ, at most a day.
    const errors = (Number((db.prepare("SELECT error_count FROM sites WHERE id = ?").get(siteId) as Row)?.error_count) || 0) + 1;
    const wait = backoffMinutes(site.interval_minutes, errors);
    db.prepare("UPDATE sites SET last_checked_at = ?, next_check_at = ?, last_status = 'error', last_error = ?, error_count = ? WHERE id = ?").run(
      finished, nextCheckAt(wait), errors > 1 ? `${msg} (failed ${errors} times in a row; next try in ${formatWait(wait)})` : msg, errors, siteId);
    db.prepare("UPDATE check_runs SET finished_at = ?, status = 'error', error = ? WHERE id = ?").run(finished, msg, runId);
    log.warn(`Check of "${site.name}" failed: ${msg}`);
    return { status: "error", error: msg, items: 0, changes: 0, eventIds: [], warnings: [] };
  } finally {
    running.delete(siteId);
    baselineActions.delete(siteId);
  }
}
