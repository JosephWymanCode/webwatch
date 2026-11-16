/**
 * Regression: a WooCommerce store with many variable products (7ohresellers.com: 268 products,
 * 62 variable, ~340 variations). Fetching each variation separately took ~8 minutes for
 * "Find products" and for every check. Variations must be fetched in batches, and the
 * add-site preview must not fetch them at all.
 */
import http from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, setDb } from "../src/db/index.js";
import { updateSettings } from "../src/settings.js";
import { buildApp } from "../src/app.js";
import { wooAdapter } from "../src/adapters/woocommerce.js";
import { liveContext } from "../src/adapters/index.js";

process.env.WEBWATCH_QUIET = "1";

const API = "/wp-json/wc/store/v1/products";
const price = (cents: number) => ({ price: String(cents), regular_price: String(cents), currency_code: "USD", currency_minor_unit: 2 });

// 150 products; every third one is variable with 6 flavours.
const products: any[] = [];
const variations: any[] = [];
for (let i = 1; i <= 150; i++) {
  const id = 1000 + i;
  const variable = i % 3 === 0;
  const vars = variable
    ? Array.from({ length: 6 }, (_, k) => ({ id: id * 100 + k, attributes: [{ name: "Flavor", value: `Flavor ${k}` }] }))
    : [];
  products.push({
    id, name: `Product ${i}`, parent: 0, type: variable ? "variable" : "simple", permalink: `https://woo.test/p/${id}/`,
    prices: price(2999), is_in_stock: true, low_stock_remaining: null, images: [], categories: [{ name: "7-Hydroxy" }], tags: [],
    variations: vars,
  });
  for (const v of vars) {
    variations.push({
      id: v.id, name: `Product ${i}`, parent: id, type: "variation", variation: `Flavor: ${v.attributes[0].value}`,
      prices: price(v.id % 2 ? 1999 : 2499), is_in_stock: v.id % 5 !== 0, low_stock_remaining: null, sku: `SKU${v.id}`,
    });
  }
}

let requests: string[] = [];
let supportsVariationQuery = true;
let failVariationParent = ""; // batched variation requests that include this parent id get a 403
let server: http.Server;
let base = "";
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    requests.push(u.pathname + u.search);
    res.setHeader("Content-Type", "application/json");
    const single = u.pathname.match(/\/products\/(\d+)$/);
    if (single) {
      const v = variations.find((x) => String(x.id) === single[1]);
      if (!v) return res.writeHead(404).end("{}");
      return res.end(JSON.stringify(v));
    }
    if (u.pathname !== API) return res.writeHead(404).end("{}");
    const perPage = Number(u.searchParams.get("per_page") ?? 10);
    const page = Number(u.searchParams.get("page") ?? 1);
    let list = products;
    if (failVariationParent && (u.searchParams.get("parent") ?? "").split(",").includes(failVariationParent)) {
      return res.writeHead(403).end("{}");
    }
    if (supportsVariationQuery && u.searchParams.get("type") === "variation") {
      const parents = new Set((u.searchParams.get("parent") ?? "").split(","));
      list = variations.filter((v) => parents.has(String(v.parent)));
    }
    res.setHeader("X-WP-Total", String(list.length));
    res.end(JSON.stringify(list.slice((page - 1) * perPage, page * perPage)));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setDb(openDb(":memory:"));
  updateSettings({ requestDelayMs: 0 });
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  server.close();
});

beforeEach(() => {
  requests = [];
  supportsVariationQuery = true;
  failVariationParent = "";
});

const singleVariationRequests = () => requests.filter((r) => /\/products\/\d+$/.test(r)).length;

describe("woocommerce store with many variable products", () => {
  it("'Find products' reads the category URL without per-variation requests", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/sites/detect",
      payload: { url: `${base}/product-category/7-hydroxy-products/` },
    });
    const body = r.json();
    expect(r.statusCode).toBe(200);
    expect(body.adapter).toBe("woocommerce");
    expect(body.count).toBe(150);
    expect(requests.some((x) => x.includes("type=variation"))).toBe(false);
    expect(singleVariationRequests()).toBe(0);
  });

  it("a check fetches variations in a few batched requests", async () => {
    const scan = await wooAdapter.scan(`${base}/`, {}, liveContext());
    const variable = scan.products.filter((p) => p.variants);
    expect(variable).toHaveLength(40); // default maxVariableProducts
    expect(variable[0].variants).toHaveLength(6);
    const v = variable[0].variants![0];
    expect(v).toMatchObject({ id: "100300", title: "Flavor 0", price: 24.99, available: false, sku: "SKU100300" });
    expect(singleVariationRequests()).toBe(0);
    // 2 product pages + 2 parent chunks × (≤2 pages) instead of 240 single requests.
    expect(requests.length).toBeLessThanOrEqual(8);
  });

  it("falls back to single requests when the store ignores the variation query", async () => {
    supportsVariationQuery = false;
    const scan = await wooAdapter.scan(`${base}/`, { maxVariableProducts: 2 }, liveContext());
    const variable = scan.products.filter((p) => p.variants);
    expect(variable).toHaveLength(2);
    expect(variable[1].variants!.map((x) => x.title)).toEqual(["Flavor 0", "Flavor 1", "Flavor 2", "Flavor 3", "Flavor 4", "Flavor 5"]);
    expect(singleVariationRequests()).toBe(12);
  });

  it("keeps the batches already fetched when a later batched request fails", async () => {
    failVariationParent = "1063"; // the 21st variable product: the second batch of parents fails
    const scan = await wooAdapter.scan(`${base}/`, {}, liveContext());
    const variable = scan.products.filter((p) => p.variants);
    expect(variable).toHaveLength(40);
    expect(variable.every((p) => p.variants!.length === 6)).toBe(true);
    // Only the 20 products of the failed batch fall back to single requests (20 × 6), not all 40.
    expect(singleVariationRequests()).toBe(120);
  });
});
