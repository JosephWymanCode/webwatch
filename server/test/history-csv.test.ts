import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { getDb, setDb } from "../src/db/index.js";

describe("product history CSV export", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let siteId: number;
  let productId: number;

  beforeAll(async () => {
    setDb("memory");
    app = await buildApp();
    const d = getDb();
    siteId = Number(
      d
        .prepare("INSERT INTO sites (name, url, adapter, config, enabled) VALUES ('csv shop', 'https://example.com', 'shopify', '{}', 0)")
        .run().lastInsertRowid,
    );
    productId = Number(
      d
        .prepare(
          "INSERT INTO products (site_id, external_id, title, url, currency, price, available, first_seen_at, last_seen_at) VALUES (?, 'csv-1', 'Test Widget', 'https://example.com/p/1', 'USD', 19.99, 1, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
        )
        .run(siteId).lastInsertRowid,
    );
    const addState = (at: string, price: number | null, available: number | null) =>
      d.prepare("INSERT INTO product_states (product_id, at, price, available) VALUES (?, ?, ?, ?)").run(productId, at, price, available);
    addState("2026-01-01T00:00:00.000Z", 24.99, 1);
    addState("2026-01-02T00:00:00.000Z", 19.99, 1);
    addState("2026-01-03T00:00:00.000Z", null, 0);
    const variantId = Number(
      d
        .prepare(
          "INSERT INTO variants (product_id, external_id, title, first_seen_at, last_seen_at) VALUES (?, 'csv-v1', 'Red, Large', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
        )
        .run(productId).lastInsertRowid,
    );
    d.prepare("INSERT INTO variant_states (variant_id, at, price, available) VALUES (?, '2026-01-01T00:00:00.000Z', 24.99, 1)").run(variantId);
  });

  afterAll(async () => {
    await app.close();
  });

  it("exports the product and option history as CSV", async () => {
    const r = await app.inject({ method: "GET", url: `/api/products/${productId}/history.csv` });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/csv");
    expect(r.headers["content-disposition"]).toContain("attachment");
    expect(r.headers["content-disposition"]).toContain(`webwatch-product-${productId}-history.csv`);
    expect(r.body).toBe(
      [
        "date,option,price,availability",
        "2026-01-01T00:00:00.000Z,,24.99,true",
        "2026-01-02T00:00:00.000Z,,19.99,true",
        "2026-01-03T00:00:00.000Z,,,false",
        '2026-01-01T00:00:00.000Z,"Red, Large",24.99,true',
        "",
      ].join("\n"),
    );
  });

  it("returns 404 for an unknown product", async () => {
    const r = await app.inject({ method: "GET", url: "/api/products/999999/history.csv" });
    expect(r.statusCode).toBe(404);
  });

  it("exports just the header when a product has no history", async () => {
    const emptyId = Number(
      getDb()
        .prepare(
          "INSERT INTO products (site_id, external_id, title, first_seen_at, last_seen_at) VALUES (?, 'csv-empty', 'Empty Widget', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run(siteId).lastInsertRowid,
    );
    const r = await app.inject({ method: "GET", url: `/api/products/${emptyId}/history.csv` });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("date,option,price,availability\n");
  });
});
