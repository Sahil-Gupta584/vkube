export type NodeRole = "server" | "worker";

export type ClusterStatus =
  | "creating"
  | "running"
  | "saving"
  | "sleeping"
  | "waking"
  | "rolling-back"
  | "degraded"
  | "error";

/** A Virtax machine phase, or `missing` when the machine recorded in state no longer exists. */
export type NodePhase = "stopped" | "running" | "paused" | "hibernated" | "missing";

export interface ClusterNode {
  /** Logical node slot in the cluster (e.g. "cp-1", "w-1"). */
  readonly logicalName: string;
  /**
   * The Kubernetes node name k3s registers. It stays the same across save, fork and rollback,
   * so pods and local-path volumes bound to a node keep working in every copy of the cluster.
   * Absent in state written by vkube 0.1.3 and earlier (see `nodeNameOf`).
   */
  readonly nodeName?: string;
  readonly role: NodeRole;
  readonly machineId: string;
  readonly machineName: string;
  readonly ip?: string;
  readonly worker?: string;
  readonly phase: NodePhase;
  readonly cpus: number;
  readonly memoryBytes: number;
  /** Latest known k3s readiness check result. */
  readonly k3sReady: boolean;
}

export interface SnapshotNodePoint {
  readonly logicalName: string;
  /** Kubernetes node name at capture time. Absent in snapshots taken by vkube 0.1.3 and earlier. */
  readonly nodeName?: string;
  readonly role: NodeRole;
  readonly pointId: string;
  readonly sourceMachineId: string;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly diskIds: Readonly<Record<string, string>>;
}

export interface ClusterSnapshot {
  readonly id: string;
  readonly name: string;
  readonly clusterName: string;
  readonly note?: string;
  readonly createdAt: string;
  readonly captureMs: number;
  readonly pinned: boolean;
  readonly nodes: readonly SnapshotNodePoint[];
}

export interface ClusterRecord {
  readonly name: string;
  readonly networkId: string;
  readonly networkName: string;
  readonly image: string;
  readonly status: ClusterStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly parentCluster?: string;
  readonly parentSnapshotId?: string;
  readonly parentSnapshotName?: string;
  readonly k3sVersion: string;
  readonly k3sToken: string;
  readonly kubeconfigPath?: string;
  readonly lastActionMs?: number;
  readonly lastAction?: string;
  readonly notes?: string;
  readonly nodes: readonly ClusterNode[];
}

export type EventKind =
  | "create"
  | "save"
  | "fork"
  | "rollback"
  | "sleep"
  | "wake"
  | "destroy"
  | "break"
  | "health";

export interface ForkEvent {
  readonly id: string;
  readonly kind: EventKind;
  readonly clusterName: string;
  readonly message: string;
  readonly durationMs?: number;
  readonly ok: boolean;
  readonly at: string;
}

export interface NodeRamSample {
  readonly machineId: string;
  readonly clusterName: string;
  readonly logicalName: string;
  readonly role: NodeRole;
  readonly phase: NodePhase;
  readonly provisionedBytes: number;
  /** Private (unique/dirty) RAM attributed to this VM in bytes. */
  readonly privateBytes: number;
  /** Copy-on-write shared RAM pages in bytes. */
  readonly sharedBytes: number;
  /** True when private/shared bytes came directly from this VM's /proc smaps_rollup. */
  readonly exact: boolean;
}

export type MetricsSource = "proc-smaps" | "virtax-api";

export interface RamSummary {
  readonly source: MetricsSource;
  readonly collectedAt: string;
  readonly totalProvisionedBytes: number;
  readonly totalResidentBytes: number;
  readonly totalSharedBytes: number;
  readonly totalPrivateBytes: number;
  readonly savedBytes: number;
  readonly savingsRatio: number;
  readonly activeClusters: number;
  readonly sleepingClusters: number;
  readonly runningVms: number;
  readonly sleepingVms: number;
  readonly nodes: readonly NodeRamSample[];
}

export interface DiskUsageSummary {
  readonly totalVirtualBytes: number;
  readonly totalOwnBytes: number;
  readonly savedBytes: number;
}

export interface StateSnapshot {
  readonly endpoint: string;
  readonly clusters: readonly ClusterRecord[];
  readonly snapshots: readonly ClusterSnapshot[];
  readonly events: readonly ForkEvent[];
  readonly ram: RamSummary;
  readonly disk: DiskUsageSummary;
}

export interface VKubeStateFile {
  version: 1;
  clusters: ClusterRecord[];
  snapshots: ClusterSnapshot[];
  events: ForkEvent[];
}
