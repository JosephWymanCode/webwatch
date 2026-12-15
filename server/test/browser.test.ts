import { describe, expect, it, vi } from "vitest";

const launch = vi.fn();
vi.mock("playwright", () => ({ chromium: { executablePath: () => process.execPath, launch } }));

describe("headless browser", () => {
  it("tries to start again after a failed launch instead of failing until restart", async () => {
    const { getBrowser, closeBrowser } = await import("../src/fetch/browser.js");
    launch.mockRejectedValueOnce(new Error("out of memory")).mockResolvedValueOnce({ close: async () => undefined, on: () => undefined });
    await expect(getBrowser()).rejects.toThrow("out of memory");
    await expect(getBrowser()).resolves.toBeTruthy();
    expect(launch).toHaveBeenCalledTimes(2);
    await closeBrowser();
  });

  it("starts a new browser after the old one crashes", async () => {
    const { getBrowser, closeBrowser } = await import("../src/fetch/browser.js");
    await closeBrowser();
    launch.mockClear();
    let crash = () => {};
    launch
      .mockResolvedValueOnce({ close: async () => undefined, on: (_e: string, cb: () => void) => (crash = cb) })
      .mockResolvedValueOnce({ close: async () => undefined, on: () => undefined });
    await getBrowser();
    crash();
    await getBrowser();
    expect(launch).toHaveBeenCalledTimes(2);
    await closeBrowser();
  });
});
