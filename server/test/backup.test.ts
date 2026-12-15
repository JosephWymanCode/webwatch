import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { openDb, setDb } from "../src/db/index.js";
import { backupDb } from "../src/engine/scheduler.js";
import { updateSettings, getSettings } from "../src/settings.js";

it("backs up a file database once a day, keeps the newest ones, and skips in-memory databases", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ww-backup-"));
  setDb(openDb(":memory:"));
  backupDb(path.join(dir, "b"), 2, "2026-01-01");
  expect(fs.existsSync(path.join(dir, "b"))).toBe(false);

  const db = openDb(path.join(dir, "live.db"));
  setDb(db);
  db.prepare("INSERT INTO settings (key, value) VALUES ('retentionDays', '30')").run();
  for (const d of ["2026-01-01", "2026-01-02", "2026-01-02", "2026-01-03"]) backupDb(path.join(dir, "b"), 2, d);
  expect(fs.readdirSync(path.join(dir, "b")).sort()).toEqual(["webwatch-2026-01-02.db", "webwatch-2026-01-03.db"]);
  // the copy opens and holds the data
  setDb(openDb(path.join(dir, "b", "webwatch-2026-01-03.db")));
  expect(getSettings().retentionDays).toBe(30);
});

it("caps absurd setting values", () => {
  setDb(openDb(":memory:"));
  const s = updateSettings({ retentionDays: 1e15, maxConcurrentChecks: 1e9 });
  expect(s.retentionDays).toBe(3650);
  expect(s.maxConcurrentChecks).toBe(16);
});

it("blocks cross-site POSTs but allows same-site ones", async () => {
  setDb(openDb(":memory:"));
  const { buildApp } = await import("../src/app.js");
  const app = await buildApp();
  const post = (site: string) => app.inject({ method: "POST", url: "/api/push/test", headers: { "sec-fetch-site": site } }).then((r) => r.statusCode);
  expect(await post("cross-site")).toBe(403);
  expect(await post("same-origin")).not.toBe(403);
  expect((await app.inject({ url: "/healthz", headers: { "sec-fetch-site": "cross-site" } })).statusCode).toBe(200);
});
