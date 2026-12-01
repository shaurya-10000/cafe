"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";

import { useSupabaseClient } from "@/utils/supabase/client";

interface OpsHealthRow {
  check_name: string;
  ok: boolean;
  detail: string;
}

interface StripeEventRow {
  id: string;
  event_type: string;
  status: string;
  detail: string | null;
  attempts: number;
  order_id: string | null;
  received_at: string;
}

interface AuditLogRow {
  id: number;
  occurred_at: string;
  actor_id: string | null;
  actor_kind: string;
  table_name: string;
  record_id: string | null;
  action: "insert" | "update" | "delete" | string;
  changes: Record<string, unknown> | null;
}

const TABLE_FILTERS = [
  "all",
  "orders",
  "bookings",
  "catalog_items",
  "business_settings",
  "business_locations",
  "coupons",
  "game_rewards",
  "profiles",
] as const;

export function AuditTab() {
  const supabase = useSupabaseClient();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [health, setHealth] = useState<OpsHealthRow[]>([]);
  const [stripeFailures, setStripeFailures] = useState<StripeEventRow[]>([]);
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [tableFilter, setTableFilter] = useState<string>("all");
  const [search, setSearch] = useState("");

  const loadAll = useCallback(
    async (isManual = false) => {
      if (isManual) setRefreshing(true);
      else setLoading(true);

      try {
        const [healthRes, stripeRes, logsRes] = await Promise.all([
          supabase.rpc("ops_health"),
          supabase.rpc("admin_stripe_events", {
            p_status: "failed",
            p_limit: 25,
          }),
          supabase
            .from("audit_log")
            .select(
              "id, occurred_at, actor_id, actor_kind, table_name, record_id, action, changes",
            )
            .order("occurred_at", { ascending: false })
            .limit(100),
        ]);

        if (!healthRes.error && Array.isArray(healthRes.data)) {
          setHealth(healthRes.data as OpsHealthRow[]);
        }
        if (!stripeRes.error && Array.isArray(stripeRes.data)) {
          setStripeFailures(stripeRes.data as StripeEventRow[]);
        }
        if (!logsRes.error && Array.isArray(logsRes.data)) {
          setLogs(logsRes.data as AuditLogRow[]);
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [supabase],
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((row) => {
      if (tableFilter !== "all" && row.table_name !== tableFilter) {
        return false;
      }
      if (!q) return true;
      return (
        row.table_name.toLowerCase().includes(q) ||
        row.action.toLowerCase().includes(q) ||
        (row.record_id ?? "").toLowerCase().includes(q) ||
        (row.actor_id ?? "").toLowerCase().includes(q) ||
        JSON.stringify(row.changes ?? {}).toLowerCase().includes(q)
      );
    });
  }, [logs, search, tableFilter]);

  return (
    <div className="mx-auto max-w-7xl space-y-8 pb-24">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-cafe-border pb-6">
        <div>
          <h1 className="flex items-center gap-3 text-3xl font-semibold tracking-tighter text-cafe-fg md:text-4xl">
            <ShieldCheck
              size={28}
              className="text-cafe-accent"
              aria-hidden="true"
            />
            Audit &amp; Ops Health
          </h1>
          <p className="mt-1 text-[10px] font-bold uppercase tracking-widest text-gray-500">
            System checks, Stripe triage, and immutable audit trail
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadAll(true)}
          disabled={refreshing}
          className="inline-flex items-center gap-2 rounded-full border border-cafe-border bg-cafe-card px-4 py-2 text-[10px] font-black uppercase tracking-widest text-cafe-fg transition-colors hover:bg-cafe-fg/5 disabled:opacity-50"
        >
          {refreshing ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw size={13} aria-hidden="true" />
          )}
          Refresh
        </button>
      </header>

      {loading ? (
        <div className="flex items-center justify-center py-24">
          <Loader2
            size={28}
            className="animate-spin text-cafe-accent"
            aria-hidden="true"
          />
          <span className="sr-only">Loading audit logs...</span>
        </div>
      ) : (
        <>
          {/* Ops Health Grid */}
          <section className="space-y-4">
            <h2 className="flex items-center gap-2 text-xs font-black uppercase tracking-widest text-gray-500">
              <Activity size={14} className="text-cafe-accent" aria-hidden="true" />
              Ops Health Checks
            </h2>

            {health.length === 0 ? (
              <p className="rounded-2xl border border-cafe-border bg-cafe-card p-4 text-xs text-gray-500">
                No ops health data available.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {health.map((item) => (
                  <div
                    key={item.check_name}
                    className="flex items-start gap-3 rounded-2xl border border-cafe-border bg-cafe-card p-4"
                  >
                    {item.ok ? (
                      <CheckCircle2
                        size={17}
                        className="mt-0.5 shrink-0 text-emerald-500"
                        aria-hidden="true"
                      />
                    ) : (
                      <AlertTriangle
                        size={17}
                        className="mt-0.5 shrink-0 text-red-500"
                        aria-hidden="true"
                      />
                    )}
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs font-bold text-cafe-fg">
                        {item.check_name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-gray-500">
                        {item.detail}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Failed Stripe Events */}
          {stripeFailures.length > 0 && (
            <section className="space-y-4">
              <h2 className="flex items-center gap-2 text-xs font-black uppercase tracking-widest text-red-500">
                <AlertTriangle size={14} aria-hidden="true" />
                Failed Stripe Events ({stripeFailures.length})
              </h2>

              <div className="space-y-2 rounded-3xl border border-red-500/20 bg-red-500/5 p-4">
                {stripeFailures.map((evt) => (
                  <div
                    key={evt.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-500/10 bg-cafe-card p-3 text-xs"
                  >
                    <div>
                      <p className="font-mono font-bold text-cafe-fg">
                        {evt.event_type}{" "}
                        <span className="text-gray-400">({evt.id})</span>
                      </p>
                      {evt.detail && (
                        <p className="mt-0.5 text-red-500">{evt.detail}</p>
                      )}
                    </div>
                    <span className="font-mono text-[10px] text-gray-500">
                      {new Date(evt.received_at).toLocaleString()} · attempts:{" "}
                      {evt.attempts}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Audit Log Feed */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h2 className="text-xs font-black uppercase tracking-widest text-gray-500">
                Recent Audit Trail ({filteredLogs.length})
              </h2>

              <div className="flex flex-wrap items-center gap-3">
                <select
                  aria-label="Filter by table"
                  value={tableFilter}
                  onChange={(e) => setTableFilter(e.target.value)}
                  className="rounded-xl border border-cafe-border bg-cafe-card px-3 py-2 text-xs font-bold text-cafe-fg outline-none"
                >
                  {TABLE_FILTERS.map((tbl) => (
                    <option key={tbl} value={tbl}>
                      {tbl === "all" ? "All Tables" : tbl}
                    </option>
                  ))}
                </select>

                <div className="relative">
                  <Search
                    size={14}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search ID, actor, field..."
                    aria-label="Search audit logs"
                    className="rounded-xl border border-cafe-border bg-cafe-card py-2 pl-9 pr-3 text-xs text-cafe-fg outline-none focus:ring-1 focus:ring-cafe-accent"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-3 rounded-[2rem] border border-cafe-border bg-cafe-card p-4">
              {filteredLogs.length === 0 ? (
                <p className="py-12 text-center text-xs font-bold text-gray-500">
                  No audit log entries match your filter.
                </p>
              ) : (
                filteredLogs.map((log) => (
                  <div
                    key={log.id}
                    className="space-y-2 rounded-2xl border border-cafe-border/70 bg-cafe-bg/50 p-4 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[9px] font-black uppercase tracking-wider ${
                            log.action === "delete"
                              ? "bg-red-500/10 text-red-500"
                              : log.action === "insert"
                                ? "bg-emerald-500/10 text-emerald-500"
                                : "bg-amber-500/10 text-amber-500"
                          }`}
                        >
                          {log.action}
                        </span>
                        <span className="font-mono font-bold text-cafe-fg">
                          {log.table_name}
                        </span>
                        {log.record_id && (
                          <span className="font-mono text-[10px] text-gray-500">
                            #{log.record_id.slice(0, 8)}
                          </span>
                        )}
                        <span className="rounded-md bg-cafe-fg/5 px-2 py-0.5 text-[10px] font-bold uppercase text-gray-500">
                          {log.actor_kind}
                        </span>
                      </div>

                      <span className="font-mono text-[10px] text-gray-500">
                        {new Date(log.occurred_at).toLocaleString()}
                      </span>
                    </div>

                    {log.changes && Object.keys(log.changes).length > 0 && (
                      <pre className="overflow-x-auto rounded-xl bg-cafe-fg/[0.03] p-2.5 font-mono text-[11px] text-gray-500 dark:text-zinc-400">
                        {JSON.stringify(log.changes, null, 2)}
                      </pre>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}