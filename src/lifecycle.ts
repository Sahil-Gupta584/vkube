import { failed, id, type Arrival, type Device, type DiskId, type MachineId } from "virtax";
import { assertName, type ClusterRecord, type Clusters, type SnapshotRecord } from "./clusters.js";
import { restartControlPlane } from "./k3s.js";
import { resumeKubelet, stopKubelet } from "./vkubelet/service.js";

const WAKE_TIMEOUT_MS = 120_000;

function why(arrival: Arrival): string | undefined {
  if ("arrived" in arrival) return undefined;
  if ("calledOff" in arrival) return `called off: ${arrival.why}`;
  return "someone asked for something else of the machine meanwhile";
}

/** Retries Virtax conflicts that pass on their own (a disk not let go yet, a point still being made). */
async function retryConflict<T>(fn: () => Promise<T>, tries = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= tries || !failed(error, "conflict")) throw error;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

/** The VM's name in another cluster: `<src>-rest` → `<dst>-rest`. */
function renamed(name: string, src: string, dst: string): string {
  return (name.startsWith(`${src}-`) ? `${dst}-${name.slice(src.length + 1)}` : `${dst}-${name}`).slice(0, 63);
}

/** Runs `fn` with vkubelet stopped, so it doesn't make or remove pod VMs meanwhile. */
async function withKubeletPaused<T>(cluster: ClusterRecord, fn: () => Promise<T>): Promise<T> {
  const paused = cluster.kubelet?.kind === "systemd";
  if (paused) stopKubelet(cluster.kubelet, false);
  try {
    return await fn();
  } finally {
    if (paused) resumeKubelet(cluster.kubelet);
  }
}

/**
 * Snapshots the whole cluster: one point (memory + disks) of every VM, the control plane and
 * each pod, taken together while vkubelet is paused.
 */
export async function save(clusters: Clusters, name: string, snapName: string): Promise<SnapshotRecord> {
  assertName(snapName, "snapshot name");
  const cluster = await clusters.require(name);
  if (cluster.status === "sleeping") throw new Error(`Cluster "${name}" is asleep; wake it before saving.`);
  if ((cluster.snapshots ?? []).some((s) => s.name === snapName)) {
    throw new Error(`Cluster "${name}" already has a snapshot "${snapName}".`);
  }
  const start = Date.now();
  const taken: string[] = [];
  const snapshot = await withKubeletPaused(cluster, async () => {
    const machines = (await clusters.client.machine.list({ labels: { "vkube.cluster": name } })).filter(
      (m) => m.phase === "running" || m.phase === "paused",
    );
    if (!machines.some((m) => m.id === cluster.controlMachineId)) {
      throw new Error(`The control-plane VM of "${name}" isn't running.`);
    }
    try {
      const points = await Promise.all(
        machines.map(async (m) => {
          const point = await retryConflict(() =>
            clusters.client.machine.capture(
              m.id,
              { name: `${name}-${snapName}-${m.name ?? m.id}`.slice(0, 63), labels: { "vkube.cluster": name, "vkube.snapshot": snapName } },
              { wait: true },
            ),
          );
          taken.push(point.id);
          const blockLabels: Record<string, Record<string, string>> = {};
          for (const d of m.devices) {
            if (d.kind !== "block" || d.name === "boot") continue;
            const disk = await clusters.client.disk.get(d.disk).catch(() => undefined);
            if (disk?.labels) blockLabels[d.name] = { ...disk.labels };
          }
          return {
            role: m.id === cluster.controlMachineId ? ("control" as const) : ("pod" as const),
            name: m.name ?? m.id,
            labels: { ...(m.labels ?? {}) },
            pointId: point.id,
            ...(Object.keys(blockLabels).length > 0 ? { blockLabels } : {}),
          };
        }),
      );
      // PVC disks no running VM has plugged in aren't in any point: copy them too.
      const plugged = new Set(machines.flatMap((m) => m.devices.flatMap((d) => (d.kind === "block" ? [d.disk] : []))));
      const loose = (await clusters.client.disk.list({ labels: { "vkube.cluster": name } })).filter(
        (d) => !d.frozen && d.labels?.["vkube.pvc.uid"] && !plugged.has(d.id),
      );
      const looseCopies = await Promise.all(
        loose.map(async (d) => {
          const { ["vkube.cluster"]: _c, ...rest } = d.labels ?? {};
          const labels = { ...rest, "vkube.snapshot.of": name, "vkube.snapshot": snapName };
          const copy = await retryConflict(() => clusters.client.disk.copy(d.id, { labels }, { wait: true }));
          return { diskId: copy.id, labels };
        }),
      );
      return {
        name: snapName,
        createdAt: new Date().toISOString(),
        captureMs: Date.now() - start,
        machines: points,
        ...(looseCopies.length > 0 ? { disks: looseCopies } : {}),
      };
    } catch (error) {
      await Promise.all(taken.map((p) => clusters.client.point.remove(id.point(p)).catch(() => undefined)));
      throw error;
    }
  });
  await clusters.put({ ...cluster, snapshots: [...(cluster.snapshots ?? []), snapshot] });
  return snapshot;
}

