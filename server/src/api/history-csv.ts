import type { FastifyInstance } from "fastify";
import { getDb, type Row } from "../db/index.js";

const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });

/** Quote a CSV cell when it contains a comma, quote or line break. */
function csvCell(value: unknown): string {
  if (value == null) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Build the price-history CSV for one product: product rows first, then one row per option. */
function productHistoryCsv(productId: number): string {
  const d = getDb();
  const toBool = (v: unknown) => (v == null ? null : !!v);
  const rows: string[] = ["date,option,price,availability"];
  const history = d
    .prepare("SELECT at, price, available FROM product_states WHERE product_id = ? ORDER BY at")
    .all(productId) as Row[];
  for (const h of history) {
    rows.push([h.at, "", h.price, toBool(h.available)].map(csvCell).join(","));
  }
  const variants = d.prepare("SELECT id, title FROM variants WHERE product_id = ? ORDER BY id").all(productId) as Row[];
  for (const v of variants) {
    const vhistory = d
      .prepare("SELECT at, price, available FROM variant_states WHERE variant_id = ? ORDER BY at")
      .all(v.id) as Row[];
    for (const h of vhistory) {
      rows.push([h.at, v.title, h.price, toBool(h.available)].map(csvCell).join(","));
    }
  }
  return rows.join("\n") + "\n";
}

/** Download a product's price history as CSV (date, option, price, availability). */
export async function registerHistoryCsvRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/products/:id/history.csv", async (req, reply) => {
    const id = Number(req.params.id);
    const p = getDb().prepare("SELECT id FROM products WHERE id = ?").get(id) as Row | undefined;
    if (!p) throw notFound("Product");
    reply.type("text/csv");
    reply.header("Content-Disposition", `attachment; filename="webwatch-product-${id}-history.csv"`);
    return productHistoryCsv(id);
  });
}
