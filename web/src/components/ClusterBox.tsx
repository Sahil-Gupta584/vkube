import {
  Camera,
  Cpu,
  GitFork,
  HardDrive,
  Moon,
  Network,
  RotateCcw,
  Server,
  ShieldAlert,
  Sun,
} from "lucide-react";
import type {
  ClusterNode,
  ClusterRecord,
  ClusterSnapshot,
  NodeRamSample,
} from "../../../src/types";
import { formatBytes, formatMs } from "../lib/format";

interface Props {
  cluster: ClusterRecord;
  snapshots: readonly ClusterSnapshot[];
  parentSnapshot?: ClusterSnapshot;
  ramNodes: ReadonlyMap<string, NodeRamSample>;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onSave: () => void;
  onFork: (snapshotName?: string) => void;
  onRollback: (snapshotName: string) => void;
  onSleep: () => void;
  onWake: () => void;
}

function statusDotColor(status: ClusterRecord["status"]): string {
  if (status === "running") return "bg-emerald-400";
  if (status === "degraded" || status === "error") return "bg-red-400";
  if (status === "sleeping") return "bg-zinc-500";
  return "bg-amber-400";
}

function statusBadgeStyle(status: ClusterRecord["status"]): string {
  if (status === "running") return "border-emerald-500/25 bg-emerald-500/10 text-emerald-300";
  if (status === "degraded" || status === "error") return "border-red-500/30 bg-red-500/10 text-red-300";
  if (status === "sleeping") return "border-zinc-500/30 bg-zinc-500/10 text-zinc-300";
  return "border-amber-500/30 bg-amber-500/10 text-amber-300";
}