/**
 * Forks a cluster from one of its snapshots (a fresh one when none is named) onto a new Virtax
 * network: every VM starts from its point with its programs running, the control plane is
 * restarted on its new address, and a new vkubelet takes over the copied pods' VMs.
 */
export async function fork(
  clusters: Clusters,
  srcName: string,
  dstName: string,
  fromSnapshot?: string,
): Promise<{ cluster: ClusterRecord; snapshot: string }> {
  assertName(dstName, "cluster name");
  if (await clusters.get(dstName)) throw new Error(`Cluster "${dstName}" already exists.`);
  const src = await clusters.require(srcName);
  const snap = fromSnapshot
    ? (src.snapshots ?? []).find((s) => s.name === fromSnapshot)
    : await save(clusters, srcName, `for-${dstName}`.slice(0, 32));
  if (!snap) throw new Error(`Cluster "${srcName}" has no snapshot "${fromSnapshot}".`);

  const client = clusters.client;
  const network = await client.network.create({
    name: `vk-${dstName}`,
    labels: { "vkube.cluster": dstName, "vkube.parent": srcName },
  });
  const made: MachineId[] = [];
  const disks: DiskId[] = [];
  let record: ClusterRecord | undefined;
  try {
    // Every VM from its point, on the new network, labelled as the fork's.
    const started = await Promise.all(
      snap.machines.map(async (sm) => {
        const point = await client.point.get(id.point(sm.pointId));
        if (point.kind !== "oci") throw new Error(`Point ${point.id} is ${point.kind}; vkube needs oci machines.`);
        const devices: Device[] = [];
        for (const d of point.shape.devices) {
          if (d.kind === "net") {
            devices.push(client.machine.device.net({ name: d.name, network: network.id }));
          } else if (d.name !== "boot") {
            const from = point.disks[d.name];
            if (!from) continue;
            // Keep the disk's labels (a PVC disk is found by its PVC's uid), as the fork's.
            const fromLabels = sm.blockLabels?.[d.name] ?? (await client.disk.get(from)).labels ?? {};
            const copy = await retryConflict(() =>
              client.disk.copy(from, { labels: { ...fromLabels, "vkube.cluster": dstName } }, { wait: true }),
            );
            disks.push(copy.id);
            devices.push(client.machine.device.block({ name: d.name, disk: copy.id, ...(d.mountAt ? { mountAt: d.mountAt } : {}) }));
          }
        }
        const image = await retryConflict(() => client.image.point(point));
        disks.push(image.disk);
        const m = await client.machine.create({
          name: renamed(sm.name, srcName, dstName),
          labels: { ...sm.labels, "vkube.cluster": dstName },
          from: image,
          devices,
        });
        made.push(m.id);
        return { sm, machine: m };
      }),
    );

    const control = started.find((s) => s.sm.role === "control");
    if (!control) throw new Error(`Snapshot "${snap.name}" has no control-plane VM.`);
    // PVC disks no pod had plugged in when the snapshot was taken.
    for (const sd of snap.disks ?? []) {
      const { ["vkube.snapshot.of"]: _of, ["vkube.snapshot"]: _snap, ...labels } = sd.labels;
      const copy = await retryConflict(() =>
        client.disk.copy(id.disk(sd.diskId), { labels: { ...labels, "vkube.cluster": dstName } }, { wait: true }),
      );
      disks.push(copy.id);
    }
    await Promise.all(started.map((s) => clusters.untilRunning(s.machine.id)));
    const ip = await clusters.settledIp(control.machine.id);
    await restartControlPlane({ client, machineId: control.machine.id, clusterName: dstName, token: src.token, ip });

    record = {
      name: dstName,
      networkId: network.id,
      controlMachineId: control.machine.id,
      controlIp: ip,
      kubeconfigPath: clusters.kubeconfigFile(dstName),
      logPath: `${clusters.dir}/${dstName}-vkubelet.log`,
      token: src.token,
      status: "running",
      parent: { cluster: srcName, snapshot: snap.name },
      createdAt: new Date().toISOString(),
    };
    await clusters.writeKubeconfig(record);
    await clusters.put(record);
    record = { ...record, kubelet: await clusters.launchKubelet(record) };
    await clusters.put(record);
    await clusters.waitForNode(record);
    await clusters.waitForPodIps(record);
    return { cluster: record, snapshot: snap.name };
  } catch (error) {
    if (record) stopKubelet(record.kubelet, true);
    await Promise.all(made.map((m) => clusters.removeMachine(m)));
    for (const d of disks) await retryConflict(() => client.disk.remove(d)).catch(() => undefined);
    await client.network.remove(network.id).catch(() => undefined);
    if (record) await clusters.forget(dstName);
    throw error;
  }
}

