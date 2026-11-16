import type { Adapter, AdapterContext } from "./types.js";
import type { ProductSnapshot, Variant } from "../types.js";
import { cleanText, numberOrNull } from "./util.js";

const PATHS = ["/wp-json/wc/store/v1/products", "/wp-json/wc/store/products"];

function minorToMajor(v: unknown, minorUnit: number): number | null {
  const n = numberOrNull(v);
  return n == null ? null : Math.round((n / 10 ** minorUnit) * 100) / 100;
}

export function mapWooProduct(p: any): ProductSnapshot {
  const prices = p.prices ?? {};
  const unit = Number(prices.currency_minor_unit ?? 2);
  const price = minorToMajor(prices.price, unit);
  const regular = minorToMajor(prices.regular_price, unit);
  return {
    externalId: String(p.id),
    title: cleanText(String(p.name ?? "").replace(/<[^>]+>/g, "")),
    url: p.permalink,
    image: p.images?.[0]?.src,
    currency: prices.currency_code,
    price,
    compareAtPrice: regular != null && price != null && regular > price ? regular : null,
    available: typeof p.is_in_stock === "boolean" ? p.is_in_stock : null,
    // WooCommerce only reveals the count when stock is low ("Only 3 left").
    quantity: numberOrNull(p.low_stock_remaining),
    productType: p.categories?.[0]?.name ? cleanText(String(p.categories[0].name)) : undefined,
    tags: (p.tags ?? []).map((x: any) => cleanText(String(x?.name ?? ""))).filter(Boolean),
  };
}

function toVariant(v: any, data: any): Variant {
  const s = mapWooProduct(data);
  const attrs = (v.attributes ?? data.variation ?? [])
    .map((a: any) => a?.value ?? a?.option)
    .filter(Boolean)
    .join(" / ");
  return {
    id: String(v.id),
    title: attrs || s.title,
    price: s.price,
    compareAtPrice: s.compareAtPrice ?? null,
    available: s.available,
    quantity: s.quantity,
    sku: data.sku || undefined,
  };
}

/** One request per variation — the slow fallback for stores whose Store API can't list variations. */
async function fetchVariations(ctx: AdapterContext, base: string, variations: any[]): Promise<Variant[]> {
  const out: Variant[] = [];
  for (const v of variations) {
    const data = await ctx.getJson(`${base}/${v.id}`);
    if (!data) throw new Error(`variation ${v.id} not found`);
    out.push(toVariant(v, data));
  }
  return out;
}

/** Parents per batched variation request (keeps the URL short). */
const PARENTS_PER_REQUEST = 20;

/**
 * Fetch the variations of many variable products with a few list requests
 * (`?type=variation&parent=1,2,3`) instead of one request per variation — a store with
 * 40 variable products × 7 sizes would otherwise need ~280 requests (minutes, and risks rate limits).
 * Returns variation data keyed by variation id. Stops at the first request that fails or that the
 * store answers wrongly, keeping what earlier requests returned; the caller fetches the rest one by one.
 */
async function fetchVariationsBatched(ctx: AdapterContext, base: string, parentIds: string[]): Promise<Map<string, any>> {
  const byId = new Map<string, any>();
  for (let i = 0; i < parentIds.length; i += PARENTS_PER_REQUEST) {
    const chunk = parentIds.slice(i, i + PARENTS_PER_REQUEST);
    const wanted = new Set(chunk);
    for (let page = 1; page <= 20; page++) {
      let data: any;
      try {
        data = await ctx.getJson(`${base}?type=variation&parent=${chunk.join(",")}&per_page=100&page=${page}`);
      } catch {
        return byId;
      }
      if (!Array.isArray(data)) return byId;
      // Older Store APIs ignore these filters and return ordinary products — don't trust that.
      if (data.some((x) => x?.type !== "variation" || !wanted.has(String(x?.parent)))) return byId;
      for (const x of data) byId.set(String(x.id), x);
      if (data.length < 100) break;
    }
  }
  return byId;
}

export const wooAdapter: Adapter = {
  id: "woocommerce",
  name: "WooCommerce store",
  description: "Reads the public WooCommerce Store API. Paste the store's homepage.",
  configFields: [
    { key: "maxPages", label: "Max pages (100 products each)", type: "number", placeholder: "50" },
    { key: "category", label: "Category ID (optional)", type: "text", placeholder: "" },
    { key: "maxVariableProducts", label: "Max products with variants per check", type: "number", placeholder: "40", help: "Sizes/colours are fetched in batches of 20 products; stores that don't support that need one request per size/colour, so this keeps checks polite." },
  ],
  async detect(url, ctx) {
    const origin = new URL(url).origin;
    for (const p of PATHS) {
      try {
        const data = await ctx.getJson(`${origin}${p}?per_page=1`);
        if (Array.isArray(data)) return true;
      } catch {
        /* try next */
      }
    }
    return false;
  },
  async scan(url, config, ctx, hints) {
    const origin = new URL(url).origin;
    const maxPages = Number(config.maxPages) || 50;
    let path = PATHS[0];
    const products: ProductSnapshot[] = [];
    const raw = new Map<string, any>();
    let complete = false;
    for (let page = 1; page <= maxPages; page++) {
      const q = `per_page=100&page=${page}${config.category ? `&category=${encodeURIComponent(config.category)}` : ""}`;
      let data: any[] | null;
      try {
        data = await ctx.getJson(`${origin}${path}?${q}`);
      } catch (e) {
        if (page === 1 && path === PATHS[0]) {
          path = PATHS[1];
          data = await ctx.getJson(`${origin}${path}?${q}`);
        } else throw e;
      }
      const list = Array.isArray(data) ? data : [];
      for (const p of list) {
        products.push(mapWooProduct(p));
        raw.set(String(p.id), p);
      }
      if (list.length < 100) {
        complete = true;
        break;
      }
    }

    // Variable products only list variation IDs; fetch each variation's price/stock for watched products.
    const warnings: string[] = [];
    const maxVariable = Number(config.maxVariableProducts) || 40;
    const todo: ProductSnapshot[] = [];
    for (const snap of products) {
      if (hints?.skipVariants) break;
      const variations: any[] = raw.get(snap.externalId)?.variations ?? [];
      if (variations.length < 2) continue;
      if (hints?.watchedIds && !hints.watchedIds.has(snap.externalId)) continue;
      if (todo.length >= maxVariable) {
        warnings.push(`Size/colour details fetched for ${maxVariable} products this check; raise "Max products with variants" to cover more.`);
        break;
      }
      todo.push(snap);
    }
    const batched = todo.length ? await fetchVariationsBatched(ctx, `${origin}${path}`, todo.map((p) => p.externalId)) : new Map<string, any>();
    for (const snap of todo) {
      const variations: any[] = raw.get(snap.externalId).variations;
      try {
        snap.variants =
          variations.every((v) => batched.has(String(v.id)))
            ? variations.map((v) => toVariant(v, batched.get(String(v.id))))
            : await fetchVariations(ctx, `${origin}${path}`, variations);
      } catch {
        snap.variants = undefined; // keep product-level tracking if a variation request fails
      }
    }
    return { products, complete, warnings };
  },
};
