/**
 * End-to-end: a fake Shopify store on localhost changes between checks;
 * WebWatch must record the right events, history and notifications.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb, setDb, Row, getDb } from "../src/db/index.js";
import { updateSettings } from "../src/settings.js";
import { buildApp } from "../src/app.js";
import { paths } from "../src/config.js";
import { applyProductScan } from "../src/engine/checker.js";
import { getSite } from "../src/engine/sites.js";

process.env.WEBWATCH_QUIET = "1";

let store: any[] = [];
let pageHtml = "<main><h1>News</h1><p>Nothing yet</p></main>";
const hooks: any[] = [];
let server: http.Server;
let base = "";
let app: Awaited<ReturnType<typeof buildApp>>;

const product = (id: number, price: string, available = true) => ({
  id, title: `Product ${id}`, handle: `p${id}`, images: [{ src: `https://cdn.test/${id}.jpg` }],
  variants: [{ id: id * 10, title: "Default Title", price, available }],
});

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url?.startsWith("/products.json")) {
      const page = Number(new URL(req.url, "http://x").searchParams.get("page") ?? 1);
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ products: page === 1 ? store : [] }));
    }
    if (req.url === "/news") return res.end(pageHtml);
    if (req.url === "/hook" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        hooks.push(JSON.parse(body));
        res.end("ok");
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setDb(openDb(":memory:"));
  updateSettings({ requestDelayMs: 0 });
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  server.close();
});

const api = async (method: string, url: string, payload?: any) => {
  const r = await app.inject({ method: method as any, url, payload });
  return { status: r.statusCode, body: r.json() };
};
const waitIdle = async (id: number) => {
  for (let i = 0; i < 100; i++) {
    const { body } = await api("GET", `/api/sites/${id}`);
    if (!body.running && body.last_checked_at) return body;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("check never finished");
};
const eventTypes = (rows: Row[]) => rows.map((e) => `${e.type}:${e.title}`).sort();

describe("store monitoring flow", () => {
  let siteId: number;

  it("detects the Shopify adapter", async () => {
    store = [product(1, "10.00"), product(2, "20.00"), product(3, "30.00", false)];
    const { body } = await api("POST", "/api/sites/detect", { url: base });
    expect(body.adapter).toBe("shopify");
    expect(body.count).toBe(3);
  });

  it("baseline check stores products without events", async () => {
    await api("POST", "/api/channels", { name: "hook", type: "webhook", config: { url: `${base}/hook` } });
    const { status, body } = await api("POST", "/api/sites", { url: base, adapter: "shopify", name: "Fake store", config: { currency: "USD" } });
    expect(status).toBe(201);
    siteId = body.id;
    const site = await waitIdle(siteId);
    expect(site.last_status).toBe("ok");
    expect(site.counts.total).toBe(3);
    expect((await api("GET", "/api/events")).body).toEqual([]);
    expect(hooks).toHaveLength(0);
  });

  it("an unchanged store produces no events (no false positives)", async () => {
    const r = await api("POST", `/api/sites/${siteId}/check`);
    expect(r.body).toMatchObject({ status: "ok", changes: 0 });
  });

  it("detects new product, price drop, restock and notifies", async () => {
    store = [product(1, "8.00"), product(2, "20.00"), product(3, "30.00", true), product(4, "40.00")];
    const r = await api("POST", `/api/sites/${siteId}/check`);
    expect(r.body.changes).toBe(3);
    const events = (await api("GET", "/api/events")).body;
    expect(eventTypes(events)).toEqual(["BACK_IN_STOCK:Product 3", "NEW:Product 4", "PRICE_DROP:Product 1"]);
    expect(hooks).toHaveLength(1);
    expect(hooks[0].events.map((e: any) => e.type).sort()).toEqual(["BACK_IN_STOCK", "NEW", "PRICE_DROP"]);
    expect(hooks[0].events.find((e: any) => e.type === "PRICE_DROP").detail).toBe("$10.00 → $8.00 (-20%)");
  });

  it("marks removal only after two consecutive misses", async () => {
    store = store.filter((p) => p.id !== 2);
    expect((await api("POST", `/api/sites/${siteId}/check`)).body.changes).toBe(0);
    expect((await api("POST", `/api/sites/${siteId}/check`)).body.changes).toBe(1);
    const removed = (await api("GET", `/api/sites/${siteId}/products?filter=removed`)).body.items;
    expect(removed.map((p: any) => p.title)).toEqual(["Product 2"]);
  });

  it("refuses to wipe products when a scan suddenly returns nothing", async () => {
    const saved = store;
    store = [];
    const r = await api("POST", `/api/sites/${siteId}/check`);
    expect(r.body.status).toBe("error");
    store = saved;
    const active = (await api("GET", `/api/sites/${siteId}/products`)).body.items;
    expect(active).toHaveLength(3);
  });

  it("records price history for the product page", async () => {
    const p1 = (getDb().prepare("SELECT id FROM products WHERE external_id = '1'").get() as Row).id;
    const { body } = await api("GET", `/api/products/${p1}`);
    expect(body.history.map((h: any) => h.price)).toEqual([10, 8]);
    expect(body.priceStats).toEqual({ min: 8, max: 10, first: 10 });
  });

  it("respects notification rules", async () => {
    const ch = (await api("GET", "/api/channels")).body[0];
    await api("POST", `/api/channels/${ch.id}/rules`, { event_types: ["PRICE_DROP"], min_change_pct: 30 });
    hooks.length = 0;
    store = store.map((p) => (p.id === 1 ? product(1, "7.50") : p)); // -6% only
    await api("POST", `/api/sites/${siteId}/check`);
    expect(hooks).toHaveLength(0);
    store = store.map((p) => (p.id === 1 ? product(1, "3.00") : p)); // -60%
    await api("POST", `/api/sites/${siteId}/check`);
    expect(hooks).toHaveLength(1);
  });
});

describe("per-variant tracking", () => {
  const tee = (m: string, mAvail = true) => ({
    id: 50, title: "Tee", handle: "tee", images: [],
    variants: [
      { id: 501, title: "S", price: "30.00", available: true },
      { id: 502, title: "M", price: m, available: mAvail },
    ],
  });
  let siteId: number;

  it("tracks a non-cheapest variant's price and keeps per-variant history", async () => {
    store = [product(60, "5.00"), tee("40.00")];
    const { body } = await api("POST", "/api/sites", { url: `${base}/`, adapter: "shopify", name: "Variant store" });
    siteId = body.id;
    await waitIdle(siteId);
    store = [product(60, "5.00"), tee("35.00", false)];
    const r = await api("POST", `/api/sites/${siteId}/check`);
    expect(r.body.changes).toBe(2);
    const events = (await api("GET", `/api/events?site_id=${siteId}`)).body;
    expect(eventTypes(events)).toEqual(["OUT_OF_STOCK:Tee", "PRICE_DROP:Tee"]);
    const drop = events.find((e: any) => e.type === "PRICE_DROP");
    expect(drop.details.variants).toEqual([{ id: "502", title: "M", old: 40, new: 35, pct: -12.5 }]);

    const pid = (getDb().prepare("SELECT id FROM products WHERE external_id = '50'").get() as Row).id;
    const p = (await api("GET", `/api/products/${pid}`)).body;
    const m = p.variants.find((v: any) => v.title === "M");
    expect(m.history.map((h: any) => h.price)).toEqual([40, 35]);
    expect(m).toMatchObject({ low: 35, high: 40, available: false });
    expect(p.variants.find((v: any) => v.title === "S").history).toHaveLength(1);

    const list = (await api("GET", `/api/sites/${siteId}/products`)).body.items;
    expect(list.find((x: any) => x.title === "Tee")).toMatchObject({ price: 30, price_max: 35, variant_count: 2 });
  });
});

describe("choosing products to watch", () => {
  let siteId: number;
  const pick = (id: number) => (getDb().prepare("SELECT * FROM products WHERE site_id = ? AND external_id = ?").get(siteId, String(id)) as Row);

  it("everything is watched after the baseline; the chooser can narrow it down", async () => {
    store = [product(70, "10.00"), product(71, "20.00"), product(72, "30.00")];
    const { body } = await api("POST", "/api/sites", { url: `${base}/`, adapter: "shopify", name: "Chooser store" });
    siteId = body.id;
    await waitIdle(siteId);
    expect((await api("GET", `/api/sites/${siteId}/product-facets`)).body).toMatchObject({ total: 3, watched: 3 });

    // unwatch everything over $15 by filter, then re-watch one by id
    const r = await api("POST", `/api/sites/${siteId}/products/watch`, { watched: false, filter: { min_price: 15 } });
    expect(r.body.updated).toBe(2);
    await api("POST", `/api/sites/${siteId}/products/watch`, { watched: true, ids: [pick(72).id] });
    const watchedOnly = (await api("GET", `/api/sites/${siteId}/products?watched=1`)).body;
    expect(watchedOnly.items.map((p: any) => p.title).sort()).toEqual(["Product 70", "Product 72"]);
    expect(watchedOnly.total).toBe(2);
    // unwatching products never switches off "watch new products automatically"
    expect((await api("GET", `/api/sites/${siteId}`)).body.auto_watch_new).toBe(true);
  });

  it("picking only some products on the page keeps watching new products on", async () => {
    const { body } = await api("POST", "/api/sites", { url: `${base}/?picked`, adapter: "shopify", name: "Picked store", watch_only: ["70"] });
    await waitIdle(body.id);
    expect((await api("GET", `/api/sites/${body.id}`)).body.auto_watch_new).toBe(true);
    expect((await api("GET", `/api/sites/${body.id}/product-facets`)).body).toMatchObject({ watched: 1 });
    await api("DELETE", `/api/sites/${body.id}`);
  });

  it("unwatched products change silently; new products still alert", async () => {
    store = [product(70, "10.00"), product(71, "5.00", false), product(72, "30.00"), product(73, "40.00")];
    const r = await api("POST", `/api/sites/${siteId}/check`);
    const events = (await api("GET", `/api/events?site_id=${siteId}`)).body;
    expect(eventTypes(events)).toEqual(["NEW:Product 73"]);
    expect(r.body.changes).toBe(1);
    // history is still kept for the unwatched product
    const p71 = (await api("GET", `/api/products/${pick(71).id}`)).body;
    expect(p71.history.map((h: any) => h.price)).toEqual([20, 5]);
    expect(pick(73).watched).toBe(1); // auto-watch is on by default
  });

  it("with auto-watch off, new products alert but aren't watched", async () => {
    await api("PATCH", `/api/sites/${siteId}`, { auto_watch_new: false });
    store = [...store, product(74, "50.00")];
    await api("POST", `/api/sites/${siteId}/check`);
    expect(pick(74).watched).toBe(0);
    const events = (await api("GET", `/api/events?site_id=${siteId}&type=NEW`)).body;
    expect(events.map((e: any) => e.title)).toContain("Product 74");
  });

  it("pages through large product lists", async () => {
    const page = (await api("GET", `/api/sites/${siteId}/products?limit=2&offset=2&sort=price`)).body;
    expect(page.total).toBe(5);
    expect(page.items.map((p: any) => p.title)).toEqual(["Product 72", "Product 73"]);
  });
});

describe("page watch", () => {
  it("diffs page text", async () => {
    const { body } = await api("POST", "/api/sites", { url: `${base}/news`, adapter: "page", name: "News", config: { selector: "main" } });
    await waitIdle(body.id);
    pageHtml = "<main><h1>News</h1><p>Big sale starts Friday</p></main>";
    const r = await api("POST", `/api/sites/${body.id}/check`);
    expect(r.body.changes).toBe(1);
    const [ev] = (await api("GET", `/api/events?site_id=${body.id}`)).body;
    expect(ev.type).toBe("PAGE_CHANGED");
    expect(ev.details.diff.filter((l: any) => l.type !== "same").map((l: any) => `${l.type}:${l.text}`)).toEqual([
      "del:Nothing yet",
      "add:Big sale starts Friday",
    ]);
  });
});

describe("backup", () => {
  it("exports and re-imports configuration", async () => {
    const exp = (await api("GET", "/api/export")).body;
    expect(exp.sites).toHaveLength(4);
    // Same backup again: every site and channel already exists, so none is added twice. A new site gets at least the minimum interval.
    exp.sites.push({ ...exp.sites[0], url: `${base}/fresh`, interval_minutes: 0.1 });
    exp.channels.push({ ...exp.channels[0], config: { url: `${base}/other-hook` } });
    const imp = await api("POST", "/api/import", exp);
    expect(imp.body).toMatchObject({ ok: true, sites: 1, channels: 1 }); // only the new site and the new channel
    expect((getDb().prepare("SELECT COUNT(*) c FROM notification_channels WHERE config LIKE '%other-hook%'").get() as Row).c).toBe(1);
    const fresh = getDb().prepare("SELECT interval_minutes FROM sites WHERE url = ?").get(`${base}/fresh`) as Row;
    expect(fresh.interval_minutes).toBe(5);
    getDb().prepare("DELETE FROM sites WHERE url = ?").run(`${base}/fresh`);
    // The same settings listed in another key order are still the same channel.
    const reordered = { app: "webwatch", channels: [
      { name: "a", type: "webhook", config: { url: `${base}/order-hook`, method: "POST" } },
      { name: "b", type: "webhook", config: { method: "POST", url: `${base}/order-hook` } },
    ] };
    expect((await api("POST", "/api/import", reordered)).body).toMatchObject({ ok: true, channels: 1 });
    getDb().prepare("DELETE FROM notification_channels WHERE config LIKE '%order-hook%' OR config LIKE '%other-hook%'").run();
  });
});

describe("backup rules", () => {
  it("a rule for one site stays a rule for that site after import, and a rule for a missing site turns its channel off", async () => {
    const d = getDb();
    const siteUrl = `${base}/rule-site`;
    const siteId = Number(d.prepare("INSERT INTO sites (name, url, adapter, config, enabled) VALUES ('r', ?, 'page', '{}', 0)").run(siteUrl).lastInsertRowid);
    const ch = Number(d.prepare("INSERT INTO notification_channels (name, type, config) VALUES ('one', 'webhook', ?)").run(JSON.stringify({ url: `${base}/rule-hook` })).lastInsertRowid);
    d.prepare("INSERT INTO notification_rules (channel_id, site_id) VALUES (?, ?)").run(ch, siteId);
    const exp = (await api("GET", "/api/export")).body;
    const mine = exp.channels.find((c: any) => c.config.url === `${base}/rule-hook`);
    expect(mine.rules[0].site_url).toBe(siteUrl);
    d.prepare("DELETE FROM notification_channels WHERE id = ?").run(ch);

    const gone = { ...mine, config: { url: `${base}/gone-hook` }, rules: [{ ...mine.rules[0], site_url: `${base}/not-here` }] };
    expect((await api("POST", "/api/import", { app: "webwatch", channels: [mine, gone] })).body).toMatchObject({ channels: 2 });
    const rule = (url: string) =>
      d.prepare("SELECT c.enabled, r.site_id FROM notification_channels c LEFT JOIN notification_rules r ON r.channel_id = c.id WHERE c.config LIKE ?").get(`%${url}%`) as Row;
    expect(rule("/rule-hook")).toMatchObject({ enabled: 1, site_id: siteId });
    expect(rule("/gone-hook")).toMatchObject({ enabled: 0, site_id: null });
    d.prepare("DELETE FROM notification_channels WHERE config LIKE '%rule-hook%' OR config LIKE '%gone-hook%'").run();
    d.prepare("DELETE FROM sites WHERE id = ?").run(siteId);
  });
});

describe("deleting sites", () => {
  it("turns off a channel whose rules were only for the deleted site, instead of sending it everything", async () => {
    const d = getDb();
    const site = (n: string) =>
      Number(d.prepare("INSERT INTO sites (name, url, adapter, config, enabled) VALUES (?, ?, 'page', '{}', 0)").run(n, `${base}/${n}`).lastInsertRowid);
    const [gone, kept] = [site("gone"), site("kept")];
    const channel = async (siteIds: number[]) => {
      const { body } = await api("POST", "/api/channels", { type: "webhook", config: { url: `${base}/hook` } });
      for (const id of siteIds) await api("POST", `/api/channels/${body.id}/rules`, { site_id: id });
      return body.id as number;
    };
    const shots = path.join(paths.snapshots, `site-${gone}`);
    fs.mkdirSync(shots, { recursive: true });
    const onlyGone = await channel([gone]);
    const both = await channel([gone, kept]);
    await api("DELETE", `/api/sites/${gone}`);
    const enabled = (id: number) => (d.prepare("SELECT enabled FROM notification_channels WHERE id = ?").get(id) as Row).enabled;
    expect(enabled(onlyGone)).toBe(0);
    expect(fs.existsSync(shots)).toBe(false); // its screenshots go too
    expect(enabled(both)).toBe(1);
    await api("POST", "/api/sites/bulk-action", { ids: [kept], action: "delete" });
    expect(enabled(both)).toBe(0);
    for (const id of [onlyGone, both]) await api("DELETE", `/api/channels/${id}`);
  });
});

describe("picked products during the first check", () => {
  it("follows the saved choice in every batch, so a check that stops part-way doesn't watch everything", async () => {
    const d = getDb();
    const id = Number(
      d.prepare("INSERT INTO sites (name, url, adapter, config, enabled) VALUES ('p', ?, 'shopify', ?, 0)")
        .run(`${base}/?batches`, JSON.stringify({ watchOnly: ["70"] })).lastInsertRowid,
    );
    const snap = (n: number) => ({ externalId: String(n), title: `P${n}`, price: 1, available: true, quantity: null });
    applyProductScan(getSite(id)!, { products: [snap(70)], complete: false });
    await api("PATCH", `/api/sites/${id}`, { config: { maxPages: 3 } }); // editing settings meanwhile keeps the choice
    expect(getSite(id)!.config).toEqual({ maxPages: 3, watchOnly: ["70"] });
    applyProductScan(getSite(id)!, { products: [snap(71)], complete: false }); // a later batch, e.g. after a failed first try
    const watched = d.prepare("SELECT external_id, watched FROM products WHERE site_id = ? ORDER BY external_id").all(id);
    expect(watched).toEqual([{ external_id: "70", watched: 1 }, { external_id: "71", watched: 0 }]);
    d.prepare("DELETE FROM sites WHERE id = ?").run(id);
  });
});
