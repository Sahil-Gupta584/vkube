import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus, RefreshCw } from "lucide-react";
import type { ClusterRecord, NodeRamSample, StateSnapshot } from "../../src/types";
import { ClusterBox } from "./components/ClusterBox";
import { Inspector } from "./components/Inspector";
import { formatBytes } from "./lib/format";

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

interface TreeNode {
  cluster: ClusterRecord;
  children: TreeNode[];
}

function buildForest(clusters: readonly ClusterRecord[]): TreeNode[] {
  const map = new Map<string, TreeNode>();
  for (const c of clusters) map.set(c.name, { cluster: c, children: [] });
  const roots: TreeNode[] = [];
  for (const n of map.values()) {
    const parent = n.cluster.parentCluster ? map.get(n.cluster.parentCluster) : undefined;
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  return roots;
}

export function App() {
  const [state, setState] = useState<StateSnapshot | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await api<StateSnapshot>("/api/state");
      setState(next);
      setError(null);
      setSelectedName((prev) =>
        prev && next.clusters.some((c) => c.name === prev)
          ? prev
          : (next.clusters[0]?.name ?? null),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const es = new EventSource("/api/stream");
    es.onopen = () => setConnected(true);
    es.onmessage = (ev) => {
      try {
        const next = JSON.parse(ev.data) as StateSnapshot;
        setState(next);
        setError(null);
      } catch {
        // Ignore malformed tick
      }
    };
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [refresh]);

  const ramNodes = useMemo(() => {
    const m = new Map<string, NodeRamSample>();
    if (!state) return m;
    for (const n of state.ram.nodes) m.set(n.machineId, n);
    return m;
  }, [state]);

  const forest = useMemo(
    () => (state ? buildForest(state.clusters) : []),
    [state],
  );

  const selectedCluster =
    state?.clusters.find((c) => c.name === selectedName) ?? null;

  const selectedSnaps = useMemo(
    () =>
      selectedCluster && state
        ? state.snapshots.filter((s) => s.clusterName === selectedCluster.name)
        : [],
    [selectedCluster, state],
  );

  const selectedParentSnap = useMemo(
    () =>
      selectedCluster?.parentSnapshotId && state
        ? state.snapshots.find((s) => s.id === selectedCluster.parentSnapshotId)
        : undefined,
    [selectedCluster, state],
  );

  const run = async (cluster: string, fn: () => Promise<unknown>) => {
    setBusy(cluster);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCreate = () => {
    const name = window.prompt("New k3s cluster name:", "staging");
    if (!name) return;
    void run(name, () => api("/api/clusters", { name, nodes: 2, cpus: 1, memoryGiB: 2 }));
  };

  const handleSave = (cluster: string) => {
    const name = window.prompt(
      `Snapshot name for "${cluster}":`,
      `snap-${Date.now().toString(36).slice(-4)}`,
    );
    if (!name) return;
    void run(cluster, () => api(`/api/clusters/${cluster}/save`, { name, pin: true }));
  };

  const handleFork = (source: string, snapshotName?: string) => {
    const name = window.prompt(
      `Name for forked cluster from "${source}":`,
      `fork-${Date.now().toString(36).slice(-4)}`,
    );
    if (!name) return;
    void run(source, () =>
      api(`/api/clusters/${source}/fork`, { name, from: snapshotName }),
    );
  };

  const handleRollback = (cluster: string, snapshotName: string) =>
    void run(cluster, () =>
      api(`/api/clusters/${cluster}/rollback`, { to: snapshotName }),
    );

  const handleSleep = (cluster: string) =>
    void run(cluster, () => api(`/api/clusters/${cluster}/sleep`, {}));

  const handleWake = (cluster: string) =>
    void run(cluster, () => api(`/api/clusters/${cluster}/wake`, {}));

  const handleBreak = (cluster: string) =>
    void run(cluster, () => api(`/api/clusters/${cluster}/break`, {}));

  const handleDestroy = (cluster: string) => {
    if (!window.confirm(`Destroy cluster "${cluster}" and all its disk copies?`)) return;
    void run(cluster, () => api(`/api/clusters/${cluster}/destroy`, {}));
  };

  const renderBranch = (node: TreeNode, depth: number) => {
    const c = node.cluster;
    const snaps = state?.snapshots.filter((s) => s.clusterName === c.name) ?? [];
    const parentSnap = state?.snapshots.find((s) => s.id === c.parentSnapshotId);

    return (
      <div key={c.name} className={depth > 0 ? "pl-8" : undefined}>
        {depth > 0 && (
          <div className="h-6 pl-4 flex items-center" aria-hidden="true">
            <svg width="28" height="24" viewBox="0 0 28 24">
              <path
                d="M1 0 V12 Q1 18 7 18 H26"
                fill="none"
                stroke="#394254"
                strokeWidth="1.5"
              />
              <circle cx="25" cy="18" r="2.5" fill="#34d399" />
            </svg>
          </div>
        )}

        <ClusterBox
          cluster={c}
          snapshots={snaps}
          parentSnapshot={parentSnap}
          ramNodes={ramNodes}
          selected={selectedName === c.name}
          busy={busy === c.name}
          onSelect={() => setSelectedName(c.name)}
          onSave={() => handleSave(c.name)}
          onFork={(snap) => handleFork(c.name, snap)}
          onRollback={(snap) => handleRollback(c.name, snap)}
          onSleep={() => handleSleep(c.name)}
          onWake={() => handleWake(c.name)}
        />

        {node.children.length > 0 && (
          <div className="ml-6 border-l border-[#232834]">
            {node.children.map((child) => renderBranch(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const ramPct = state
    ? Math.min(
        100,
        (state.ram.totalResidentBytes / Math.max(state.ram.totalProvisionedBytes, 1)) * 100,
      )
    : 0;
  const savedPct = state ? Math.round(state.ram.savingsRatio * 100) : 0;

  return (
    <div className="flex min-h-dvh lg:h-dvh flex-col bg-[#0b0c0e] text-[#f0f2f6] overflow-hidden">
      {/* Top bar */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-[#1f2430] bg-[#0f1116] px-5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2.5">
            <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
              <rect
                x="1.5"
                y="1.5"
                width="17"
                height="17"
                rx="4.5"
                fill="#161a22"
                stroke="#394254"
                strokeWidth="1.25"
              />
              <circle cx="6.5" cy="10" r="2" fill="#34d399" />
              <circle cx="13.5" cy="6.5" r="2" fill="#f0f2f6" />
              <circle cx="13.5" cy="13.5" r="2" fill="#8c95a6" />
              <path
                d="M8.5 10 H10.5 Q11.5 10 11.5 6.5 H12 M10.5 10 Q11.5 10 11.5 13.5 H12"
                fill="none"
                stroke="#5e6677"
                strokeWidth="1.2"
              />
            </svg>
            <span className="text-[15px] font-semibold tracking-tight">vkube</span>
          </div>
          <span className="h-4 w-px bg-[#232834]" />
          <span className="truncate font-mono text-xs text-[#757f92]">
            {state?.endpoint ?? "connecting…"}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              connected
                ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300"
                : "border-zinc-500/30 bg-zinc-500/10 text-zinc-400"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connected ? "bg-emerald-400" : "bg-zinc-500"
              }`}
            />
            {connected ? "Connected" : "Offline"}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => void refresh()}
            className="rounded-lg border border-[#2a3140] bg-[#161a22] p-2 text-[#8c95a6] hover:border-[#465066] hover:text-white cursor-pointer"
            title="Refresh"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            disabled={busy !== null}
            onClick={handleCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#f0f2f6] px-3 py-1.5 text-xs font-semibold text-[#0b0c0e] hover:bg-white disabled:opacity-40 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> New cluster
          </button>
        </div>
      </header>

      {/* Main split: Canvas + Inspector */}
      <div className="flex flex-1 min-h-0 flex-col lg:flex-row">
        <main className="topo-grid flex-1 overflow-auto p-6">
          <div className="max-w-5xl space-y-5">
            {error && (
              <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-200">
                {error}
              </div>
            )}

            {/* Clean Overview Cards */}
            {state && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="rounded-xl border border-[#232834] bg-[#101217]/95 px-4 py-3">
                  <div className="text-[11px] font-medium text-[#757f92]">Clusters</div>
                  <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                    <span className="text-xl font-semibold text-[#f0f2f6]">
                      {state.clusters.length}
                    </span>
                    <span className="text-[11px] text-[#757f92]">
                      {state.ram.activeClusters} active · {state.ram.sleepingClusters} slept
                    </span>
                  </div>
                </div>

                <div className="rounded-xl border border-[#232834] bg-[#101217]/95 px-4 py-3">
                  <div className="text-[11px] font-medium text-[#757f92]">Running VMs</div>
                  <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                    <span className="text-xl font-semibold text-[#f0f2f6]">
                      {state.ram.runningVms}
                    </span>
                    <span className="text-[11px] text-[#757f92]">
                      {state.ram.sleepingVms} hibernated
                    </span>
                  </div>
                </div>

                <div className="rounded-xl border border-[#232834] bg-[#101217]/95 px-4 py-3">
                  <div className="text-[11px] font-medium text-[#757f92]">Snapshots</div>
                  <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                    <span className="text-xl font-semibold text-[#f0f2f6]">
                      {state.snapshots.length}
                    </span>
                    <span className="text-[11px] text-[#757f92]">saved points</span>
                  </div>
                </div>

                <div className="rounded-xl border border-[#232834] bg-[#101217]/95 px-4 py-3">
                  <div className="flex items-center justify-between text-[11px] font-medium text-[#757f92]">
                    <span>Host RAM</span>
                    <span className="text-emerald-400 tabular-nums">
                      {savedPct}% saved
                    </span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                    <span className="text-xl font-semibold text-[#f0f2f6]">
                      {formatBytes(state.ram.totalResidentBytes)}
                    </span>
                    <span className="font-mono text-[11px] text-[#6e788a]">
                      / {formatBytes(state.ram.totalProvisionedBytes)}
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#222733]">
                    <div
                      className="h-full bg-emerald-400 transition-[width] duration-300 motion-reduce:transition-none"
                      style={{ width: `${ramPct}%` }}
                    />
                  </div>
                </div>
              </div>
            )}

            {state && forest.length === 0 && (
              <div className="rounded-2xl border border-dashed border-[#2f3646] bg-[#101217] px-8 py-14 text-center">
                <p className="text-sm font-medium text-[#d4dae6]">No clusters yet</p>
                <p className="mt-1.5 text-xs text-[#757f92]">
                  Click New cluster or run{" "}
                  <code className="rounded bg-[#191d26] px-1.5 py-0.5 font-mono text-[#f0f2f6]">
                    vkube create staging --nodes 2
                  </code>
                </p>
              </div>
            )}

            <div className="space-y-2">
              {forest.map((root) => renderBranch(root, 0))}
            </div>
          </div>
        </main>

        {state && (
          <Inspector
            cluster={selectedCluster}
            snapshots={selectedSnaps}
            parentSnapshot={selectedParentSnap}
            events={state.events}
            busy={busy !== null}
            onClose={() => setSelectedName(null)}
            onSave={handleSave}
            onFork={handleFork}
            onRollback={handleRollback}
            onSleep={handleSleep}
            onWake={handleWake}
            onBreak={handleBreak}
            onDestroy={handleDestroy}
          />
        )}
      </div>
    </div>
  );
}