/** Hibernates every VM of the cluster (their memory goes to the pool) and stops vkubelet. */
export async function sleep(clusters: Clusters, name: string): Promise<number> {
  const cluster = await clusters.require(name);
  if (cluster.status === "sleeping") return 0;
  if (cluster.kubelet?.kind === "systemd") stopKubelet(cluster.kubelet, false);
  const machines = (await clusters.client.machine.list({ labels: { "vkube.cluster": name } })).filter(
    (m) => m.phase === "running" || m.phase === "paused",
  );
  const problems: string[] = [];
  await Promise.all(
    machines.map(async (m) => {
      const w = why(await clusters.client.machine.hibernate(m.id, { wait: true }));
      if (w) problems.push(`${m.name ?? m.id}: ${w}`);
    }),
  );
  if (problems.length > 0) {
    resumeKubelet(cluster.kubelet);
    throw new Error(`Could not hibernate every VM of "${name}": ${problems.join("; ")}`);
  }
  await clusters.put({ ...cluster, status: "sleeping" });
  return machines.length;
}

/** Wakes every hibernated VM of the cluster, then starts vkubelet again and waits for the node. */
export async function wake(clusters: Clusters, name: string): Promise<number> {
  const cluster = await clusters.require(name);
  const machines = (await clusters.client.machine.list({ labels: { "vkube.cluster": name } })).filter(
    (m) => m.phase === "hibernated",
  );
  const problems: string[] = [];
  await Promise.all(
    machines.map(async (m) => {
      try {
        const w = why(await clusters.client.machine.wake(m.id, { wait: true, signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) }));
        if (w) problems.push(`${m.name ?? m.id}: ${w}`);
      } catch (error) {
        const now = await clusters.client.machine.get(m.id).catch(() => undefined);
        problems.push(`${m.name ?? m.id}: did not wake (${now?.waiting ?? (error instanceof Error ? error.message : String(error))})`);
      }
    }),
  );
  if (problems.length > 0) throw new Error(`Could not wake every VM of "${name}": ${problems.join("; ")}`);
  if (!resumeKubelet(cluster.kubelet) && cluster.kubelet?.kind === "systemd") {
    throw new Error(`Could not start ${cluster.kubelet.service} again.`);
  }
  await clusters.waitForNode(cluster);
  await clusters.put({ ...cluster, status: "running" });
  return machines.length;
}
