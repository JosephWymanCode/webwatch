import http from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fetchText } from "../src/fetch/http.js";
import { openDb, setDb } from "../src/db/index.js";

let server: http.Server;
let base = "";
beforeAll(async () => {
  setDb(openDb(":memory:"));
  server = http.createServer((_req, res) => {
    // Endless chunked stream: only a size cap can end this.
    res.write("x".repeat(1024 * 1024));
    const t = setInterval(() => res.write("x".repeat(1024 * 1024)), 1);
    res.on("close", () => clearInterval(t));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

it("stops reading a response that grows past 20 MB", async () => {
  await expect(fetchText(`${base}/big`, { skipRobots: true })).rejects.toThrow(/too large/);
});
