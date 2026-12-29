import {
  Camera,
  GitFork,
  Moon,
  RotateCcw,
  Skull,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type {
  ClusterRecord,
  ClusterSnapshot,
  ForkEvent,
} from "../../../src/types";
import { formatBytes, formatMs, formatRelative } from "../lib/format";

interface Props {
  cluster: ClusterRecord | null;
  snapshots: readonly ClusterSnapshot[];
  parentSnapshot?: ClusterSnapshot;
  events: readonly ForkEvent[];
  busy: boolean;
  onClose: () => void;
  onSave: (cluster: string) => void;
  onFork: (cluster: string, snap?: string) => void;
  onRollback: (cluster: string, snap: string) => void;
  onSleep: (cluster: string) => void;
  onWake: (cluster: string) => void;
  onBreak: (cluster: string) => void;
  onDestroy: (cluster: string) => void;
}

export function Inspector({
  cluster,
  snapshots,
  parentSnapshot,
  events,
  busy,
  onClose,
  onSave,
  onFork,
  onRollback,
  onSleep,
  onWake,
  onBreak,
  onDestroy,
}: Props) {
  return (
    <aside className="flex h-full w-full lg:w-[336px] shrink-0 flex-col border-t lg:border-t-0 lg:border-l border-[#1f2430] bg-[#0f1116]">
      {cluster ? (
        <div className="border-b border-[#1f2430] p-4 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-[#6e788a]">
                Selected cluster
              </div>
              <h2 className="mt-0.5 text-lg font-semibold tracking-tight text-[#f0f2f6]">
                {cluster.name}
              </h2>
              <p className="mt-0.5 font-mono text-[11px] text-[#757f92]">
                {cluster.networkId}
              </p>
            </div>
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-[#6e788a] hover:bg-[#191d26] hover:text-[#f0f2f6] cursor-pointer"
              title="Close inspector"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <dl className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border border-[#202632] bg-[#14171f] px-3 py-2">
              <dt className="text-[11px] text-[#6e788a]">Status</dt>
              <dd className="mt-0.5 font-semibold capitalize text-[#f0f2f6]">
                {cluster.status}
              </dd>
            </div>
            <div className="rounded-lg border border-[#202632] bg-[#14171f] px-3 py-2">
              <dt className="text-[11px] text-[#6e788a]">Assigned RAM</dt>
              <dd className="mt-0.5 font-mono font-medium text-[#f0f2f6] tabular-nums">
                {formatBytes(cluster.nodes.reduce((s, n) => s + n.memoryBytes, 0))}
              </dd>
            </div>
            {cluster.parentCluster && (
              <div className="col-span-2 rounded-lg border border-[#202632] bg-[#14171f] px-3 py-2">
                <dt className="text-[11px] text-[#6e788a]">Fork origin</dt>
                <dd className="mt-0.5 font-medium text-[#d4dae6]">
                  {cluster.parentCluster}
                  {cluster.parentSnapshotName ? `@${cluster.parentSnapshotName}` : ""}
                </dd>
              </div>
            )}
          </dl>

          <div className="grid grid-cols-2 gap-2">
            <button
              disabled={busy || cluster.status !== "running"}
              onClick={() => onSave(cluster.name)}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2b3242] bg-[#171b24] px-3 py-2 text-xs font-medium text-[#e5e9f2] hover:border-[#465066] disabled:opacity-35 cursor-pointer"
            >
              <Camera className="h-3.5 w-3.5" /> Save snapshot
            </button>
            <button
              disabled={busy || (snapshots.length === 0 && !parentSnapshot)}
              onClick={() => onFork(cluster.name, (snapshots[0] ?? parentSnapshot)?.name)}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#f0f2f6] px-3 py-2 text-xs font-semibold text-[#0b0c0e] hover:bg-white disabled:opacity-35 cursor-pointer"
            >
              <GitFork className="h-3.5 w-3.5" /> Fork
            </button>
            {(snapshots[0] ?? parentSnapshot) && (
              <button
                disabled={busy}
                onClick={() =>
                  onRollback(cluster.name, (snapshots[0] ?? parentSnapshot)!.name)
                }
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2b3242] bg-[#171b24] px-3 py-2 text-xs font-medium text-[#d4dae6] hover:border-amber-400/50 hover:text-amber-300 disabled:opacity-35 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" /> Rollback
              </button>
            )}
            <button
              disabled={busy}
              onClick={() =>
                cluster.status === "sleeping"
                  ? onWake(cluster.name)
                  : onSleep(cluster.name)
              }
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2b3242] bg-[#171b24] px-3 py-2 text-xs font-medium text-[#d4dae6] hover:border-[#465066] disabled:opacity-35 cursor-pointer"
            >
              {cluster.status === "sleeping" ? (
                <>
                  <Sun className="h-3.5 w-3.5" /> Wake
                </>
              ) : (
                <>
                  <Moon className="h-3.5 w-3.5" /> Sleep
                </>
              )}
            </button>
            {cluster.parentCluster && cluster.status === "running" && (
              <button
                disabled={busy}
                onClick={() => onBreak(cluster.name)}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-35 cursor-pointer"
              >
                <Skull className="h-3.5 w-3.5" /> Break CoreDNS
              </button>
            )}
            <button
              disabled={busy}
              onClick={() => onDestroy(cluster.name)}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2b3242] bg-[#171b24] px-3 py-2 text-xs font-medium text-[#9aa4b7] hover:border-red-500/45 hover:text-red-300 disabled:opacity-35 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" /> Destroy
            </button>
          </div>
        </div>
      ) : (
        <div className="border-b border-[#1f2430] px-4 py-3 text-xs text-[#6e788a]">
          Click any cluster box on the canvas to inspect or run actions.
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4">
        <div className="mb-3 flex items-center justify-between text-[11px]">
          <span className="font-medium uppercase tracking-wider text-[#6e788a]">
            Activity
          </span>
          <span className="font-mono text-[#5e6677]">{events.length}</span>
        </div>
        {events.length === 0 ? (
          <p className="text-xs text-[#5e6677]">No operations recorded yet.</p>
        ) : (
          <ul className="space-y-2.5 text-xs">
            {events.map((e) => (
              <li
                key={e.id}
                className="relative pl-4 border-l border-[#232834] pb-1"
              >
                <span
                  className={`absolute -left-[4px] top-1.5 h-1.5 w-1.5 rounded-full ${
                    e.ok ? "bg-emerald-400" : "bg-red-400"
                  }`}
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[#e5e9f2]">
                    {e.clusterName}
                    <span className="ml-1.5 font-normal text-[#757f92]">{e.kind}</span>
                  </span>
                  <span className="font-mono text-[10px] text-[#6e788a] tabular-nums">
                    {e.durationMs !== undefined ? `${formatMs(e.durationMs)} · ` : ""}
                    {formatRelative(e.at)}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-[#8c95a6] leading-relaxed">
                  {e.message}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
