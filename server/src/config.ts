import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root (server/src or server/dist -> ../..). */
export const ROOT_DIR = path.resolve(here, "..", "..");

export const VERSION = "0.1.0";

export const config = {
  port: Number(process.env.WEBWATCH_PORT ?? 8000),
  /** 127.0.0.1 by default so the dashboard is not exposed to the network. Use 0.0.0.0 in Docker. */
  host: process.env.WEBWATCH_HOST ?? "127.0.0.1",
  dataDir: path.resolve(process.env.WEBWATCH_DATA_DIR ?? path.join(ROOT_DIR, "data")),
  webDist: path.join(ROOT_DIR, "web", "dist"),
  /** Optional dashboard password (required if you expose WebWatch beyond localhost). */
  password: process.env.WEBWATCH_PASSWORD ?? "",
  /** Opt out of the startup refusal when listening beyond localhost without a password (trusted networks only). */
  allowNoPassword: process.env.WEBWATCH_ALLOW_NO_PASSWORD === "1",
  /**
   * Number of reverse proxies in front of WebWatch (e.g. 1 behind Caddy), so the real client address is read
   * from X-Forwarded-For for the wrong-password lockout. 0 (default) = connected directly.
   */
  trustProxy: Math.max(0, Number(process.env.WEBWATCH_TRUST_PROXY ?? 0) || 0),
  /** Set to "0" to disable the background scheduler (useful for tests). */
  scheduler: process.env.WEBWATCH_SCHEDULER !== "0",
};

export const paths = {
  db: path.join(config.dataDir, "webwatch.db"),
  snapshots: path.join(config.dataDir, "snapshots"),
};

export function ensureDataDirs() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(paths.snapshots, { recursive: true });
}
