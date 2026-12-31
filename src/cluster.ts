import {
  GiB,
  failed,
  id,
  type Arrival,
  type Client,
  type Device,
  type DiskId,
  type Machine,
  type MachineId,
  type NetworkId,
  type OciMachine,
  type PointId,
} from "virtax";
import {
  DEFAULT_BASE_IMAGE,
  DEFAULT_K3S_VERSION,
  bootstrapK3sNode,
  buildLogicalNodes,
  fetchKubeconfig,
  generateK3sToken,
  injectBreakFault,
  legacyNodeName,
  quiesceBeforeCapture,
  rebindForkedNode,
  waitForClusterHealthy,
  type ClusterHealth,
} from "./k3s.js";
import { collectDiskSummary, collectRamSummary } from "./metrics.js";
import type { StateStore } from "./store.js";
import type {
  ClusterNode,
  ClusterRecord,
  ClusterSnapshot,
  ClusterStatus,
  NodePhase,
  SnapshotNodePoint,
  StateSnapshot,
} from "./types.js";

/** How long a whole-cluster wake waits for each VM before reporting it as failed. */
const WAKE_TIMEOUT_MS = 120_000;
/** How long a new VM may take to reach `running` before the operation gives up and cleans up. */
const START_TIMEOUT_MS = 180_000;

function ipOf(machine: Machine): string | undefined {
  const net = machine.devices.find((d) => d.kind === "net");
  return net?.kind === "net" ? net.ip : undefined;
}

function assertValidName(name: string, label: string): string {
  const trimmed = name.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]?$/.test(trimmed)) {
    throw new Error(`Invalid ${label} "${name}": use lowercase letters, numbers, and hyphens.`);
  }
  return trimmed;
}

/** The Kubernetes node name of a cluster node (state from vkube 0.1.3 and earlier has none). */
function nodeNameOf(clusterName: string, node: { logicalName: string; nodeName?: string }): string {
  return node.nodeName ?? legacyNodeName(clusterName, node.logicalName);
}

/** Retries transient Virtax conflict errors (e.g. disk still being released after a move/capture). */
async function withConflictRetry<T>(fn: () => Promise<T>, retries = 4): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      attempt++;
      if (attempt >= retries || !failed(error, "conflict")) throw error;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}

function describeArrival(arrival: Arrival): string | undefined {
  if ("arrived" in arrival) return undefined;
  if ("calledOff" in arrival) return `called off: ${arrival.why}`;
  return "someone asked for something else of the machine meanwhile";
}

/** Everything an operation made so far, so a failure part-way can remove it again. */
interface Created {
  machines: MachineId[];
  disks: DiskId[];
}

export class VKubeEngine {
  constructor(
    private readonly client: Client,
    private readonly store: StateStore,
    private readonly endpoint: string,
  ) {}

  async init(): Promise<void> {
    await this.store.load();
  }

  /**
   * Compares each cluster in state with its machines on Virtax: records each node's real phase
   * and IP, marks machines that no longer exist as `missing`, and derives the cluster's status.
   */
  async refreshClusters(): Promise<readonly ClusterRecord[]> {
    await this.store.load();
    for (const cluster of this.store.getClusters()) {
      const nodes = await Promise.all(
        cluster.nodes.map(async (node): Promise<ClusterNode> => {
          try {
            const m = await this.client.machine.get(id.machine(node.machineId));
            const ip = ipOf(m) ?? node.ip;
            return {
              ...node,
              phase: m.phase,
              ...(ip ? { ip } : {}),
              ...(m.on ? { worker: m.on } : {}),
            };
          } catch (error) {
            if (failed(error, "missing")) return { ...node, phase: "missing", k3sReady: false };
            throw error;
          }
        }),
      );
      const status = deriveStatus(cluster.status, nodes.map((n) => n.phase));
      const changed =
        status !== cluster.status ||
        nodes.some((n, i) => n.phase !== cluster.nodes[i]!.phase || n.ip !== cluster.nodes[i]!.ip);
      if (changed) {
        await this.store.upsertCluster({ ...cluster, status, nodes });
      }
    }
    return this.store.getClusters();
  }

