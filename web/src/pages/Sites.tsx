import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ListPlus, Plus, X } from "lucide-react";
import { api, Site } from "../lib/api";
import { PageHeader } from "../components/Layout";
import { ErrorNote, Loading, SiteStatus } from "../components/bits";
import { ADAPTER_LABEL, dateTime, hostOf, interval, timeAgo } from "../lib/format";
import { INTERVALS } from "./AddSite";

type Filter = "all" | "problems" | "paused" | "unseen" | "running";
const FILTERS: [Filter, string][] = [
  ["all", "All"],
  ["unseen", "With new changes"],
  ["problems", "Failing"],
  ["paused", "Paused"],
];
const SORTS = {
  name: (a: Site, b: Site) => a.name.localeCompare(b.name),
  change: (a: Site, b: Site) => (b.last_change_at ?? "").localeCompare(a.last_change_at ?? ""),
  unseen: (a: Site, b: Site) => (b.unseen_count ?? 0) - (a.unseen_count ?? 0),
  next: (a: Site, b: Site) => (a.next_check_at ?? "").localeCompare(b.next_check_at ?? ""),
};

function BulkBar({ ids, sites, onDone }: { ids: number[]; sites: Site[]; onDone: () => void }) {
  const qc = useQueryClient();
  const [tag, setTag] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const act = useMutation({
    mutationFn: ({ action, value }: { action: string; value?: unknown }) => api.post("/api/sites/bulk-action", { ids, action, value }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries();
      if (v.action === "delete") onDone();
      setTag("");
      setConfirmDelete(false);
    },
  });
  const anyPaused = sites.some((s) => ids.includes(s.id) && !s.enabled);
  return (
    <div className="sticky top-2 z-10 mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-ink/20 bg-surface p-3 shadow-sm" role="region" aria-label="Actions for selected sites">
      <strong className="num mr-1">{ids.length} selected</strong>
      <button className="btn" onClick={() => act.mutate({ action: "check" })} disabled={act.isPending}>
        Check now
      </button>
      <button className="btn" onClick={() => act.mutate({ action: anyPaused ? "resume" : "pause" })} disabled={act.isPending}>
        {anyPaused ? "Resume" : "Pause"}
      </button>
      <select className="input w-auto" value="" onChange={(e) => e.target.value && act.mutate({ action: "interval", value: Number(e.target.value) })} aria-label="Set check interval">
        <option value="">Set interval…</option>
        {INTERVALS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (tag.trim()) act.mutate({ action: "tag", value: tag });
        }}
      >
        <input className="input w-32" placeholder="Add a tag" value={tag} onChange={(e) => setTag(e.target.value)} aria-label="Tag to add" />
        <button className="btn" disabled={!tag.trim() || act.isPending}>
          Tag
        </button>
      </form>
      {confirmDelete ? (
        <span className="flex items-center gap-2">
          <span className="text-sm">Delete {ids.length} sites and their history?</span>
          <button className="btn btn-danger" onClick={() => act.mutate({ action: "delete" })}>
            Delete
          </button>
          <button className="btn" onClick={() => setConfirmDelete(false)}>
            Keep
          </button>
        </span>
      ) : (
        <button className="btn btn-danger" onClick={() => setConfirmDelete(true)}>
          Delete…
        </button>
      )}
      <button className="ml-auto text-sm text-muted hover:text-ink" onClick={onDone}>
        Clear selection
      </button>
      <ErrorNote error={act.error} />
    </div>
  );
}

