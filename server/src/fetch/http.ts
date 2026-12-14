import robotsParserMod from "robots-parser";
const robotsParser = robotsParserMod as unknown as (url: string, txt: string) => { isAllowed(url: string, ua?: string): boolean | undefined };
import { getSettings } from "../settings.js";

export class FetchError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

export interface FetchOpts {
  timeoutMs?: number;
  accept?: string;
  /** Skip robots.txt check (used for robots.txt itself). */
  skipRobots?: boolean;
  /** Return null on 404 instead of throwing. */
  allow404?: boolean;
  /** A guess (store-type detection): one retry at most and a shorter timeout, so a wrong guess costs little. */
  probe?: boolean;
}

const robotsCache = new Map<string, { at: number; robots: ReturnType<typeof robotsParser> | null }>();
const robotsInflight = new Map<string, Promise<{ at: number; robots: ReturnType<typeof robotsParser> | null }>>();
const lastRequestAt = new Map<string, number>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait so that requests to the same host are spaced by requestDelayMs. */
async function politeDelay(host: string) {
  const delay = getSettings().requestDelayMs;
  const last = lastRequestAt.get(host) ?? 0;
  const wait = last + delay - Date.now();
  lastRequestAt.set(host, Math.max(Date.now(), last + delay));
  if (wait > 0) await sleep(wait);
}

export async function isAllowedByRobots(url: string): Promise<boolean> {
  const s = getSettings();
  if (!s.respectRobots) return true;
  const u = new URL(url);
  const key = u.origin;
  let entry = robotsCache.get(key);
  if (!entry || Date.now() - entry.at > 6 * 3600_000) {
    // Requests that start together (e.g. a check plus a preview) share one robots.txt download.
    let pending = robotsInflight.get(key);
    if (!pending) {
      pending = (async () => {
        let robots = null;
        try {
          const robotsUrl = `${u.origin}/robots.txt`;
          const txt = await fetchText(robotsUrl, { skipRobots: true, allow404: true, probe: true, timeoutMs: 10_000 });
          robots = txt == null ? null : robotsParser(robotsUrl, txt);
        } catch {
          robots = null; // unreachable robots.txt => assume allowed
        }
        const fresh = { at: Date.now(), robots };
        robotsCache.set(key, fresh);
        return fresh;
      })().finally(() => robotsInflight.delete(key));
      robotsInflight.set(key, pending);
    }
    entry = await pending;
  }
  if (!entry.robots) return true;
  return entry.robots.isAllowed(url, "WebWatch") !== false;
}

async function rawFetch(url: string, opts: FetchOpts): Promise<Response | null> {
  if (!opts.skipRobots && !(await isAllowedByRobots(url))) {
    throw new FetchError(`Blocked by robots.txt: ${url} (you can disable this in Settings)`);
  }
  const u = new URL(url);
  let lastErr: unknown;
  const attempts = opts.probe ? 2 : 3;
  for (let attempt = 0; attempt < attempts; attempt++) {
    await politeDelay(u.host);
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": getSettings().userAgent,
          Accept: opts.accept ?? "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? (opts.probe ? 15_000 : 30_000)),
      });
      if (res.status === 404 && opts.allow404) return null;
      if (res.status === 429 || res.status >= 500) {
        lastErr = new FetchError(`HTTP ${res.status} from ${u.host}`, res.status);
        if (attempt < attempts - 1) await sleep(2000 * (attempt + 1)); // no point waiting after the last try
        continue;
      }
      if (!res.ok) throw new FetchError(`HTTP ${res.status} fetching ${url}`, res.status);
      return res;
    } catch (e) {
      if (e instanceof FetchError && e.status && e.status < 500 && e.status !== 429) throw e;
      if (e instanceof FetchError && !e.status) throw e;
      lastErr = e;
      if (attempt < attempts - 1) await sleep(1000 * (attempt + 1));
    }
  }
  throw readableError(lastErr, u.host);
}

/** Node's fetch says just "fetch failed"; surface the real reason (refused, DNS, timeout…). */
function readableError(e: unknown, host: string): Error {
  if (e instanceof FetchError) return e;
  const err = e as any;
  const code = err?.cause?.code ?? err?.code;
  if (err?.name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT") return new FetchError(`${host} didn't respond in time`);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new FetchError(`Couldn't find ${host}. Check the address.`);
  if (code === "ECONNREFUSED") return new FetchError(`Couldn't connect to ${host} (connection refused)`);
  if (code) return new FetchError(`Couldn't connect to ${host} (${code})`);
  return e instanceof Error ? e : new FetchError(String(e));
}

const MAX_BYTES = 20 * 1024 * 1024;

/** Read a body but give up past MAX_BYTES, so one huge or endless response can't exhaust memory. */
async function readCapped(res: Response, url: string): Promise<string> {
  const tooBig = () => new FetchError(`Response from ${new URL(url).host} is too large (over 20 MB)`);
  if (Number(res.headers.get("content-length")) > MAX_BYTES) {
    await res.body?.cancel();
    throw tooBig();
  }
  if (!res.body) return "";
  const dec = new TextDecoder();
  let out = "";
  let n = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += chunk.length;
    if (n > MAX_BYTES) {
      await res.body.cancel();
      throw tooBig();
    }
    out += dec.decode(chunk, { stream: true });
  }
  return out + dec.decode();
}

export async function fetchText(url: string, opts: FetchOpts & { allow404: true }): Promise<string | null>;
export async function fetchText(url: string, opts?: FetchOpts): Promise<string>;
export async function fetchText(url: string, opts: FetchOpts = {}): Promise<string | null> {
  const res = await rawFetch(url, opts);
  return res ? await readCapped(res, url) : null;
}

export async function fetchJson<T = any>(url: string, opts: FetchOpts = {}): Promise<T | null> {
  const res = await rawFetch(url, { accept: "application/json", ...opts });
  if (!res) return null;
  const text = await readCapped(res, url);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FetchError(`Expected JSON from ${url} but got something else`);
  }
}
