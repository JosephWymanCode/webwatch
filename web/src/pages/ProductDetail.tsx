import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Download, ExternalLink } from "lucide-react";
import { api, ProductDetail as ProductDetailT } from "../lib/api";
import { EventList } from "../components/EventItem";
import { PriceChart } from "../components/PriceChart";
import { ErrorNote, Loading, Stock } from "../components/bits";
import { dateTime, money, priceRange, timeAgo } from "../lib/format";
import { VariantChart } from "../components/VariantChart";
import type { Variant } from "../lib/api";

/** Lowest and highest current price across options still on sale. */
function activeRange(vs: Variant[]): [number | null, number | null] {
  const ps = vs.filter((v) => !v.removed_at && v.price != null).map((v) => v.price!);
  return ps.length ? [Math.min(...ps), Math.max(...ps)] : [null, null];
}

export function ProductDetail() {
  const id = Number(useParams().id);
  const { data: p, isLoading, error } = useQuery({ queryKey: ["product", id], queryFn: () => api.get<ProductDetailT>(`/api/products/${id}`) });
  if (isLoading) return <Loading />;
  if (!p) return <ErrorNote error={error ?? "Product not found"} />;

  const stockChanges = p.history.filter((h, i, a) => i === 0 || h.available !== a[i - 1].available || h.quantity !== a[i - 1].quantity);

  return (
    <>
      <Link to={`/sites/${p.site_id}`} className="text-sm font-medium text-muted hover:text-ink">
        {p.site_name}
      </Link>
      <div className="mb-8 mt-2 grid gap-6 md:grid-cols-[14rem_1fr]">
        <div className="aspect-square overflow-hidden rounded-xl border border-line bg-surface">
          {p.image && <img src={p.image} alt="" className="h-full w-full object-contain" />}
        </div>
        <div className="min-w-0">
          <h1 className="text-3xl font-extrabold tracking-tight" style={{ fontStretch: "110%" }}>
            {p.title}
          </h1>
          <div className="mt-4 flex flex-wrap items-center gap-4">
            <span className="price-tag text-xl">
              {p.variants ? priceRange(...activeRange(p.variants), p.currency) : money(p.price, p.currency)}
            </span>
            {p.compare_at_price && p.compare_at_price > (p.price ?? 0) && <s className="num text-muted">{money(p.compare_at_price, p.currency)}</s>}
            <Stock available={p.available} quantity={p.quantity} />
            {p.removed_at && <span className="rounded-md bg-sunken px-2 py-0.5 text-sm text-muted">Removed {timeAgo(p.removed_at)}</span>}
          </div>
          {p.priceStats && (
            <dl className="mt-5 flex flex-wrap gap-x-8 gap-y-2 text-sm">
              <div>
                <dt className="text-muted">Lowest seen</dt>
                <dd className="num font-semibold text-drop">{money(p.priceStats.min, p.currency)}</dd>
              </div>
              <div>
                <dt className="text-muted">Highest seen</dt>
                <dd className="num font-semibold text-rise">{money(p.priceStats.max, p.currency)}</dd>
              </div>
              <div>
                <dt className="text-muted">When first seen</dt>
                <dd className="num font-semibold">{money(p.priceStats.first, p.currency)}</dd>
              </div>
              <div>
                <dt className="text-muted">Tracked since</dt>
                <dd className="font-semibold">{dateTime(p.first_seen_at)}</dd>
              </div>
            </dl>
          )}
          {p.url && (
            <a href={p.url} target="_blank" rel="noreferrer" className="btn mt-5">
              <ExternalLink size={15} /> Open in store
            </a>
          )}
        </div>
      </div>

      <section className="panel mb-6 p-5">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-lg font-bold">Price history{p.variants && " by option"}</h2>
          <a className="btn" href={`/api/products/${id}/history.csv`} download>
            <Download size={15} /> Export CSV
          </a>
        </div>
        {p.variants ? <VariantChart variants={p.variants} currency={p.currency} /> : <PriceChart product={p} />}
      </section>

      {p.variants && (
        <section className="panel mb-6 overflow-x-auto p-5">
          <h2 className="mb-3 text-lg font-bold">Options</h2>
          <table className="w-full min-w-[32rem] text-left text-sm">
            <thead className="text-muted">
              <tr>
                <th className="pb-2 font-medium">Option</th>
                <th className="pb-2 text-right font-medium">Now</th>
                <th className="pb-2 text-right font-medium">Lowest seen</th>
                <th className="pb-2 text-right font-medium">Highest seen</th>
                <th className="pb-2 pl-4 font-medium">Stock</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {p.variants.map((v) => (
                <tr key={v.id} className={v.removed_at ? "text-muted" : ""}>
                  <td className="py-2 pr-3">
                    {v.title}
                    {v.removed_at && <span className="ml-2 text-xs">(removed {timeAgo(v.removed_at)})</span>}
                  </td>
                  <td className="num py-2 text-right font-semibold">
                    {v.compare_at_price && v.compare_at_price > (v.price ?? 0) && (
                      <s className="mr-1.5 font-normal text-muted">{money(v.compare_at_price, p.currency)}</s>
                    )}
                    {money(v.price, p.currency)}
                  </td>
                  <td className="num py-2 text-right text-drop">{money(v.low, p.currency)}</td>
                  <td className="num py-2 text-right text-rise">{money(v.high, p.currency)}</td>
                  <td className="py-2 pl-4">
                    <Stock available={v.available} quantity={v.quantity} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="panel p-5">
          <h2 className="mb-3 text-lg font-bold">Availability over time</h2>
          <ul className="space-y-1.5 text-sm">
            {stockChanges.map((h) => (
              <li key={h.at} className="flex justify-between gap-3">
                <span className="text-muted">{dateTime(h.at)}</span>
                <Stock available={h.available} quantity={h.quantity} />
              </li>
            ))}
          </ul>
          {p.quantity == null && <p className="mt-3 text-xs text-muted">This store doesn't publish exact stock counts, so only in-stock or sold-out is tracked.</p>}
        </section>
        <section className="panel px-5 pt-4 lg:col-span-2">
          <h2 className="text-lg font-bold">Changes</h2>
          <EventList events={p.events} showSite={false} empty="No changes recorded for this product yet." />
        </section>
      </div>
    </>
  );
}
