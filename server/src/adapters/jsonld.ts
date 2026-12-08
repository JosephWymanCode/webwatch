import * as cheerio from "cheerio";
import type { Adapter, AdapterContext } from "./types.js";
import type { ProductSnapshot } from "../types.js";
import { absUrl, dedupe, jsonLdNodes, productFromJsonLd } from "./util.js";

const DEFAULT_LINK_RE = /\/(products?|p|item|items|shop|dp)\/[^/?#]+/i;
/** Product pages sampled for the quick Add-a-site preview. */
const QUICK_PAGES = 3;

/** Products described directly on a page (product page or ItemList with full Product nodes). */
export function productsOnPage(html: string, url: string): ProductSnapshot[] {
  return dedupe(
    jsonLdNodes(html)
      .map((n) => productFromJsonLd(n, url))
      .filter((p): p is ProductSnapshot => !!p),
  );
}

/** Product links found on a listing page (ItemList urls + anchors matching the pattern). */
export function productLinks(html: string, url: string, pattern?: string): string[] {
  const re = pattern ? new RegExp(pattern, "i") : DEFAULT_LINK_RE;
  const host = new URL(url).host;
  const links = new Set<string>();
  for (const n of jsonLdNodes(html)) {
    const t = n?.["@type"];
    if ((t === "ListItem" || t === "Product") && typeof n.url === "string") {
      const u = absUrl(n.url, url);
      if (u) links.add(u.split("#")[0]);
    }
  }
  const $ = cheerio.load(html);
  $("a[href]").each((_, a) => {
    const u = absUrl($(a).attr("href"), url);
    if (!u) return;
    const parsed = new URL(u);
    if (parsed.host !== host) return;
    if (re.test(parsed.pathname)) links.add(`${parsed.origin}${parsed.pathname}`);
  });
  links.delete(url);
  return [...links];
}

async function sitemapProductUrls(ctx: AdapterContext, origin: string, pattern: RegExp, limit: number) {
  const out: string[] = [];
  const visit = async (sitemapUrl: string, depth: number) => {
    if (depth > 2 || out.length >= limit) return;
    let xml: string;
    try {
      xml = await ctx.getText(sitemapUrl);
    } catch {
      return;
    }
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
    if (/<sitemapindex/i.test(xml)) {
      // Prefer product sitemaps
      const sorted = locs.sort((a, b) => Number(/product/i.test(b)) - Number(/product/i.test(a)));
      for (const l of sorted) await visit(l, depth + 1);
    } else {
      for (const l of locs) {
        if (out.length >= limit) break;
        try {
          if (pattern.test(new URL(l).pathname)) out.push(l);
        } catch {
          /* skip */
        }
      }
    }
  };
  await visit(`${origin}/sitemap.xml`, 0);
  return out;
}

export const jsonLdAdapter: Adapter = {
  id: "jsonld",
  name: "Structured data (any store)",
  description:
    "Reads schema.org Product data that most stores embed for Google. Works on a single product page, a category page, or the whole sitemap.",
  configFields: [
    { key: "source", label: "Find products from", type: "text", placeholder: "page", help: '"page" (links on this URL) or "sitemap"' },
    { key: "linkPattern", label: "Product link pattern (regex)", type: "text", placeholder: "/products?/" },
    { key: "maxProducts", label: "Max product pages to visit", type: "number", placeholder: "150" },
    { key: "render", label: "Use headless browser (JavaScript sites)", type: "boolean" },
  ],
  async detect(url, ctx) {
    try {
      const { html } = await ctx.getHtml(url);
      if (productsOnPage(html, url).length) return true;
      return productLinks(html, url).length > 0 && /application\/ld\+json/i.test(html);
    } catch {
      return false;
    }
  },
  async scan(url, config, ctx, hints) {
    const render = !!config.render;
    const maxProducts = Number(config.maxProducts) || 150;
    const warnings: string[] = [];
    const { html } = await ctx.getHtml(url, { render });
    const onPage = productsOnPage(html, url);

    let links: string[];
    if (config.source === "sitemap") {
      const re = config.linkPattern ? new RegExp(config.linkPattern, "i") : DEFAULT_LINK_RE;
      links = await sitemapProductUrls(ctx, new URL(url).origin, re, maxProducts + 1);
    } else {
      // A single product page: just track it.
      if (onPage.length === 1 && !productLinks(html, url, config.linkPattern).length) {
        return { products: onPage, complete: true };
      }
      links = productLinks(html, url, config.linkPattern);
    }

    // If the listing already embeds full Product nodes with prices, use them directly.
    if (onPage.length >= Math.min(links.length, 3) && onPage.some((p) => p.price != null)) {
      return { products: onPage, complete: true };
    }

    let complete = true;
    if (links.length > maxProducts) {
      warnings.push(`Found ${links.length} product links; only checking the first ${maxProducts}.`);
      links = links.slice(0, maxProducts);
      complete = false;
    }
    const products: ProductSnapshot[] = [...onPage];
    // Quick look: visiting every product page takes a polite second each, so sample a few and leave the rest to the first check.
    let estimatedTotal: number | undefined;
    if (hints?.quick && links.length > QUICK_PAGES) {
      estimatedTotal = onPage.length + links.length;
      links = links.slice(0, QUICK_PAGES);
      complete = false;
    }
    if (onPage.length) hints?.onProducts?.(dedupe(onPage));
    let failures = 0;
    for (const link of links) {
      try {
        const page = await ctx.getHtml(link, { render });
        const found = productsOnPage(page.html, link);
        // A product page normally describes one product; take the first.
        if (found[0]) {
          const p = { ...found[0], url: found[0].url ?? link };
          products.push(p);
          hints?.onProducts?.([p]);
        } else failures++; // loaded but no product data (e.g. a bot-check page): don't let it count as removed
      } catch {
        failures++;
      }
    }
    if (failures) {
      warnings.push(`${failures} product page(s) failed to load or showed no product data.`);
      complete = false;
    }
    return { products: dedupe(products), complete, warnings, estimatedTotal };
  },
};
