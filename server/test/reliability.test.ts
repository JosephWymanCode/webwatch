/** Scheduler fairness, scan memory, alert retries and settings limits. */
import http from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, openDb, Row, setDb } from "../src/db/index.js";
import { getSettings, updateSettings } from "../src/settings.js";
import { isRunning } from "../src/engine/checker.js";
import { tick } from "../src/engine/scheduler.js";
import { liveContext } from "../src/adapters/index.js";
import { dispatch, flushDigests } from "../src/notify/dispatcher.js";

let server: http.Server;
let base = "";
let pageHits = 0;
let hookFailures = 0;
const hooks: unknown[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/page") {
      pageHits++;
      return res.end("<p>hi</p>");
    }
    if (req.url === "/hook") {
      if (hookFailures-- > 0) {
        res.statusCode = 503;
        return res.end("down");
      }
      hooks.push(req.url);
      return res.end("ok");
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setDb(openDb(":memory:"));
  updateSettings({ requestDelayMs: 0, respectRobots: false });
});
afterAll(() => server.close());

describe("scheduler", () => {
  it("a store with many due sites doesn't hide the other stores", () => {
    const add = getDb().prepare("INSERT INTO sites (name, url, adapter, config, enabled, next_check_at) VALUES ('s', ?, 'page', '{}', 1, ?)");
    // 100 due sites on one store (older), then one site on another store
    for (let i = 0; i < 100; i++) add.run(`http://127.0.0.1:1/c${i}`, new Date(1000 + i).toISOString());
    const other = Number(add.run(`http://localhost:1/x`, new Date(5000).toISOString()).lastInsertRowid);
    void tick(); // starts checks synchronously
    expect(isRunning(1)).toBe(true);
    expect(isRunning(other)).toBe(true);
    getDb().prepare("UPDATE sites SET enabled = 0").run();
  });
});

describe("scan memory", () => {
  it("a check uses a pre-filled page once and keeps no pages it downloads", async () => {
    const cache = { html: new Map([[`${base}/page`, "<p>preview</p>"]]), json: new Map() };
    const ctx = liveContext({ cache });
    expect((await ctx.getHtml(`${base}/page`)).html).toBe("<p>preview</p>");
    expect(pageHits).toBe(0);
    expect((await ctx.getHtml(`${base}/page`)).html).toBe("<p>hi</p>");
    expect(cache.html.size).toBe(0);
  });
});

describe("instant alerts", () => {
  it("are kept and retried when sending fails, instead of being lost", async () => {
    const d = getDb();
    const site = Number(d.prepare("INSERT INTO sites (name, url, adapter, config, enabled) VALUES ('n', 'x', 'page', '{}', 0)").run().lastInsertRowid);
    const ev = Number(
      d.prepare("INSERT INTO change_events (site_id, type, title, details, at) VALUES (?, 'PAGE_CHANGED', 'n', '{}', ?)").run(site, new Date().toISOString())
        .lastInsertRowid,
    );
    d.prepare("INSERT INTO notification_channels (name, type, config) VALUES ('hook', 'webhook', ?)").run(JSON.stringify({ url: `${base}/hook` }));
    hookFailures = 1;
    await dispatch([ev]);
    expect(hooks).toHaveLength(0);
    expect((d.prepare("SELECT COUNT(*) c FROM notification_queue").get() as Row).c).toBe(1);
    await flushDigests();
    expect(hooks).toHaveLength(1);
    expect((d.prepare("SELECT COUNT(*) c FROM notification_queue").get() as Row).c).toBe(0);
  });
});

describe("big alert batches", () => {
  it("a digest with more events than SQLite allows in one query still sends and empties its queue", async () => {
    const d = getDb();
    const site = Number(d.prepare("INSERT INTO sites (name, url, adapter, config, enabled) VALUES ('big', 'big', 'page', '{}', 0)").run().lastInsertRowid);
    const ch = Number(
      d.prepare("INSERT INTO notification_channels (name, type, config, digest_minutes) VALUES ('digest', 'webhook', ?, 1)").run(JSON.stringify({ url: `${base}/hook` }))
        .lastInsertRowid,
    );
    const ev = d.prepare("INSERT INTO change_events (site_id, type, title, details, at) VALUES (?, 'PAGE_CHANGED', 'n', '{}', ?)");
    const q = d.prepare("INSERT INTO notification_queue (channel_id, event_id, queued_at) VALUES (?, ?, ?)");
    const old = new Date(Date.now() - 3600_000).toISOString();
    d.exec("BEGIN");
    for (let i = 0; i < 40_000; i++) q.run(ch, Number(ev.run(site, old).lastInsertRowid), old);
    d.exec("COMMIT");
    const before = hooks.length;
    await flushDigests();
    expect(hooks.length).toBe(before + 1);
    expect((d.prepare("SELECT COUNT(*) c FROM notification_queue WHERE channel_id = ?").get(ch) as Row).c).toBe(0);
  });
});

describe("settings", () => {
  it("never stores 0 where it would stop checks or delete all history", () => {
    const s = updateSettings({ maxConcurrentChecks: 0, retentionDays: 0, minIntervalMinutes: -5, requestDelayMs: 0 });
    expect(s).toMatchObject({ maxConcurrentChecks: 1, retentionDays: 1, minIntervalMinutes: 1, requestDelayMs: 0 });
    expect(getSettings().maxConcurrentChecks).toBe(1);
  });
});
