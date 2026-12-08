import { describe, expect, it } from "vitest";
import { openDb, setDb } from "../src/db/index.js";
import { buildApp } from "../src/app.js";
import { openBindError, PUBLIC_PATHS } from "../src/auth.js";

describe("startup guard", () => {
  it("refuses to listen beyond localhost without a password", () => {
    expect(openBindError("0.0.0.0", "", false)).toMatch(/WEBWATCH_PASSWORD/);
    expect(openBindError("192.168.1.5", "", false)).not.toBeNull();
  });
  it("allows localhost, a password, or an explicit opt-out", () => {
    expect(openBindError("127.0.0.1", "", false)).toBeNull();
    expect(openBindError("localhost", "", false)).toBeNull();
    expect(openBindError("0.0.0.0", "pw", false)).toBeNull();
    expect(openBindError("0.0.0.0", "", true)).toBeNull();
  });
});

describe("health check", () => {
  it("is public and answers while the database works", async () => {
    expect(PUBLIC_PATHS.has("/healthz")).toBe(true);
    setDb(openDb(":memory:"));
    const app = await buildApp();
    const res = await app.inject({ url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });
  it("reports 503 when the database is unusable", async () => {
    const db = openDb(":memory:");
    setDb(db);
    const app = await buildApp();
    db.close();
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(503);
    await app.close();
  });
});
