import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const pushoverCalls: { body: URLSearchParams }[] = [];

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: any, init: any) => {
    pushoverCalls.push({ body: new URLSearchParams(init.body) });
    return new Response("{}", { status: 200 });
  }),
);

import { getChannelType } from "../src/notify/channels.js";
import { testEvent } from "../src/notify/dispatcher.js";
import { openDb, setDb } from "../src/db/index.js";

process.env.WEBWATCH_QUIET = "1";

beforeAll(() => {
  setDb(openDb(":memory:"));
});

beforeEach(() => {
  pushoverCalls.length = 0;
});

describe("Pushover channel", () => {
  it("sends token, user, title and message to the Pushover API", async () => {
    const events = [{ ...testEvent(), url: "https://shop.test/products/x" }];
    await getChannelType("pushover").send({ userKey: "u123", apiToken: "a456" }, events);
    expect(pushoverCalls).toHaveLength(1);
    expect(pushoverCalls[0].body.get("token")).toBe("a456");
    expect(pushoverCalls[0].body.get("user")).toBe("u123");
    expect(pushoverCalls[0].body.get("title")).toContain("WebWatch");
    expect(pushoverCalls[0].body.get("message")).toContain("Test product");
    expect(pushoverCalls[0].body.get("url")).toBe("https://shop.test/products/x");
    expect(pushoverCalls[0].body.get("url_title")).toBe("Open");
  });

  it("omits the url pair for multi-event batches", async () => {
    await getChannelType("pushover").send(
      { userKey: "u123", apiToken: "a456" },
      [{ ...testEvent(), id: 1 }, { ...testEvent(), id: 2 }],
    );
    expect(pushoverCalls).toHaveLength(1);
    expect(pushoverCalls[0].body.get("url")).toBeNull();
  });

  it("rejects a missing user key", async () => {
    await expect(
      getChannelType("pushover").send({ apiToken: "a456" }, [testEvent()]),
    ).rejects.toThrow(/userKey/);
  });
});
