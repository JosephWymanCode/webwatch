/** A check where some pages come back without products (bot check, error page) must not count as complete. */
import { describe, expect, it } from "vitest";
import { jsonLdAdapter } from "../src/adapters/jsonld.js";
import { selectorAdapter } from "../src/adapters/selector.js";
import type { AdapterContext } from "../src/adapters/types.js";

const fakeCtx = (pages: Record<string, string>): AdapterContext => ({
  getText: async (u) => pages[u] ?? "",
  getJson: async () => null,
  getHtml: async (u) => ({ html: pages[u] ?? "" }),
});
const productPage = (name: string) =>
  `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name, sku: name, offers: { price: "10", priceCurrency: "USD" } })}</script>`;

describe("partly blocked scans", () => {
  it("structured data: a product page without product data makes the scan incomplete", async () => {
    const S = "https://shop.test";
    const ctx = fakeCtx({
      [`${S}/c`]: `<a href="/products/a">a</a><a href="/products/b">b</a>`,
      [`${S}/products/a`]: productPage("a"),
      [`${S}/products/b`]: "<p>Checking your browser…</p>",
    });
    const scan = await jsonLdAdapter.scan(`${S}/c`, {}, ctx);
    expect(scan.products.map((p) => p.title)).toEqual(["a"]);
    expect(scan.complete).toBe(false);
  });

  it("custom selector: a later page with no products makes the scan incomplete", async () => {
    const S = "https://shop.test";
    const ctx = fakeCtx({
      [`${S}/l`]: `<div class="card"><a href="/p/1">One</a></div><a class="next" href="/l2">next</a>`,
      [`${S}/l2`]: "<p>Access denied</p>",
    });
    const scan = await selectorAdapter.scan(`${S}/l`, { itemSelector: ".card", nextPageSelector: "a.next" }, ctx);
    expect(scan.products).toHaveLength(1);
    expect(scan.complete).toBe(false);
    // A one-page listing with products is still complete.
    const one = await selectorAdapter.scan(`${S}/l`, { itemSelector: ".card" }, ctx);
    expect(one.complete).toBe(true);
  });
});