  async getState(): Promise<StateSnapshot> {
    const clusters = await this.refreshClusters();
    const [ram, disk] = await Promise.all([
      collectRamSummary(clusters),
      collectDiskSummary(this.client),
    ]);
    return {
      endpoint: this.endpoint,
      clusters,
      snapshots: this.store.getSnapshots(),
      events: this.store.getEvents(),
      ram,
      disk,
    };
  }

  /**
   * Creates a fresh multi-VM k3s cluster inside an isolated Virtax private network.
   * Nodes are registered under their logical names (`cp-1`, `w-1`, ...), which every
   * fork and rollback of the cluster keeps.
   */
  async createCluster(options: {
    name: string;
    nodes?: number;
    cpus?: number;
    memoryGiB?: number;
    image?: string;
    k3sVersion?: string;
  }): Promise<ClusterRecord> {
    const start = Date.now();
    const name = assertValidName(options.name, "cluster name");
    if (this.store.getCluster(name)) {
      throw new Error(`Cluster "${name}" already exists.`);
    }

    const nodeCount = options.nodes ?? 3;
    const cpus = options.cpus ?? 2;
    const memoryBytes = GiB(options.memoryGiB ?? 2);
    const image = options.image ?? DEFAULT_BASE_IMAGE;
    const k3sVersion = options.k3sVersion ?? DEFAULT_K3S_VERSION;
    const token = generateK3sToken();

    const networkName = `vk-${name}`;
    const network = await this.client.network.create({
      name: networkName,
      labels: { "vkube.cluster": name },
    });
    const created: Created = { machines: [], disks: [] };

    try {
      const bootTemplate = await this.client.image.oci(image);
      const logicalPlan = buildLogicalNodes(nodeCount);
      const createdNodes: ClusterNode[] = [];
      let serverIp: string | undefined;
      let serverMachineId: MachineId | undefined;

      for (const plan of logicalPlan) {
        const bootCopy = await this.client.disk.copy(
          bootTemplate.disk,
          { name: `${name}-${plan.logicalName}-boot`, labels: { "vkube.cluster": name } },
          { wait: true },
        );
        created.disks.push(bootCopy.id);

        const machine = await this.client.machine.create({
          name: `${name}-${plan.logicalName}`,
          cpus,
          memory: memoryBytes,
          from: { ...bootTemplate, disk: bootCopy.id },
          args: ["sleep", "infinity"],
          labels: { "vkube.cluster": name, "vkube.role": plan.role },
          devices: [
            this.client.machine.device.net({
              name: "eth0",
              network: network.id,
              names: [`${plan.logicalName}.${name}.local`],
            }),
          ],
        });
        created.machines.push(machine.id);

        const running = await this.untilRunning(machine.id);
        const nodeIp = ipOf(running);
        if (!nodeIp) throw new Error(`Machine ${running.id} has no address on ${network.id}.`);

        if (plan.role === "server") {
          serverIp = nodeIp;
          serverMachineId = running.id;
        }

        if (running.kind !== "oci") {
          throw new Error(`Machine ${running.id} is ${running.kind}; vkube needs oci machines.`);
        }
        await bootstrapK3sNode({
          client: this.client,
          machine: running as OciMachine,
          role: plan.role,
          clusterName: name,
          nodeName: plan.logicalName,
          token,
          k3sVersion,
          ...(serverIp && plan.role === "worker" ? { serverIp } : {}),
          nodeIp,
        });

        createdNodes.push({
          logicalName: plan.logicalName,
          nodeName: plan.logicalName,
          role: plan.role,
          machineId: running.id,
          machineName: running.name ?? `${name}-${plan.logicalName}`,
          ip: nodeIp,
          worker: running.on,
          phase: running.phase,
          cpus: running.cpus,
          memoryBytes: running.memory,
          k3sReady: false,
        });
      }

      const health = await waitForClusterHealthy(
        this.client,
        serverMachineId!,
        createdNodes.map((n) => ({ name: n.nodeName!, ip: n.ip! })),
      );
      if (!health.ok) {
        throw new Error(`k3s did not become healthy: ${health.detail}`);
      }
      const kc = await fetchKubeconfig(this.client, serverMachineId!, serverIp!);
      const kubeconfigPath = await this.store.writeKubeconfig(name, kc);

      const durationMs = Date.now() - start;
      const now = new Date().toISOString();
      const record: ClusterRecord = {
        name,
        networkId: network.id,
        networkName,
        image,
        status: "running",
        createdAt: now,
        updatedAt: now,
        k3sVersion,
        k3sToken: token,
        kubeconfigPath,
        lastAction: "create",
        lastActionMs: durationMs,
        nodes: createdNodes.map((n) => ({ ...n, k3sReady: true })),
      };

      await this.store.upsertCluster(record);
      await this.store.recordEvent({
        kind: "create",
        clusterName: name,
        message: `Created ${createdNodes.length}-node k3s cluster on isolated network ${network.id} (${health.detail})`,
        durationMs,
        ok: true,
      });
      return record;
    } catch (error) {
      await this.removeCreated(created, network.id);
      throw error;
    }
  }

