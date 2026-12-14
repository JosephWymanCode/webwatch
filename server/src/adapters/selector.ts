import * as cheerio from "cheerio";
import type { Adapter } from "./types.js";
import type { ProductSnapshot } from "../types.js";
import { absUrl, cleanText, dedupe, numberOrNull, parsePrice } from "./util.js";

export interface SelectorConfig {
  itemSelector: string;
  titleSelector?: string;
  priceSelector?: string;
  linkSelector?: string;
  imageSelector?: string;
  stockSelector?: string;
  /** Text that means "out of stock" inside the item (default: sold out|out of stock). */
  outOfStockText?: string;
  quantitySelector?: string;
  nextPageSelector?: string;
  maxPages?: number;
  render?: boolean;
}

export function extractWithSelectors(html: string, url: string, c: SelectorConfig): ProductSnapshot[] {
  const $ = cheerio.load(html);
  const oos = new RegExp(c.outOfStockText || "sold\\s*out|out\\s*of\\s*stock|unavailable", "i");
  const out: ProductSnapshot[] = [];
  $(c.itemSelector).each((i, el) => {
    const item = $(el);
    const pick = (sel?: string) => (sel ? item.find(sel).first() : item);
    const titleEl = c.titleSelector ? item.find(c.titleSelector).first() : item.find("h1,h2,h3,h4,a").first();
    const title = cleanText(titleEl.attr("title") || titleEl.text());
    if (!title) return;
    const linkEl = c.linkSelector ? item.find(c.linkSelector).first() : item.is("a") ? item : item.find("a[href]").first();
    const link = absUrl(linkEl.attr("href"), url);
    const imgEl = c.imageSelector ? item.find(c.imageSelector).first() : item.find("img").first();
    const img = absUrl(imgEl.attr("src") || imgEl.attr("data-src") || imgEl.attr("srcset")?.split(/[ ,]/)[0], url);
    const priceText = c.priceSelector ? cleanText(pick(c.priceSelector).text()) : "";
    const stockText = cleanText(c.stockSelector ? pick(c.stockSelector).text() : item.text());
    const qtyText = c.quantitySelector ? cleanText(pick(c.quantitySelector).text()) : "";
    out.push({
      externalId: link ?? `${title}#${i}`,
      title,
      url: link,
      image: img,
      price: parsePrice(priceText),
      available: c.stockSelector || c.outOfStockText ? !oos.test(stockText) : oos.test(stockText) ? false : null,
      quantity: qtyText ? numberOrNull(qtyText.match(/\d+/)?.[0]) : null,
    });
  });
  return out;
}

export const selectorAdapter: Adapter = {
  id: "selector",
  name: "Custom CSS selectors",
  description: "Point at a listing page and tell WebWatch which elements hold each product, its title, price and stock.",
  configFields: [
    { key: "itemSelector", label: "Product card selector *", type: "text", placeholder: ".product-card" },
    { key: "titleSelector", label: "Title selector", type: "text", placeholder: ".title" },
    { key: "priceSelector", label: "Price selector", type: "text", placeholder: ".price" },
    { key: "linkSelector", label: "Link selector", type: "text", placeholder: "a" },
    { key: "imageSelector", label: "Image selector", type: "text", placeholder: "img" },
    { key: "stockSelector", label: "Stock text selector", type: "text", placeholder: ".stock" },
    { key: "outOfStockText", label: "Out-of-stock text (regex)", type: "text", placeholder: "sold out|out of stock" },
    { key: "quantitySelector", label: "Quantity selector", type: "text", placeholder: ".qty-left" },
    { key: "nextPageSelector", label: "Next page link selector", type: "text", placeholder: "a.next" },
    { key: "maxPages", label: "Max pages", type: "number", placeholder: "5" },
    { key: "render", label: "Use headless browser (JavaScript sites)", type: "boolean" },
  ],
  async detect() {
    return false; // never auto-selected; needs configuration
  },
  async scan(url, config, ctx, hints) {
    const c = config as SelectorConfig;
    if (!c.itemSelector) throw new Error("Custom selector sites need a product card selector.");
    const maxPages = hints?.quick ? 1 : Number(c.maxPages) || 5;
    const products: ProductSnapshot[] = [];
    let pageUrl: string | undefined = url;
    let complete = true;
    const visited = new Set<string>();
    for (let page = 0; pageUrl && page < maxPages; page++) {
      visited.add(pageUrl);
      const { html } = await ctx.getHtml(pageUrl, { render: !!c.render, waitFor: c.itemSelector });
      const batch = extractWithSelectors(html, pageUrl, c);
      products.push(...batch);
      if (batch.length) hints?.onProducts?.(batch);
      // A later page with no products is likely blocked or broken: what it held must not count as removed.
      if (page > 0 && !batch.length) complete = false;
      const next: string | undefined = c.nextPageSelector
        ? absUrl(cheerio.load(html)(c.nextPageSelector).first().attr("href"), pageUrl)
        : undefined;
      pageUrl = next && !visited.has(next) ? next : undefined;
      if (pageUrl && page === maxPages - 1) complete = false;
    }
    return { products: dedupe(products), complete };
  },
};