function VmCard({
  node,
  ram,
  clusterStatus,
}: {
  node: ClusterNode;
  ram?: NodeRamSample;
  clusterStatus: ClusterRecord["status"];
}) {
  const isServer = node.role === "server";
  const isSlept = node.phase === "hibernated";
  const isBroken = clusterStatus === "degraded" || !node.k3sReady;
  const exact = ram?.exact ?? false;
  const privatePct = exact
    ? Math.min(100, ((ram?.privateBytes ?? 0) / Math.max(node.memoryBytes, 1)) * 100)
    : 0;
  const sharedPct = exact
    ? Math.min(100 - privatePct, ((ram?.sharedBytes ?? 0) / Math.max(node.memoryBytes, 1)) * 100)
    : 0;

  return (
    <div
      className={`relative w-[240px] shrink-0 rounded-xl border bg-[#161a22] p-3.5 transition-colors duration-150 ${
        isBroken && !isSlept
          ? "border-red-500/45"
          : isSlept
            ? "border-[#232834] opacity-70"
            : isServer
              ? "border-[#31394a] hover:border-[#49546b]"
              : "border-[#232834] hover:border-[#3c4558]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
              isServer
                ? "border-[#3b4457] bg-[#202632] text-[#f0f2f6]"
                : "border-[#282f3c] bg-[#13161d] text-[#8c95a6]"
            }`}
          >
            {isServer ? (
              <Server className="h-3.5 w-3.5" />
            ) : (
              <HardDrive className="h-3.5 w-3.5" />
            )}
          </div>
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold tracking-tight text-[#f0f2f6]">
              {node.logicalName}
            </div>
            <div className="text-[11px] text-[#757f92]">
              {isServer ? "Control plane" : "Worker"}
            </div>
          </div>
        </div>
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            isSlept
              ? "bg-zinc-500"
              : isBroken
                ? "bg-red-400"
                : "bg-emerald-400 dot-pulse"
          }`}
          title={isSlept ? "Hibernated" : isBroken ? "Degraded" : "Ready"}
        />
      </div>

      <div className="mt-3 flex items-center justify-between text-[11px] tabular-nums">
        <span className="font-mono text-[#d0d6e0]">{node.ip ?? "no-ip"}</span>
        <span className="inline-flex items-center gap-1 text-[#8c95a6]">
          <Cpu className="h-3 w-3 text-[#656f82]" />
          {node.cpus} vCPU · {formatBytes(node.memoryBytes)}
        </span>
      </div>

      <div className="mt-3">
        <div className="flex items-center justify-between text-[11px] mb-1">
          <span className="text-[#6e788a]">{isSlept ? "Hibernated" : "Memory"}</span>
          <span className="font-mono text-[10px] text-[#a6b0c2] tabular-nums">
            {isSlept
              ? "0 B"
              : exact
                ? `${formatBytes(ram?.privateBytes ?? 0)} used`
                : formatBytes(node.memoryBytes)}
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#242a36] flex">
          {!isSlept && exact && (
            <>
              <div
                className="h-full bg-[#dce1eb] transition-[width] duration-300 motion-reduce:transition-none"
                style={{ width: `${privatePct}%` }}
              />
              <div
                className="h-full bg-emerald-400/85 transition-[width] duration-300 motion-reduce:transition-none"
                style={{ width: `${sharedPct}%` }}
              />
            </>
          )}
          {!isSlept && !exact && (
            <div className="h-full w-full bg-[#303747]" />
          )}
        </div>
      </div>

      <div className="mt-2.5 truncate font-mono text-[10px] text-[#5e6677]">
        {node.machineId}
      </div>
    </div>
  );
}

export function ClusterBox({
  cluster,
  snapshots,
  parentSnapshot,
  ramNodes,
  selected,
  busy,
  onSelect,
  onSave,
  onFork,
  onRollback,
  onSleep,
  onWake,
}: Props) {
  const serverNode = cluster.nodes.find((n) => n.role === "server") ?? cluster.nodes[0];
  const workerNodes = cluster.nodes.filter((n) => n !== serverNode);
  const isSlept = cluster.status === "sleeping";
  const isDegraded = cluster.status === "degraded";
  const totalProvisioned = cluster.nodes.reduce((sum, n) => sum + n.memoryBytes, 0);
  const latestSnap = snapshots[0];

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`group rounded-2xl border p-5 text-left cursor-pointer transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f0f2f6]/35 ${
        selected
          ? "border-[#4b566d] bg-[#12151d] shadow-[0_0_0_1px_rgba(240,242,246,0.06)]"
          : isDegraded
            ? "border-red-500/45 bg-[#131015] hover:border-red-400/65"
            : "border-dashed border-[#2f3646] bg-[#101217]/95 hover:border-[#465066] hover:bg-[#12151c]"
      }`}
    >
      {/* Enclosure Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5 border-b border-[#1f2430]">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotColor(cluster.status)} ${
              cluster.status === "running" ? "dot-pulse" : ""
            }`}
          />
          <span className="text-[15px] font-semibold tracking-tight text-[#f0f2f6]">
            {cluster.name}
          </span>
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize ${statusBadgeStyle(cluster.status)}`}
          >
            {cluster.status}
          </span>
          {cluster.parentCluster && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[#2c3445] bg-[#171b24] px-2.5 py-0.5 text-[11px] text-[#b4bdd0]">
              <GitFork className="h-3 w-3 text-emerald-400" />
              Forked from{" "}
              <span className="font-medium text-[#f0f2f6]">
                {cluster.parentCluster}@{cluster.parentSnapshotName ?? "point"}
              </span>
              {parentSnapshot ? (
                <span className="font-mono text-[10px] text-[#757f92]">
                  · {formatMs(parentSnapshot.captureMs)}
                </span>
              ) : null}
            </span>
          )}
          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#757f92]">
            <Network className="h-3 w-3 text-[#5e6677]" />
            {cluster.networkId.slice(0, 14)}
          </span>
          {isDegraded && (
            <span className="inline-flex items-center gap-1 rounded-full border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-300">
              <ShieldAlert className="h-3 w-3" /> CoreDNS outage
            </span>
          )}
        </div>

        {/* Clean action toolbar */}
        <div
          className="flex items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            disabled={busy || cluster.status !== "running"}
            onClick={onSave}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a3140] bg-[#171b24] px-2.5 py-1.5 text-xs font-medium text-[#d4dae6] hover:border-[#465066] hover:text-white disabled:opacity-35 cursor-pointer"
            title="Capture snapshot"
          >
            <Camera className="h-3.5 w-3.5" /> Save
          </button>
          <button
            disabled={busy || (!latestSnap && !cluster.parentSnapshotId)}
            onClick={() => onFork(latestSnap?.name)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a3140] bg-[#171b24] px-2.5 py-1.5 text-xs font-medium text-[#d4dae6] hover:border-[#465066] hover:text-white disabled:opacity-35 cursor-pointer"
            title="Fork cluster into new isolated network"
          >
            <GitFork className="h-3.5 w-3.5" /> Fork
          </button>
          {(latestSnap || cluster.parentSnapshotName) && (
            <button
              disabled={busy}
              onClick={() => onRollback((latestSnap?.name ?? cluster.parentSnapshotName)!)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a3140] bg-[#171b24] px-2.5 py-1.5 text-xs font-medium text-[#d4dae6] hover:border-amber-400/50 hover:text-amber-300 disabled:opacity-35 cursor-pointer"
              title="Roll back cluster to saved snapshot"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Rollback
            </button>
          )}
          <button
            disabled={busy}
            onClick={isSlept ? onWake : onSleep}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a3140] bg-[#171b24] px-2.5 py-1.5 text-xs font-medium text-[#d4dae6] hover:border-[#465066] hover:text-white disabled:opacity-35 cursor-pointer"
            title={isSlept ? "Wake cluster" : "Hibernate cluster"}
          >
            {isSlept ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            {isSlept ? "Wake" : "Sleep"}
          </button>
        </div>
      </div>

      {/* VMs inside cluster box */}
      <div className="mt-4 flex flex-wrap items-center gap-0">
        {serverNode && (
          <VmCard
            node={serverNode}
            ram={ramNodes.get(serverNode.machineId)}
            clusterStatus={cluster.status}
          />
        )}

        {workerNodes.length > 0 && (
          <div className="flex items-center">
            <svg
              width="52"
              height="24"
              viewBox="0 0 52 24"
              className="shrink-0 overflow-visible"
              aria-hidden="true"
            >
              <line
                x1="0"
                y1="12"
                x2="52"
                y2="12"
                stroke={isSlept ? "#2d3340" : isDegraded ? "#ef4444" : "#34d399"}
                strokeOpacity={isSlept ? 0.5 : 0.7}
                strokeWidth="1.5"
                strokeDasharray="4 4"
                className={!isSlept ? "wire-active" : undefined}
              />
              <circle
                cx="2"
                cy="12"
                r="2.5"
                fill={isSlept ? "#3a404d" : isDegraded ? "#ef4444" : "#34d399"}
              />
              <circle
                cx="50"
                cy="12"
                r="2.5"
                fill={isSlept ? "#3a404d" : isDegraded ? "#ef4444" : "#34d399"}
              />
            </svg>
            <div className="flex flex-wrap gap-3">
              {workerNodes.map((w) => (
                <VmCard
                  key={w.machineId}
                  node={w}
                  ram={ramNodes.get(w.machineId)}
                  clusterStatus={cluster.status}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Footer: specs + snapshots + latest timing */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[#1c212c] text-[11px] text-[#757f92]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[#8c95a6]">{cluster.k3sVersion}</span>
          <span className="text-[#373f50]">·</span>
          <span className="tabular-nums">
            {cluster.nodes.length} VMs ({formatBytes(totalProvisioned)} assigned)
          </span>
          {snapshots.length > 0 && (
            <>
              <span className="text-[#373f50]">·</span>
              {snapshots.map((s) => (
                <button
                  key={s.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    onFork(s.name);
                  }}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#2a3140] bg-[#161a22] px-2 py-0.5 text-[11px] text-[#c2cada] hover:border-emerald-400/50 hover:text-emerald-300 cursor-pointer"
                  title={`Click to fork from snapshot ${s.name}`}
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  {s.name}
                  <span className="font-mono text-[10px] text-[#757f92]">
                    {formatMs(s.captureMs)}
                  </span>
                </button>
              ))}
            </>
          )}
        </div>
        {cluster.lastAction && cluster.lastActionMs !== undefined && (
          <span className="tabular-nums text-[#8c95a6]">
            {cluster.lastAction}{" "}
            <span className="font-mono font-medium text-[#f0f2f6]">
              {formatMs(cluster.lastActionMs)}
            </span>
          </span>
        )}
      </div>
    </div>
  );
}