  /**
   * Takes a coordinated multi-VM snapshot (one Virtax `point` per node) of a running cluster.
   */
  async saveCluster(options: {
    cluster: string;
    name: string;
    note?: string;
    pin?: boolean;
  }): Promise<ClusterSnapshot> {
    const start = Date.now();
    const cluster = this.requireCluster(options.cluster);
    if (cluster.status !== "running") {
      throw new Error(`Cluster "${cluster.name}" must be running to save a snapshot (is ${cluster.status}).`);
    }
    const snapName = assertValidName(options.name, "snapshot name");
    if (this.store.getSnapshot(snapName, cluster.name)) {
      throw new Error(`Snapshot "${snapName}" already exists on cluster "${cluster.name}".`);
    }

    // 1. Flush every node's page cache, workers first, then the control plane.
    const ordered = [...cluster.nodes].sort((a, b) =>
      a.role === b.role ? 0 : a.role === "worker" ? -1 : 1,
    );
    for (const node of ordered) {
      await quiesceBeforeCapture(this.client, node);
    }

    // 2. Capture all node points in parallel with transient conflict retry.
    const points: PointId[] = [];
    let captured: SnapshotNodePoint[];
    try {
      captured = await Promise.all(
        cluster.nodes.map(async (node): Promise<SnapshotNodePoint> => {
          const machineId = id.machine(node.machineId);
          const point = await withConflictRetry(() =>
            this.client.machine.capture(
              machineId,
              {
                name: `${cluster.name}-${snapName}-${node.logicalName}`,
                labels: {
                  "vkube.cluster": cluster.name,
                  "vkube.snapshot": snapName,
                  "vkube.role": node.role,
                },
              },
              { wait: true },
            ),
          );
          points.push(point.id);
          if (options.pin) {
            await this.client.point.pin(point.id).catch(() => undefined);
          }
          return {
            logicalName: node.logicalName,
            nodeName: nodeNameOf(cluster.name, node),
            role: node.role,
            pointId: point.id,
            sourceMachineId: node.machineId,
            cpus: node.cpus,
            memoryBytes: node.memoryBytes,
            diskIds: { ...point.disks },
          };
        }),
      );
    } catch (error) {
      // A snapshot with only some of its nodes can't be forked from: drop the points it got.
      await Promise.all(points.map((p) => this.client.point.remove(p).catch(() => undefined)));
      throw error;
    }

    const captureMs = Date.now() - start;
    const snapshot: ClusterSnapshot = {
      id: `vks_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: snapName,
      clusterName: cluster.name,
      ...(options.note ? { note: options.note } : {}),
      createdAt: new Date().toISOString(),
      captureMs,
      pinned: Boolean(options.pin),
      nodes: captured,
    };

    await this.store.addSnapshot(snapshot);
    await this.store.upsertCluster({
      ...cluster,
      updatedAt: new Date().toISOString(),
      lastAction: `save:${snapName}`,
      lastActionMs: captureMs,
    });
    await this.store.recordEvent({
      kind: "save",
      clusterName: cluster.name,
      message: `Captured snapshot "${snapName}" (${captured.length} CoW memory+disk points)`,
      durationMs: captureMs,
      ok: true,
    });
    return snapshot;
  }

  /**
   * Forks an entire running k3s cluster from a saved multi-VM snapshot onto a brand-new
   * isolated Virtax private network (preventing split-brain with the parent cluster).
   * The fork keeps the snapshot's node names, so its pods and volumes stay bound.
   */
  async forkCluster(options: {
    source: string;
    name: string;
    fromSnapshot?: string;
  }): Promise<ClusterRecord> {
    const start = Date.now();
    const source = this.requireCluster(options.source);
    const targetName = assertValidName(options.name, "fork name");
    if (this.store.getCluster(targetName)) {
      throw new Error(`Cluster "${targetName}" already exists.`);
    }

    const snap = this.resolveSnapshotForCluster(source, options.fromSnapshot);
    const networkName = `vk-${targetName}`;
    const network = await this.client.network.create({
      name: networkName,
      labels: {
        "vkube.cluster": targetName,
        "vkube.parent": source.name,
      },
    });
    const created: Created = { machines: [], disks: [] };

    try {
      const forkedNodes = await this.spawnNodesFromSnapshot({
        clusterName: targetName,
        token: source.k3sToken,
        networkId: network.id,
        snapshot: snap,
        created,
      });

      const serverNode = forkedNodes.find((n) => n.role === "server") ?? forkedNodes[0]!;
      const health = await this.checkHealth(serverNode, forkedNodes);
      if (!health.ok) {
        throw new Error(`The fork did not become healthy: ${health.detail}`);
      }
      const kubeconfig = await fetchKubeconfig(
        this.client,
        id.machine(serverNode.machineId),
        serverNode.ip!,
      );
      const kubeconfigPath = await this.store.writeKubeconfig(targetName, kubeconfig);

      const durationMs = Date.now() - start;
      const now = new Date().toISOString();
      const record: ClusterRecord = {
        name: targetName,
        networkId: network.id,
        networkName,
        image: source.image,
        status: "running",
        createdAt: now,
        updatedAt: now,
        parentCluster: source.name,
        parentSnapshotId: snap.id,
        parentSnapshotName: snap.name,
        k3sVersion: source.k3sVersion,
        k3sToken: source.k3sToken,
        kubeconfigPath,
        lastAction: `fork@${snap.name}`,
        lastActionMs: durationMs,
        nodes: forkedNodes.map((n) => ({ ...n, k3sReady: true })),
      };

      await this.store.upsertCluster(record);
      await this.store.recordEvent({
        kind: "fork",
        clusterName: targetName,
        message: `Forked ${forkedNodes.length} nodes from ${source.name}@${snap.name} onto isolated network ${network.id} (${health.detail})`,
        durationMs,
        ok: true,
      });
      return record;
    } catch (error) {
      await this.removeCreated(created, network.id);
      throw error;
    }
  }

  /**
   * Rolls a broken/degraded cluster back to a saved snapshot: launches replacement VMs on the
   * cluster's private network, and only once they are healthy removes the old VMs & disks.
   * If the replacements don't become healthy, they are removed and the cluster is left as it was.
   */
  async rollbackCluster(options: {
    cluster: string;
    toSnapshot: string;
  }): Promise<ClusterRecord> {
    const start = Date.now();
    const cluster = this.requireCluster(options.cluster);
    const snap = this.resolveSnapshotForCluster(cluster, options.toSnapshot);

    const oldNodes = [...cluster.nodes];
    const created: Created = { machines: [], disks: [] };
    let replacements: ClusterNode[];
    let health: ClusterHealth;
    try {
      replacements = await this.spawnNodesFromSnapshot({
        clusterName: cluster.name,
        token: cluster.k3sToken,
        networkId: id.network(cluster.networkId),
        snapshot: snap,
        created,
      });
      const serverNode = replacements.find((n) => n.role === "server") ?? replacements[0]!;
      health = await this.checkHealth(serverNode, replacements);
      if (!health.ok) {
        throw new Error(
          `The rolled-back cluster did not become healthy, so the old VMs were kept: ${health.detail}`,
        );
      }
    } catch (error) {
      await this.removeCreated(created);
      throw error;
    }

    const serverNode = replacements.find((n) => n.role === "server") ?? replacements[0]!;
    const kubeconfig = await fetchKubeconfig(
      this.client,
      id.machine(serverNode.machineId),
      serverNode.ip!,
    );
    const kubeconfigPath = await this.store.writeKubeconfig(cluster.name, kubeconfig);

    // Tear down the old nodes only now that the replacements are healthy.
    await this.removeMachinesAndDisks(oldNodes);

    const durationMs = Date.now() - start;
    const updated: ClusterRecord = {
      ...cluster,
      status: "running",
      updatedAt: new Date().toISOString(),
      kubeconfigPath,
      lastAction: `rollback@${snap.name}`,
      lastActionMs: durationMs,
      nodes: replacements.map((n) => ({ ...n, k3sReady: true })),
    };
    await this.store.upsertCluster(updated);
    await this.store.recordEvent({
      kind: "rollback",
      clusterName: cluster.name,
      message: `Rolled back ${oldNodes.length} nodes to snapshot "${snap.name}" (${health.detail})`,
      durationMs,
      ok: true,
    });
    return updated;
  }

  /** Hibernates every VM in a cluster together (0% CPU, RAM freed). */
  async sleepCluster(name: string): Promise<ClusterRecord> {
    const start = Date.now();
    const cluster = this.requireCluster(name);
    if (cluster.status === "sleeping") return cluster;

    const results = await Promise.all(
      cluster.nodes.map(async (node) => ({
        node,
        arrival: await this.client.machine.hibernate(id.machine(node.machineId), { wait: true }),
      })),
    );
    const problems = results
      .map(({ node, arrival }) => {
        const why = describeArrival(arrival);
        return why ? `${node.logicalName}: ${why}` : undefined;
      })
      .filter((p): p is string => p !== undefined);
    if (problems.length > 0) {
      await this.refreshClusters();
      throw new Error(`Could not hibernate every node of "${name}": ${problems.join("; ")}`);
    }

    const durationMs = Date.now() - start;
    const updated: ClusterRecord = {
      ...cluster,
      status: "sleeping",
      updatedAt: new Date().toISOString(),
      lastAction: "sleep",
      lastActionMs: durationMs,
      nodes: cluster.nodes.map((n) => ({ ...n, phase: "hibernated" })),
    };
    await this.store.upsertCluster(updated);
    await this.store.recordEvent({
      kind: "sleep",
      clusterName: name,
      message: `Hibernated all ${cluster.nodes.length} nodes (RAM freed)`,
      durationMs,
      ok: true,
    });
    return updated;
  }

  /**
   * Wakes every hibernated VM in a cluster together and verifies k3s health.
   * Each VM gets `WAKE_TIMEOUT_MS`; one that doesn't wake is reported instead of waited on forever.
   */
  async wakeCluster(name: string): Promise<ClusterRecord> {
    const start = Date.now();
    const cluster = this.requireCluster(name);
    if (cluster.status === "running") return cluster;

    const problems: string[] = [];
    await Promise.all(
      cluster.nodes.map(async (node) => {
        try {
          const arrival = await this.client.machine.wake(id.machine(node.machineId), {
            wait: true,
            signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
          });
          const why = describeArrival(arrival);
          if (why) problems.push(`${node.logicalName}: ${why}`);
        } catch (error) {
          const m = await this.client.machine.get(id.machine(node.machineId)).catch(() => undefined);
          const reason = m?.waiting ?? m?.calledOff?.why ?? (error instanceof Error ? error.message : String(error));
          problems.push(`${node.logicalName}: did not wake within ${WAKE_TIMEOUT_MS / 1000}s (${reason})`);
        }
      }),
    );
    if (problems.length > 0) {
      await this.refreshClusters();
      await this.store.recordEvent({
        kind: "wake",
        clusterName: name,
        message: `Wake failed: ${problems.join("; ")}`,
        durationMs: Date.now() - start,
        ok: false,
      });
      throw new Error(
        `Could not wake every node of "${name}": ${problems.join("; ")}. ` +
          `If a node can't be woken, rebuild the cluster from a snapshot with "vkube rollback ${name} --to <snapshot>".`,
      );
    }

