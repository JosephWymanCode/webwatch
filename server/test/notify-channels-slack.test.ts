import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const posted: { url: string; headers: Record<string, string>; body: any }[] = [];

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: any, init: any) => {
    posted.push({ url: String(input), headers: init?.headers ?? {}, body: JSON.parse(init.body) });
    return new Response("", { status: 200 });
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
  posted.length = 0;
});

describe("Slack channel", () => {
  it("posts a mrkdwn summary with one event line to the webhook URL", async () => {
    const events = [{ ...testEvent() }];
    await getChannelType("slack").send(
      { webhookUrl: "https://hooks.slack.com/services/T/B/X" },
      events,
    );
    expect(posted).toHaveLength(1);
    expect(posted[0].url).toBe("https://hooks.slack.com/services/T/B/X");
    expect(posted[0].body.text).toContain("Test product");
    expect(posted[0].body.text).toContain("Price drop");
  });

  it("includes the store link when several events share one store", async () => {
    const events = [
      { ...testEvent(), id: 1, siteId: 7, siteUrl: "https://shop.test/" },
      { ...testEvent(), id: 2, siteId: 7, siteUrl: "https://shop.test/" },
    ];
    await getChannelType("slack").send({ webhookUrl: "https://hooks.slack.com/services/T/B/X" }, events);
    expect(posted).toHaveLength(1);
    expect(posted[0].body.text).toContain("shop.test");
    expect(posted[0].body.text).toContain("Open WebWatch test");
  });

  it("rejects a missing webhook URL", async () => {
    await expect(getChannelType("slack").send({}, [testEvent()])).rejects.toThrow(/webhookUrl/);
  });
});
