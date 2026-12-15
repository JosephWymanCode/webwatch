/**
 * Optional headless browser (Playwright/Chromium) for JavaScript-heavy pages and screenshots.
 * Install the browser once with:  npm run install-browser
 * Everything degrades gracefully when it is not installed.
 */
import type { Browser } from "playwright";
import { getSettings } from "../settings.js";
import { isAllowedByRobots, FetchError } from "./http.js";

let browserPromise: Promise<Browser> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let available: boolean | null = null;

export async function browserAvailable(): Promise<boolean> {
  if (available !== null) return available;
  try {
    const { chromium } = await import("playwright");
    const fs = await import("node:fs");
    available = fs.existsSync(chromium.executablePath());
  } catch {
    available = false;
  }
  return available;
}

export async function getBrowser(): Promise<Browser> {
  if (!(await browserAvailable())) {
    throw new FetchError(
      "Headless browser not installed. Run `npm run install-browser` in the WebWatch folder, then restart.",
    );
  }
  if (!browserPromise) {
    const { chromium } = await import("playwright");
    // Forget a failed launch so the next check tries again instead of failing until restart.
    const launching: Promise<Browser> = chromium.launch({ headless: true }).catch((e) => {
      browserPromise = null;
      throw e;
    });
    browserPromise = launching;
    // A crashed browser must not stay cached, or every render fails until an idle minute lets it be replaced.
    void launching.then((b) => b.on("disconnected", () => { if (browserPromise === launching) browserPromise = null; }), () => undefined);
  }
  // Close the browser after 2 idle minutes to save memory (unless something holds it open).
  scheduleIdleClose();
  return browserPromise;
}

let holds = 0;
function scheduleIdleClose() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => (holds > 0 ? scheduleIdleClose() : void closeBrowser()), 120_000);
  idleTimer.unref?.();
}

/** Keep the browser open (e.g. while a picker session is active). Returns a release function. */
export function holdBrowser(): () => void {
  holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds = Math.max(0, holds - 1);
    scheduleIdleClose();
  };
}

export async function closeBrowser() {
  if (!browserPromise) return;
  const p = browserPromise;
  browserPromise = null;
  try {
    await (await p).close();
  } catch {
    /* ignore */
  }
}

export interface RenderOpts {
  /** CSS selector to wait for before reading the page. */
  waitFor?: string;
  /** Take a screenshot of this selector (or the full viewport if "page"). */
  screenshot?: string | "page";
  timeoutMs?: number;
}

export async function renderPage(
  url: string,
  opts: RenderOpts = {},
): Promise<{ html: string; screenshot?: Buffer }> {
  if (!(await isAllowedByRobots(url))) throw new FetchError(`Blocked by robots.txt: ${url}`);
  const browser = await getBrowser();
  const ctx = await browser.newContext({
    userAgent: getSettings().userAgent,
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: opts.timeoutMs ?? 45_000 });
    if (opts.waitFor) {
      await page.waitForSelector(opts.waitFor, { timeout: 15_000 }).catch(() => undefined);
    } else {
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
    }
    const html = await page.content();
    let screenshot: Buffer | undefined;
    if (opts.screenshot) {
      try {
        if (opts.screenshot === "page") {
          screenshot = await page.screenshot({ type: "jpeg", quality: 70 });
        } else {
          const el = page.locator(opts.screenshot).first();
          screenshot = await el.screenshot({ type: "jpeg", quality: 75, timeout: 10_000 });
        }
      } catch {
        screenshot = await page.screenshot({ type: "jpeg", quality: 70 }).catch(() => undefined);
      }
    }
    return { html, screenshot };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
