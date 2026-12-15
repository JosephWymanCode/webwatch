import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { LOCKOUT_MS, MAX_FAILURES, passwordFrom, registerAuth, registerHostCheck, trustHops } from "../src/auth.js";

const basic = (user: string, pass: string) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");

function makeApp(clock: { t: number }, hops = 0) {
  const app = Fastify({ trustProxy: trustHops(hops) });
  registerAuth(app, "s3cret:with colon", () => clock.t);
  app.get("/api/x", async () => ({ ok: true }));
  app.get("/manifest.webmanifest", async () => ({ name: "WebWatch" }));
  return app;
}

describe("passwordFrom", () => {
  it("takes everything after the first colon", () => {
    expect(passwordFrom(basic("me", "a:b"))).toBe("a:b");
    expect(passwordFrom(basic("", "pw"))).toBe("pw");
    expect(passwordFrom(undefined)).toBeNull();
    expect(passwordFrom("Bearer x")).toBeNull();
  });
});

describe("dashboard password", () => {
  it("accepts the right password with any username and rejects others", async () => {
    const app = makeApp({ t: 0 });
    expect((await app.inject({ url: "/api/x" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/x", headers: { authorization: basic("x", "nope") } })).statusCode).toBe(401);
    const ok = await app.inject({ url: "/api/x", headers: { authorization: basic("anyone", "s3cret:with colon") } });
    expect(ok.statusCode).toBe(200);
  });

  it("serves the app manifest without a password, but only that exact path", async () => {
    const app = makeApp({ t: 0 });
    expect((await app.inject({ url: "/manifest.webmanifest" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/manifest.webmanifest/../api/x" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/manifest.webmanifest?x=1" })).statusCode).toBe(401);
  });

  it("locks an address out after too many wrong passwords, then lets it back in", async () => {
    const clock = { t: 1_000 };
    const app = makeApp(clock);
    const wrong = () => app.inject({ url: "/api/x", headers: { authorization: basic("", "guess") } });
    const right = () => app.inject({ url: "/api/x", headers: { authorization: basic("", "s3cret:with colon") } });

    // Requests without credentials (the browser's first try) don't count.
    for (let i = 0; i < 20; i++) await app.inject({ url: "/api/x" });
    for (let i = 0; i < MAX_FAILURES; i++) expect((await wrong()).statusCode).toBe(401);

    const locked = await right();
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);

    clock.t += LOCKOUT_MS;
    expect((await right()).statusCode).toBe(200);
  });

  it("behind a proxy, counts failures per real client, not per proxy", async () => {
    const app = makeApp({ t: 0 }, 1);
    const from = (ip: string, pass: string) =>
      app.inject({ url: "/api/x", remoteAddress: "172.18.0.2", headers: { "x-forwarded-for": `10.9.9.9, ${ip}`, authorization: basic("", pass) } });
    for (let i = 0; i < MAX_FAILURES; i++) await from("203.0.113.9", "guess");
    expect((await from("203.0.113.9", "s3cret:with colon")).statusCode).toBe(429);
    expect((await from("198.51.100.4", "s3cret:with colon")).statusCode).toBe(200);
  });
});

describe("no password on localhost", () => {
  it("refuses other host names, so a DNS-rebinding page can't read the API", async () => {
    const app = Fastify();
    registerHostCheck(app);
    app.get("/api/x", async () => ({ ok: true }));
    const status = (host: string) => app.inject({ url: "/api/x", headers: { host } }).then((r) => r.statusCode);
    expect(await status("localhost:8000")).toBe(200);
    expect(await status("127.0.0.1:8000")).toBe(200);
    expect(await status("[::1]:8000")).toBe(200);
    expect(await status("evil.example:8000")).toBe(403);
    expect(await status("localhost.evil.example")).toBe(403);
  });

});

describe("ipv6 lockout", () => {
  it("counts IPv6 failures per /64, so rotating the last 64 bits doesn't reset the limit", async () => {
    const clock = { t: 0 };
    const app = makeApp(clock);
    const bad = { authorization: basic("x", "nope") };
    for (let i = 0; i < MAX_FAILURES; i++) {
      await app.inject({ url: "/api/x", headers: bad, remoteAddress: `2001:db8:1:2::${i + 1}` });
    }
    const r = await app.inject({ url: "/api/x", headers: bad, remoteAddress: "2001:db8:1:2:aaaa::9" });
    expect(r.statusCode).toBe(429);
  });
});
