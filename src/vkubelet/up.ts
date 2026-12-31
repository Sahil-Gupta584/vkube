import { spawn } from "node:child_process";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, resolve } from "node:path";
import { CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { GiB, failed, id, type Client, type OciMachine } from "virtax";
import {
  DEFAULT_BASE_IMAGE,
  DEFAULT_K3S_VERSION,
  bootstrapK3sNode,
  fetchKubeconfig,
  generateK3sToken,
} from "../k3s.js";
import { VKubelet } from "./vkubelet.js";

/** A pods-as-VMs cluster: one control-plane VM, and vkubelet turning pods into VMs. */
export interface PodCluster {
  readonly name: string;
  readonly networkId: string;
  readonly controlMachineId: string;
  readonly controlIp: string;
  readonly kubeconfigPath: string;
  readonly logPath: string;
  readonly pid?: number;
  readonly createdAt: string;
}

export class PodClusters {
  private readonly dir: string;

  /** `stateFile` is vkube's state.json; pod clusters live beside it under pod-clusters/. */
  constructor(
    private readonly client: Client,
    stateFile: string,
  ) {
    this.dir = resolve(dirname(stateFile), "pod-clusters");
  }

  private file(name: string): string {
    return resolve(this.dir, `${name}.json`);
  }

  async get(name: string): Promise<PodCluster | undefined> {
    try {
      return JSON.parse(await readFile(this.file(name), "utf8")) as PodCluster;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async put(cluster: PodCluster): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(cluster.name), JSON.stringify(cluster, null, 2) + "\n", { mode: 0o600 });
  }

  /**
   * Makes the control-plane VM (k3s without a kubelet), writes the kubeconfig, and starts
   * vkubelet in the background on this computer.
   */
  async up(options: { name: string; cliPath: string; stateFile: string }): Promise<PodCluster> {
    const { name } = options;
    if (!/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(name)) {
      throw new Error(`Invalid cluster name "${name}": use lowercase letters, numbers, and hyphens.`);
    }
    if (await this.get(name)) throw new Error(`Cluster "${name}" already exists.`);

    const labels = { "vkube.cluster": name, "vkube.mode": "pods" };
    const network = await this.client.network.create({ name: `vkp-${name}`, labels });
    let controlId: string | undefined;
    try {
      const image = await this.client.image.oci(DEFAULT_BASE_IMAGE, {
        name: `${name}-control-boot`,
        labels,
      });
      const machine = await this.client.machine.create({
        name: `${name}-control`,
        labels: { ...labels, "vkube.role": "server" },
        cpus: 2,
        memory: GiB(2),
        from: image,
        args: ["sleep", "infinity"],
        devices: [this.client.machine.device.net({ name: "eth0", network: network.id })],
      });
      controlId = machine.id;
      const running = await this.client.machine.until(machine.id, "running", {
        signal: AbortSignal.timeout(180_000),
      });
      const net = running.devices.find((d) => d.kind === "net");
      const ip = net?.kind === "net" ? net.ip : undefined;
      if (!ip || running.kind !== "oci") throw new Error(`Control machine ${running.id} has no address.`);

      await bootstrapK3sNode({
        client: this.client,
        machine: running as OciMachine,
        role: "server",
        clusterName: name,
        nodeName: "control",
        token: generateK3sToken(),
        k3sVersion: DEFAULT_K3S_VERSION,
        nodeIp: ip,
        controlPlaneOnly: true,
      });

      const kubeconfigPath = resolve(dirname(options.stateFile), "kubeconfigs", `${name}.yaml`);
      await mkdir(dirname(kubeconfigPath), { recursive: true });
      await writeFile(kubeconfigPath, await fetchKubeconfig(this.client, running.id, ip), { mode: 0o600 });

      const logPath = resolve(this.dir, `${name}-vkubelet.log`);
      const cluster: PodCluster = {
        name,
        networkId: network.id,
        controlMachineId: running.id,
        controlIp: ip,
        kubeconfigPath,
        logPath,
        createdAt: new Date().toISOString(),
      };
      await this.put(cluster);
      const pid = await this.startKubelet(cluster, options.cliPath, options.stateFile);
      const withPid = { ...cluster, pid };
      await this.put(withPid);
      await this.waitForNode(kubeconfigPath);
      return withPid;
    } catch (error) {
      if (controlId) await this.removeMachine(controlId);
      await this.client.network.remove(network.id).catch(() => undefined);
      await rm(this.file(name), { force: true });
      throw error;
    }
  }

  /** Stops vkubelet and removes every VM of the cluster (control plane and pods) and its network. */
  async down(name: string): Promise<number> {
    const cluster = await this.get(name);
    if (!cluster) throw new Error(`Cluster "${name}" not found.`);
    if (cluster.pid) {
      try {
        process.kill(cluster.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    const machines = await this.client.machine.list({ labels: { "vkube.cluster": name } });
    await Promise.all(machines.map((m) => this.removeMachine(m.id)));
    await this.client.network.remove(id.network(cluster.networkId)).catch(() => undefined);
    await rm(cluster.kubeconfigPath, { force: true });
    await rm(this.file(name), { force: true });
    return machines.length;
  }

  /** Runs vkubelet for a cluster in this process until it is stopped (what `up` starts). */
  async runKubelet(name: string): Promise<void> {
    const cluster = await this.get(name);
    if (!cluster) throw new Error(`Cluster "${name}" not found.`);
    const kc = new KubeConfig();
    kc.loadFromFile(cluster.kubeconfigPath);
    const kubelet = new VKubelet(this.client, kc, {
      clusterName: name,
      networkId: id.network(cluster.networkId),
      hostIp: hostAddress(),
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

  private async startKubelet(cluster: PodCluster, cliPath: string, stateFile: string): Promise<number> {
    await mkdir(dirname(cluster.logPath), { recursive: true });
    const log = await open(cluster.logPath, "a");
    const child = spawn(process.execPath, [cliPath, "--state", stateFile, "kubelet", cluster.name], {
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env: process.env,
    });
    child.unref();
    await log.close();
    if (!child.pid) throw new Error("Could not start vkubelet.");
    return child.pid;
  }

  private async waitForNode(kubeconfigPath: string): Promise<void> {
    const kc = new KubeConfig();
    kc.loadFromFile(kubeconfigPath);
    const core = kc.makeApiClient(CoreV1Api);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const node = await core.readNode({ name: "virtax" });
        if (node.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True")) return;
      } catch {
        // Not registered yet.
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("vkubelet did not register the node \"virtax\" within 60 s; see its log.");
  }

  private async removeMachine(machineId: string): Promise<void> {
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
function hostAddress(): string {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return "127.0.0.1";
}