export function Sites() {
  const { data, isLoading } = useQuery({ queryKey: ["sites"], queryFn: () => api.get<Site[]>("/api/sites"), refetchInterval: 15_000 });
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [tag, setTag] = useState<string | null>(null);
  const [sort, setSort] = useState<keyof typeof SORTS>("name");
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const tags = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of data ?? []) for (const t of s.tags) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m].sort((a, b) => a[0].localeCompare(b[0]));
  }, [data]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data ?? [])
      .filter((s) => !needle || s.name.toLowerCase().includes(needle) || s.url.toLowerCase().includes(needle))
      .filter((s) => !tag || s.tags.includes(tag))
      .filter((s) =>
        filter === "problems" ? s.enabled && s.last_status === "error" : filter === "paused" ? !s.enabled : filter === "unseen" ? (s.unseen_count ?? 0) > 0 : true,
      )
      .sort(SORTS[sort]);
  }, [data, q, tag, filter, sort]);

  const toggle = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allShownSelected = shown.length > 0 && shown.every((s) => selected.has(s.id));
  const failing = (data ?? []).filter((s) => s.enabled && s.last_status === "error").length;

  return (
    <>
      <PageHeader
        title="Sites"
        sub={
          data?.length ? (
            <>
              Watching <span className="num font-semibold text-ink">{data.length}</span> {data.length === 1 ? "site" : "sites"}
              {failing > 0 && (
                <>
                  , <span className="text-rise">{failing} failing</span>
                </>
              )}
              .
            </>
          ) : (
            "Every store and page WebWatch is checking for you."
          )
        }
        actions={
          <>
            <Link to="/sites/bulk" className="btn">
              <ListPlus size={16} /> Add many
            </Link>
            <Link to="/sites/new" className="btn btn-primary">
              <Plus size={16} /> Add site
            </Link>
          </>
        }
      />
      {isLoading ? (
        <Loading />
      ) : !data?.length ? (
        <p className="text-muted">
          No sites yet.{" "}
          <Link to="/sites/new" className="font-medium text-ink underline">
            Add one
          </Link>{" "}
          or{" "}
          <Link to="/sites/bulk" className="font-medium text-ink underline">
            paste a list
          </Link>{" "}
          to start tracking.
        </p>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <input className="input max-w-64" placeholder="Search sites" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search sites" />
            <div className="flex flex-wrap gap-1 rounded-lg bg-sunken p-1" role="group" aria-label="Filter sites">
              {FILTERS.map(([v, l]) => (
                <button
                  key={v}
                  onClick={() => setFilter(v)}
                  aria-pressed={filter === v}
                  className={`rounded-md px-3 py-1 text-sm font-medium ${filter === v ? "bg-surface shadow-sm" : "text-muted hover:text-ink"}`}
                >
                  {l}
                </button>
              ))}
            </div>
            <select className="input w-auto" value={sort} onChange={(e) => setSort(e.target.value as keyof typeof SORTS)} aria-label="Sort sites">
              <option value="name">Name</option>
              <option value="change">Latest change</option>
              <option value="unseen">Most new changes</option>
              <option value="next">Next check</option>
            </select>
          </div>
          {tags.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by tag">
              {tags.map(([t, n]) => (
                <button
                  key={t}
                  onClick={() => setTag(tag === t ? null : t)}
                  aria-pressed={tag === t}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-sm ${tag === t ? "border-ink bg-ink text-paper" : "border-line bg-surface hover:bg-sunken"}`}
                >
                  {t} <span className="num opacity-70">{n}</span>
                  {tag === t && <X size={13} />}
                </button>
              ))}
            </div>
          )}

          {selected.size > 0 && <BulkBar ids={[...selected]} sites={data} onDone={() => setSelected(new Set())} />}

          <div className="panel divide-y divide-line">
            <label className="flex items-center gap-3 px-5 py-2.5 text-sm text-muted">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--ink)]"
                checked={allShownSelected}
                onChange={() => setSelected(allShownSelected ? new Set() : new Set(shown.map((s) => s.id)))}
              />
              {shown.length === data.length ? `Select all ${data.length}` : `Select these ${shown.length}`}
            </label>
            {!shown.length && <p className="px-5 py-8 text-center text-muted">No sites match.</p>}
            {shown.map((s) => (
              <div key={s.id} className={`flex items-center gap-3 px-5 hover:bg-sunken/60 ${selected.has(s.id) ? "bg-sunken/60" : ""}`}>
                <input
                  type="checkbox"
                  className="h-4 w-4 shrink-0 accent-[var(--ink)]"
                  checked={selected.has(s.id)}
                  onChange={() => toggle(s.id)}
                  aria-label={`Select ${s.name}`}
                />
                <Link to={`/sites/${s.id}`} className="grid min-w-0 flex-1 gap-x-6 gap-y-1 py-4 sm:grid-cols-[1fr_auto_auto]">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-lg font-semibold">{s.name}</span>
                      {!!s.unseen_count && <span className="num rounded-full bg-tag px-2 text-xs font-bold text-tag-ink">{s.unseen_count} new</span>}
                      {s.tags.map((t) => (
                        <span key={t} className="rounded-full border border-line px-2 text-xs text-muted">
                          {t}
                        </span>
                      ))}
                    </div>
                    <div className="truncate text-sm text-muted">
                      {hostOf(s.url)}, {ADAPTER_LABEL[s.adapter] ?? s.adapter}, {interval(s.interval_minutes)}
                    </div>
                  </div>
                  <div className="text-sm sm:text-right">
                    {s.adapter === "page" ? (
                      <span className="text-muted">Page text</span>
                    ) : (
                      <>
                        <div className="num font-semibold">{(s.product_count ?? 0).toLocaleString()} products</div>
                        <div className="num text-muted">
                          {(s.watched_count ?? 0) < (s.product_count ?? 0)
                            ? `${(s.watched_count ?? 0).toLocaleString()} watched`
                            : `${(s.in_stock_count ?? 0).toLocaleString()} in stock`}
                        </div>
                      </>
                    )}
                  </div>
                  <div className="sm:w-56 sm:text-right">
                    <SiteStatus site={s} />
                    <div className="text-xs text-muted">Last change {timeAgo(s.last_change_at)}</div>
                    <div className="text-xs text-muted" title={s.last_checked_at ? dateTime(s.last_checked_at) : undefined}>
                      Checked {timeAgo(s.last_checked_at)}
                    </div>
                  </div>
                </Link>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