    const serverNode = cluster.nodes.find((n) => n.role === "server") ?? cluster.nodes[0]!;
    const health = await this.checkHealth(serverNode, cluster.nodes, cluster.name);

    const durationMs = Date.now() - start;
    const updated: ClusterRecord = {
      ...cluster,
      status: health.ok ? "running" : "degraded",
      updatedAt: new Date().toISOString(),
      lastAction: "wake",
      lastActionMs: durationMs,
      nodes: cluster.nodes.map((n) => ({ ...n, phase: "running", k3sReady: health.ok })),
    };
    await this.store.upsertCluster(updated);
    await this.store.recordEvent({
      kind: "wake",
      clusterName: name,
      message: `Woke all ${cluster.nodes.length} nodes from hibernation (${health.detail})`,
      durationMs,
      ok: health.ok,
    });
    return updated;
  }

  /** Injects a cluster-wide CoreDNS outage on a cluster (for demoing rollback vs parent). */
  async breakCluster(name: string): Promise<ClusterRecord> {
    const cluster = this.requireCluster(name);
    const serverNode = cluster.nodes.find((n) => n.role === "server") ?? cluster.nodes[0]!;
    await injectBreakFault(this.client, id.machine(serverNode.machineId));

    const updated: ClusterRecord = {
      ...cluster,
      status: "degraded",
      updatedAt: new Date().toISOString(),
      lastAction: "break",
      lastActionMs: 0,
      nodes: cluster.nodes.map((n) => ({ ...n, k3sReady: false })),
    };
    await this.store.upsertCluster(updated);
    await this.store.recordEvent({
      kind: "break",
      clusterName: name,
      message: "Injected CoreDNS nodeSelector outage (parent cluster untouched)",
      ok: false,
    });
    return updated;
  }

  /** Stops and deletes every VM, every disk copy, and the isolated network for a cluster. */
  async destroyCluster(name: string): Promise<void> {
    const start = Date.now();
    const cluster = this.requireCluster(name);
    await this.removeMachinesAndDisks(cluster.nodes);
    await this.client.network.remove(id.network(cluster.networkId)).catch(() => undefined);

    // Clean up snapshots belonging strictly to this cluster.
    for (const snap of [...this.store.getSnapshots(name)]) {
      for (const node of snap.nodes) {
        await this.client.point.remove(id.point(node.pointId)).catch(() => undefined);
      }
      await this.store.removeSnapshot(snap.id);
    }

    await this.store.removeCluster(name);
    await this.store.recordEvent({
      kind: "destroy",
      clusterName: name,
      message: `Destroyed ${cluster.nodes.length} nodes, disk copies, and network ${cluster.networkId}`,
      durationMs: Date.now() - start,
      ok: true,
    });
  }

  /** Runs the health check against a cluster's server, expecting exactly `nodes` at their IPs. */
  private checkHealth(
    serverNode: ClusterNode,
    nodes: readonly ClusterNode[],
    clusterName?: string,
  ): Promise<ClusterHealth> {
    const expected = nodes.map((n) => ({
      name: clusterName ? nodeNameOf(clusterName, n) : n.nodeName!,
      ip: n.ip!,
    }));
    return waitForClusterHealthy(this.client, id.machine(serverNode.machineId), expected);
  }

  private async spawnNodesFromSnapshot(params: {
    clusterName: string;
    token: string;
    networkId: NetworkId;
    snapshot: ClusterSnapshot;
    created: Created;
  }): Promise<ClusterNode[]> {
    const { clusterName, token, networkId, snapshot, created } = params;

    // Create control plane first so we know the new server IP for worker rebinding.
    const ordered = [...snapshot.nodes].sort((a, b) =>
      a.role === b.role ? 0 : a.role === "server" ? -1 : 1,
    );

    const out: ClusterNode[] = [];
    let serverIp: string | undefined;

    for (const snapNode of ordered) {
      const nodeName = nodeNameOf(snapshot.clusterName, snapNode);
      const pointId = id.point(snapNode.pointId) as PointId;
      const point = await this.client.point.get(pointId);
      const bootDiskId = point.disks["boot"];
      if (!bootDiskId) {
        throw new Error(`Point ${pointId} is missing a boot disk.`);
      }

      const suffix = Date.now().toString(36).slice(-4);
      const bootCopy = await withConflictRetry(() =>
        this.client.disk.copy(
          bootDiskId,
          {
            name: `${clusterName}-${snapNode.logicalName}-boot-${suffix}`,
            labels: { "vkube.cluster": clusterName },
          },
          { wait: true },
        ),
      );
      created.disks.push(bootCopy.id);

      // Copy every non-boot block disk attached to the point so Virtax device matching succeeds.
      const devices: Device[] = [];
      for (const existing of point.shape.devices) {
        if (existing.kind === "net") {
          devices.push(
            this.client.machine.device.net({
              name: existing.name,
              network: networkId,
              names: [`${snapNode.logicalName}.${clusterName}.local`],
            }),
          );
        } else if (existing.name !== "boot") {
          const extraId = point.disks[existing.name];
          if (!extraId) continue;
          const extraCopy = await withConflictRetry(() =>
            this.client.disk.copy(extraId, { labels: { "vkube.cluster": clusterName } }, { wait: true }),
          );
          created.disks.push(extraCopy.id);
          devices.push(
            this.client.machine.device.block({
              name: existing.name,
              disk: extraCopy.id,
              ...(existing.mountAt ? { mountAt: existing.mountAt } : {}),
            }),
          );
        }
      }

      if (!devices.some((d) => d.kind === "net")) {
        devices.push(
          this.client.machine.device.net({
            name: "eth0",
            network: networkId,
            names: [`${snapNode.logicalName}.${clusterName}.local`],
          }),
        );
      }

      if (point.kind !== "oci") {
        throw new Error(`Point ${pointId} is ${point.kind}; vkube needs oci machines.`);
      }
      const resumed = await this.client.image.point(point, { disk: bootCopy.id as DiskId });
      const createdMachine = await this.client.machine.create({
        name: `${clusterName}-${snapNode.logicalName}-${suffix}`,
        from: resumed,
        labels: { "vkube.cluster": clusterName, "vkube.role": snapNode.role },
        devices,
      });
      created.machines.push(createdMachine.id);

      const running = await this.untilRunning(createdMachine.id);
      const nodeIp = await this.settledIp(running.id);
      if (snapNode.role === "server") serverIp = nodeIp;
      if (!serverIp) throw new Error(`Snapshot "${snapshot.name}" has no server node.`);

      await rebindForkedNode({
        client: this.client,
        machineId: running.id,
        role: snapNode.role,
        clusterName,
        nodeName,
        token,
        nodeIp,
        serverIp,
      });

      out.push({
        logicalName: snapNode.logicalName,
        nodeName,
        role: snapNode.role,
        machineId: running.id,
        machineName: running.name ?? `${clusterName}-${snapNode.logicalName}`,
        ip: nodeIp,
        worker: running.on,
        phase: running.phase,
        cpus: running.cpus,
        memoryBytes: running.memory,
        k3sReady: false,
      });
    }

    return out;
  }

  /**
   * Waits until a new VM runs, at most `START_TIMEOUT_MS`. A VM Virtax can't start (it retries
   * and backs off for ever) fails the operation with Virtax's own reason instead of hanging it.
   */
  private async untilRunning(machineId: MachineId): Promise<Machine> {
    try {
      return await this.client.machine.until(machineId, "running", {
        signal: AbortSignal.timeout(START_TIMEOUT_MS),
      });
    } catch (error) {
      const m = await this.client.machine.get(machineId).catch(() => undefined);
      const reason = m?.waiting ?? m?.calledOff?.why ?? (error instanceof Error ? error.message : String(error));
      throw new Error(`Machine ${machineId} did not start within ${START_TIMEOUT_MS / 1000}s: ${reason}`);
    }
  }

  /**
   * The address of a machine started from a point, once Virtax and the guest agree on it.
   * Right after the start, the guest can still hold the point's (the parent's) address, and
   * starting k3s then would register the node under the parent's IP.
   */
  private async settledIp(machineId: MachineId): Promise<string> {
    let last = "";
    for (let attempt = 0; attempt < 30; attempt++) {
      const m = await this.client.machine.get(machineId);
      const apiIp = ipOf(m);
      const res = await this.client.machine.exec(machineId, [
        "sh",
        "-c",
        "ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -n 1",
      ]);
      const guestIp = new TextDecoder().decode(res.output).trim();
      if (apiIp && apiIp === guestIp) return apiIp;
      last = `Virtax says ${apiIp ?? "none"}, the guest has ${guestIp || "none"}`;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Machine ${machineId} has no settled address: ${last}.`);
  }

  /** Removes what a failed operation made: its machines with their disks, loose disks, its network. */
  private async removeCreated(created: Created, networkId?: NetworkId): Promise<void> {
    await this.removeMachinesAndDisks(created.machines.map((machineId) => ({ machineId })));
    for (const disk of created.disks) {
      await withConflictRetry(() => this.client.disk.remove(disk)).catch(() => undefined);
    }
    if (networkId) {
      await withConflictRetry(() => this.client.network.remove(networkId)).catch(() => undefined);
    }
  }

  private async removeMachinesAndDisks(nodes: readonly { machineId: string }[]): Promise<void> {
    await Promise.all(
      nodes.map(async (node) => {
        const machineId = id.machine(node.machineId);
        try {
          const current = await this.client.machine.get(machineId);
          if (current.phase === "running" || current.phase === "paused") {
            await this.client.machine.stop(machineId, { force: true, wait: true });
          }
          await withConflictRetry(() => this.client.machine.remove(machineId, { disks: "all" }));
        } catch (error) {
          if (!failed(error, "missing")) {
            // Best-effort cleanup so partial failures don't leave orphaned state.
          }
        }
      }),
    );
  }

  private requireCluster(name: string): ClusterRecord {
    const cluster = this.store.getCluster(name);
    if (!cluster) throw new Error(`Cluster "${name}" not found.`);
    return cluster;
  }

  private resolveSnapshotForCluster(
    cluster: ClusterRecord,
    snapshotRef?: string,
  ): ClusterSnapshot {
    if (snapshotRef) {
      const own = this.store.getSnapshot(snapshotRef, cluster.name);
      if (own) return own;
      const any = this.store.getSnapshot(snapshotRef);
      if (any) return any;
      throw new Error(`Snapshot "${snapshotRef}" not found.`);
    }
    const ownLatest = this.store.getSnapshots(cluster.name)[0];
    if (ownLatest) return ownLatest;
    if (cluster.parentSnapshotId) {
      const parent = this.store.getSnapshot(cluster.parentSnapshotId);
      if (parent) return parent;
    }
    throw new Error(`Cluster "${cluster.name}" has no snapshots yet. Run "vkube save ${cluster.name} <snap>" first.`);
  }
}

/** A cluster's status from its nodes' real phases (missing or stopped VMs make it degraded). */
export function deriveStatus(previous: ClusterStatus, phases: readonly NodePhase[]): ClusterStatus {
  if (phases.some((p) => p === "missing" || p === "stopped")) return "degraded";
  if (phases.length > 0 && phases.every((p) => p === "hibernated")) return "sleeping";
  if (phases.some((p) => p === "hibernated")) return "degraded";
  if (previous === "sleeping") return "running";
  return previous;
}
