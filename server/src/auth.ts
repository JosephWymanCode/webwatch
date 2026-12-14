/**
 * Dashboard password (HTTP Basic auth; any username), safe to put on the public internet behind HTTPS:
 * - the password is compared in constant time, so response timing can't leak it;
 * - an address that sends too many wrong passwords is locked out for a while (429), so it can't be guessed.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

export const MAX_FAILURES = 10;
export const LOCKOUT_MS = 15 * 60_000;

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * Served without a password. Browsers fetch the app manifest and its icons without credentials, and "Add to Home
 * Screen" (which iPhone push needs) fails if they're refused. None of them hold user data.
 */
export const PUBLIC_PATHS = new Set(["/manifest.webmanifest", "/icon-256.png", "/favicon.svg", "/healthz"]);

/** The password part of a Basic Authorization header, or null when there isn't one. */
export function passwordFrom(header: string | undefined): string | null {
  if (!header?.startsWith("Basic ")) return null;
  const decoded = Buffer.from(header.slice(6), "base64").toString();
  const i = decoded.indexOf(":");
  return i < 0 ? null : decoded.slice(i + 1);
}

/**
 * Trust only the nearest `hops` proxies (e.g. 1 = Caddy). The client address is then the X-Forwarded-For entry that
 * our own proxy appended; anything a client wrote further left is ignored.
 */
export function trustHops(hops: number): false | ((addr: string, i: number) => boolean) {
  return hops > 0 ? (_addr, i) => i < hops : false;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export const isLoopback = (host: string) => LOOPBACK.has(host.toLowerCase());

/**
 * Why WebWatch must not start, or null. Listening beyond localhost with no password would hand the dashboard (and
 * the notification channels' secrets) to anyone who can reach the port, so it is refused unless explicitly allowed.
 */
export function openBindError(host: string, password: string, allowNoPassword: boolean): string | null {
  if (password || allowNoPassword || isLoopback(host)) return null;
  return (
    `WebWatch is set to listen on ${host} with no password, so anyone who can reach it could use it. ` +
    "Set WEBWATCH_PASSWORD, or set WEBWATCH_ALLOW_NO_PASSWORD=1 if only you can reach this port."
  );
}

/**
 * Without a password on localhost, refuse requests addressed to any other host name. This blocks DNS rebinding:
 * a web page whose domain is switched to 127.0.0.1 could otherwise read the API (and channel secrets).
 */
export function registerHostCheck(app: FastifyInstance) {
  app.addHook("onRequest", async (req, reply) => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!isLoopback(host)) return reply.status(403).send("Open WebWatch at http://localhost, or set WEBWATCH_PASSWORD.");
  });
}

export function registerAuth(app: FastifyInstance, password: string, now: () => number = Date.now) {
  const want = digest(password);
  /** Wrong-password counts per client address; the window starts at the first failure. */
  const failures = new Map<string, { count: number; since: number }>();

  // One IPv6 connection usually owns a whole /64, so count failures per /64, not per address.
  const keyOf = (ip: string) => (ip.includes(":") ? ip.toLowerCase().split(":").slice(0, 4).join(":") : ip);

  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "GET" && PUBLIC_PATHS.has(req.url)) return;
    const t = now();
    const key = keyOf(req.ip);
    let f = failures.get(key);
    if (f && t - f.since >= LOCKOUT_MS) {
      failures.delete(key);
      f = undefined;
    }
    if (f && f.count >= MAX_FAILURES) {
      const wait = Math.ceil((f.since + LOCKOUT_MS - t) / 1000);
      return reply.header("Retry-After", String(wait)).status(429).send("Too many wrong passwords. Try again later.");
    }
    const given = passwordFrom(req.headers.authorization);
    if (given !== null && timingSafeEqual(digest(given), want)) {
      failures.delete(key);
      return;
    }
    // A request without credentials is just the browser asking which login to show; only wrong passwords count.
    if (given !== null) {
      if (f) f.count++;
      else {
        if (failures.size >= 10_000) {
          for (const [k, v] of failures) if (t - v.since >= LOCKOUT_MS) failures.delete(k);
          // Never clear live lockouts to make room: that would let a flood of addresses erase them.
          if (failures.size >= 10_000) return reply.header("Retry-After", "60").status(429).send("Too many wrong passwords. Try again later.");
        }
        failures.set(key, { count: 1, since: t });
      }
    }
    return reply.header("WWW-Authenticate", 'Basic realm="WebWatch"').status(401).send("Authentication required");
  });
}
