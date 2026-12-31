import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, resolve } from "node:path";
import { CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { GiB, failed, id, type Client, type Machine, type MachineId, type OciMachine } from "virtax";
import {
  DEFAULT_BASE_IMAGE,
  DEFAULT_K3S_VERSION,
  fetchKubeconfig,
  generateK3sToken,
  startControlPlane,
} from "./k3s.js";
import { kubeletState, startKubelet, stopKubelet, type KubeletRunner } from "./vkubelet/service.js";
import { VKubelet } from "./vkubelet/vkubelet.js";

/** A whole-cluster snapshot: one Virtax point per VM (control plane and pods), taken together. */
export interface SnapshotRecord {
  readonly name: string;
  readonly createdAt: string;
  readonly captureMs: number;
  readonly machines: readonly {
    readonly role: "control" | "pod";
    /** The VM's name in the cluster it was taken of. */
    readonly name: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly pointId: string;
    /** Labels of the VM's data disks by device name (a point's frozen disks don't keep them). */
    readonly blockLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  }[];
  /** Copies of the cluster's PVC disks that no VM had plugged in (so no point holds them). */
  readonly disks?: readonly { readonly diskId: string; readonly labels: Readonly<Record<string, string>> }[];
}

/** A vkube cluster: one control-plane VM, and vkubelet running every pod as its own VM. */
export interface ClusterRecord {
  readonly name: string;
  readonly networkId: string;
  readonly controlMachineId: string;
  readonly controlIp: string;
  readonly kubeconfigPath: string;
  readonly logPath: string;
  /** The k3s bootstrap token; needed to restart k3s after a fork. */
  readonly token: string;
  readonly kubelet?: KubeletRunner;
  readonly status?: "running" | "sleeping";
  readonly snapshots?: readonly SnapshotRecord[];
  /** Set on a fork: the cluster and snapshot it was made from. */
  readonly parent?: { readonly cluster: string; readonly snapshot: string };
  /** A Virtax public port to the API server (`vkube expose`), and the address clients use for it. */
  readonly publicApi?: { readonly portId: string; readonly address: string; readonly port: number; readonly via?: string };
  readonly createdAt: string;
}

export interface VirtaxAccess {
  readonly endpoint: string;
  readonly apiKey?: string;
}

export const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;

export function assertName(name: string, what: string): void {
  if (!NAME_RE.test(name)) {
    throw new Error(`Invalid ${what} "${name}": use up to 32 lowercase letters, digits and hyphens.`);
  }
}

export function ipOf(machine: Machine): string | undefined {
  const net = machine.devices.find((d) => d.kind === "net");
  return net?.kind === "net" ? net.ip : undefined;
}

export class Clusters {
  readonly dir: string;

  /** Cluster records live in `<stateDir>/clusters/`, kubeconfigs in `<stateDir>/kubeconfigs/`. */
  constructor(
    readonly client: Client,
    readonly stateDir: string,
    private readonly access: VirtaxAccess,
    private readonly cliPath: string,
  ) {
    this.dir = resolve(stateDir, "clusters");
  }

  private file(name: string): string {
    return resolve(this.dir, `${name}.json`);
  }

  envFile(name: string): string {
    return resolve(this.dir, `${name}.env`);
  }

  kubeconfigFile(name: string): string {
    return resolve(this.stateDir, "kubeconfigs", `${name}.yaml`);
  }

  async get(name: string): Promise<ClusterRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.file(name), "utf8")) as ClusterRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async require(name: string): Promise<ClusterRecord> {
    const c = await this.get(name);
    if (!c) throw new Error(`Cluster "${name}" not found.`);
    return c;
  }

  async list(): Promise<ClusterRecord[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return [];
    }
    const names = files.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
    const out: ClusterRecord[] = [];
    for (const n of names) {
      const c = await this.get(n);
      if (c) out.push(c);
    }
    return out;
  }

  async put(cluster: ClusterRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(cluster.name), JSON.stringify(cluster, null, 2) + "\n", { mode: 0o600 });
  }

  /** Removes a cluster's local files (record, env file, kubeconfig), not its VMs. */
  async forget(name: string): Promise<void> {
    await rm(this.file(name), { force: true });
    await rm(this.envFile(name), { force: true });
    await rm(this.kubeconfigFile(name), { force: true });
  }

  kubeletState(cluster: ClusterRecord): string {
    return kubeletState(cluster.kubelet);
  }

  /**
   * Makes the control-plane VM (k3s without a kubelet), writes the kubeconfig, and starts
   * vkubelet as a systemd service on this computer.
   */
  async create(name: string): Promise<ClusterRecord> {
    assertName(name, "cluster name");
    if (await this.get(name)) throw new Error(`Cluster "${name}" already exists.`);

    const labels = { "vkube.cluster": name };
    const network = await this.client.network.create({ name: `vk-${name}`, labels });
    let controlId: MachineId | undefined;
    let runner: KubeletRunner | undefined;
    try {
      const image = await this.client.image.oci(DEFAULT_BASE_IMAGE, {
        name: `${name}-control-boot`,
        labels,
      });
      const machine = await this.client.machine.create({
        name: `${name}-control`,
        labels: { ...labels, "vkube.role": "control" },
        cpus: 2,
        memory: GiB(2),
        from: image,
        args: ["sleep", "infinity"],
        devices: [this.client.machine.device.net({ name: "eth0", network: network.id })],
      });
      controlId = machine.id;
      const running = await this.untilRunning(machine.id);
      const ip = ipOf(running);
      if (!ip || running.kind !== "oci") throw new Error(`Control machine ${running.id} has no address.`);

      const token = generateK3sToken();
      await startControlPlane({
        client: this.client,
        machine: running as OciMachine,
        clusterName: name,
        token,
        k3sVersion: DEFAULT_K3S_VERSION,
        ip,
      });

      const cluster: ClusterRecord = {
        name,
        networkId: network.id,
        controlMachineId: running.id,
        controlIp: ip,
        kubeconfigPath: this.kubeconfigFile(name),
        logPath: resolve(this.dir, `${name}-vkubelet.log`),
        token,
        createdAt: new Date().toISOString(),
      };
      await this.writeKubeconfig(cluster);
      await this.put(cluster);
      runner = await this.launchKubelet(cluster);
      const started = { ...cluster, kubelet: runner };
      await this.put(started);
      await this.waitForNode(started);
      return started;
    } catch (error) {
      stopKubelet(runner, true);
      if (controlId) await this.removeMachine(controlId);
      await this.client.network.remove(network.id).catch(() => undefined);
      await rm(this.file(name), { force: true });
      await rm(this.envFile(name), { force: true });
      throw error;
    }
  }

  /**
   * Makes the API server reachable from other computers: a Virtax public port to the control
   * VM's 6443, and a kubeconfig for it. `via` is the address clients reach that port at, when
   * it isn't the port's own (e.g. a forward in front of the server). The kubeconfig keeps
   * checking the API server's certificate, under the control VM's address it was made for.
   */
  async expose(name: string, via?: string): Promise<{ cluster: ClusterRecord; kubeconfig: string; endpoint: string }> {
    const cluster = await this.require(name);
    let publicApi = cluster.publicApi;
    if (!publicApi) {
      const range = (await this.client.range.list()).find((r) => r.use === "ports");
      if (!range) throw new Error("This Virtax cluster has no range for public ports.");
      const port = await this.client.port.allocate({
        range: range.name,
        protocol: "tcp",
        to: { machine: id.machine(cluster.controlMachineId), net: "eth0", port: 6443 },
        name: `${name}-api`,
        labels: { "vkube.cluster": name },
      });
      publicApi = { portId: port.id, address: port.address, port: port.port };
    }
    if (via !== undefined) publicApi = { ...publicApi, via };
    const updated = { ...cluster, publicApi };
    await this.put(updated);
    const endpoint = publicApi.via ?? `${publicApi.address}:${publicApi.port}`;
    const kc = await fetchKubeconfig(this.client, id.machine(cluster.controlMachineId), cluster.controlIp);
    const publicKc = kc
      .replace(`https://${cluster.controlIp}:6443`, `https://${endpoint}`)
      .replace(/^(\s*)server: (.*)$/m, `$1server: $2\n$1tls-server-name: ${cluster.controlIp}`);
    const path = resolve(this.stateDir, "kubeconfigs", `${name}-public.yaml`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, publicKc, { mode: 0o600 });
    return { cluster: updated, kubeconfig: path, endpoint };
  }

  /** Stops vkubelet and removes every VM of the cluster (control plane and pods), its snapshots and network. */
  async destroy(name: string): Promise<number> {
    const cluster = await this.require(name);
    stopKubelet(cluster.kubelet, true);
    if (cluster.publicApi) await this.client.port.release(cluster.publicApi.portId as never).catch(() => undefined);
    await rm(resolve(this.stateDir, "kubeconfigs", `${name}-public.yaml`), { force: true });
    const machines = await this.client.machine.list({ labels: { "vkube.cluster": name } });
    await Promise.all(machines.map((m) => this.removeMachine(m.id)));
    for (const s of cluster.snapshots ?? []) {
      for (const m of s.machines) await this.client.point.remove(id.point(m.pointId)).catch(() => undefined);
    }
    // PVC disks (plugged into no VM any more) and the snapshots' disk copies.
    const leftover = [
      ...(await this.client.disk.list({ labels: { "vkube.cluster": name } })),
      ...(await this.client.disk.list({ labels: { "vkube.snapshot.of": name } })),
    ];
    for (const d of leftover.filter((d) => !d.frozen)) await this.client.disk.remove(d.id).catch(() => undefined);
    await this.client.network.remove(id.network(cluster.networkId)).catch(() => undefined);
    await rm(cluster.kubeconfigPath, { force: true });
    await rm(this.envFile(name), { force: true });
    await rm(this.file(name), { force: true });
    return machines.length;
  }

  /** Runs vkubelet for a cluster in this process until it is stopped (what the service runs). */
  async runKubelet(name: string): Promise<void> {
    const cluster = await this.require(name);
    const kc = new KubeConfig();
    kc.loadFromFile(cluster.kubeconfigPath);
    const kubelet = new VKubelet(this.client, kc, {
      clusterName: name,
      networkId: id.network(cluster.networkId),
      // The node's address is the control VM's: the API server reaches the kubelet port there,
      // through the relay (a VM can't open connections to this host).
      hostIp: cluster.controlIp,
      controlMachineId: id.machine(cluster.controlMachineId),
    });
    await kubelet.start();
    await new Promise<void>((done) => {
      const stop = () => {
        kubelet.stop();
        done();
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    });
  }

  async writeKubeconfig(cluster: ClusterRecord): Promise<void> {
    await mkdir(dirname(cluster.kubeconfigPath), { recursive: true });
    const kc = await fetchKubeconfig(this.client, id.machine(cluster.controlMachineId), cluster.controlIp);
    await writeFile(cluster.kubeconfigPath, kc, { mode: 0o600 });
  }

  launchKubelet(cluster: ClusterRecord): Promise<KubeletRunner> {
    return startKubelet({
      cluster: cluster.name,
      cliPath: this.cliPath,
      stateDir: this.stateDir,
      logPath: cluster.logPath,
      envFile: this.envFile(cluster.name),
      virtaxApi: this.access.endpoint,
      ...(this.access.apiKey ? { virtaxApiKey: this.access.apiKey } : {}),
    });
  }

  /** Waits until vkubelet has registered node "virtax" Ready, with a lease renewed from now on. */
  async waitForNode(cluster: ClusterRecord, timeoutMs = 90_000): Promise<void> {
    const kc = new KubeConfig();
    kc.loadFromFile(cluster.kubeconfigPath);
    const core = kc.makeApiClient(CoreV1Api);
    const since = Date.now() - 2_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const node = await core.readNode({ name: "virtax" });
        const ready = node.status?.conditions?.find((c) => c.type === "Ready");
        const beat = ready?.lastHeartbeatTime ? new Date(ready.lastHeartbeatTime).getTime() : 0;
        // Pods can't be made before the service account controller has made "default".
        const sa = await core.readNamespacedServiceAccount({ name: "default", namespace: "default" }).then(() => true, () => false);
        if (ready?.status === "True" && beat >= since && sa) return;
      } catch {
        // Not registered or not reachable yet.
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`vkubelet did not report node "virtax" Ready within ${timeoutMs / 1000} s; see ${cluster.logPath}.`);
  }

  /**
   * Waits until every pod VM's pod reports that VM's address. After a fork the pods' status
   * still holds the parent's IPs until the fork's vkubelet has written them.
   */
  async waitForPodIps(cluster: ClusterRecord, timeoutMs = 60_000): Promise<void> {
    const kc = new KubeConfig();
    kc.loadFromFile(cluster.kubeconfigPath);
    const core = kc.makeApiClient(CoreV1Api);
    const deadline = Date.now() + timeoutMs;
    let stale: string[] = [];
    while (Date.now() < deadline) {
      const [pods, machines] = await Promise.all([
        core.listPodForAllNamespaces({ fieldSelector: "spec.nodeName=virtax" }),
        this.client.machine.list({ labels: { "vkube.cluster": cluster.name, "vkube.role": "pod" } }),
      ]);
      const byUid = new Map(machines.map((m) => [m.labels?.["vkube.pod.uid"], m]));
      stale = pods.items
        .filter((p) => {
          const m = byUid.get(p.metadata?.uid);
          return m && m.phase === "running" && p.status?.podIP !== ipOf(m);
        })
        .map((p) => `${p.metadata?.namespace}/${p.metadata?.name}`);
      if (stale.length === 0) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`These pods still report an old IP after ${timeoutMs / 1000} s: ${stale.join(", ")}`);
  }

  async untilRunning(machineId: MachineId, timeoutMs = 180_000): Promise<Machine> {
    try {
      return await this.client.machine.until(machineId, "running", { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const m = await this.client.machine.get(machineId).catch(() => undefined);
      const reason = m?.waiting ?? m?.calledOff?.why ?? (error instanceof Error ? error.message : String(error));
      throw new Error(`Machine ${machineId} did not start within ${timeoutMs / 1000}s: ${reason}`);
    }
  }

  /**
   * The address of a machine started from a point, once Virtax and the guest agree on it.
   * Right after the start, the guest can still hold the point's (the parent's) address.
   */
  async settledIp(machineId: MachineId): Promise<string> {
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

  async removeMachine(machineId: string): Promise<void> {
    const mid = id.machine(machineId);
    try {
      const m = await this.client.machine.get(mid);
      if (m.phase === "running" || m.phase === "paused") {
        await this.client.machine.stop(mid, { force: true, wait: true });
      }
      await this.client.machine.remove(mid, { disks: "all" });
    } catch (error) {
      if (!failed(error, "missing")) throw error;
    }
  }
}

/** This computer's first non-internal IPv4 address (reported as the virtual node's address). */
export function hostAddress(): string {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return "127.0.0.1";
}
