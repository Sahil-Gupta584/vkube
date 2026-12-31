import {
  CoordinationV1Api,
  CoreV1Api,
  KubeConfig,
  PatchStrategy,
  StorageV1Api,
  setHeaderOptions,
  type V1Node,
  type V1Pod,
  type V1Service,
} from "@kubernetes/client-node";
import { failed, id, type Client, type Machine, type MachineId, type NetworkId, type SecretRef } from "virtax";
import { KubeletApi } from "./kubeletApi.js";
import { Volumes } from "./volumes.js";
import { POD_ROLE, planMachine, podStatusFor, referencedObjects, statusKey, type PodRefs } from "./translate.js";

export interface VKubeletOptions {
  /** The vkube cluster this node belongs to (machine labels, names). */
  readonly clusterName: string;
  /** The Virtax network pod VMs join, the control plane's. */
  readonly networkId: NetworkId;
  /** Kubernetes node name vkubelet registers. */
  readonly nodeName?: string;
  /** Address reported as the node's and the pods' host IP. */
  readonly hostIp: string;
  /** The control-plane VM, where the kubelet-port relay runs (for `kubectl logs`). */
  readonly controlMachineId?: MachineId;
  /** What the node offers the scheduler. */
  readonly capacity?: { cpu: string; memory: string; pods: string };
  readonly log?: (line: string) => void;
}

const LEASE_SECONDS = 40;
const LEASE_EVERY_MS = 10_000;
const NODE_STATUS_EVERY_MS = 30_000;
const RECONCILE_EVERY_MS = 2_000;
/** After a failed attempt to make a pod's VM, wait this long before trying again. */
const RETRY_AFTER_MS = 20_000;

const mergePatch = setHeaderOptions("Content-Type", PatchStrategy.MergePatch);

function isNotFound(error: unknown): boolean {
  return (error as { code?: number } | undefined)?.code === 404;
}

function podKey(pod: V1Pod): string {
  return `${pod.metadata?.namespace}/${pod.metadata?.name}`;
}

/**
 * A virtual kubelet: registers a Kubernetes node backed by Virtax and runs every pod the
 * scheduler puts on it as a Virtax machine of its own, made from the pod's image.
 */
export class VKubelet {
  private readonly core: CoreV1Api;
  private readonly coordination: CoordinationV1Api;
  private readonly volumes: Volumes;
  private readonly nodeName: string;
  private readonly log: (line: string) => void;
  /** Pod uid → work under way for it (making or removing its machine). */
  private readonly busy = new Set<string>();
  /** Pod uid → why its machine could not be made, and when it may be tried again. */
  private readonly failures = new Map<string, { reason: string; message: string; retryAt: number }>();
  /** Pod uid → the last status written, to write only changes. */
  private readonly written = new Map<string, string>();
  /** Machine id → the DNS names given to it for Services. */
  private readonly names = new Map<string, string>();
  private stopped = false;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly client: Client,
    kubeconfig: KubeConfig,
    private readonly opts: VKubeletOptions,
  ) {
    this.core = kubeconfig.makeApiClient(CoreV1Api);
    this.coordination = kubeconfig.makeApiClient(CoordinationV1Api);
    this.nodeName = opts.nodeName ?? "virtax";
    this.log = opts.log ?? ((line) => console.log(`[vkubelet] ${line}`));
    this.volumes = new Volumes(client, this.core, kubeconfig.makeApiClient(StorageV1Api), opts.clusterName, this.log);
  }

  async start(): Promise<void> {
    // Retry the first registration: the API server may still be starting, and a crash here
    // would leave the node NotReady with nothing to bring it back.
    for (let attempt = 1; ; attempt++) {
      try {
        await this.registerNode();
        await this.renewLease();
        break;
      } catch (error) {
        if (attempt >= 30 || this.stopped) throw error;
        this.log(`registering the node failed (try ${attempt}): ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    this.every(LEASE_EVERY_MS, () => this.renewLease());
    this.every(NODE_STATUS_EVERY_MS, () => this.writeNodeStatus());
    this.every(RECONCILE_EVERY_MS, () => this.reconcile());
    this.log(`node ${this.nodeName} registered; pods scheduled on it run as Virtax machines`);
    await this.volumes.ensureStorageClass().catch((error) =>
      this.log(`storage class not made (PVCs won't be provisioned): ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`),
    );
    if (this.opts.controlMachineId) {
      this.api = new KubeletApi(this.client, {
        clusterName: this.opts.clusterName,
        controlMachineId: this.opts.controlMachineId,
        controlIp: this.opts.hostIp,
        core: this.core,
        log: this.log,
      });
      // Pods run without it; only `kubectl logs` needs it, so a failure here isn't fatal.
      await this.api.start().catch((error) =>
        this.log(`kubelet API not available (kubectl logs won't work): ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  private api: KubeletApi | undefined;

  stop(): void {
    this.stopped = true;
    this.api?.stop();
    for (const t of this.timers) clearInterval(t);
  }

  private every(ms: number, fn: () => Promise<void>): void {
    let running = false;
    this.timers.push(
      setInterval(() => {
        if (running || this.stopped) return;
        running = true;
        fn()
          .catch((error) => this.log(`error: ${error instanceof Error ? error.message : String(error)}`))
          .finally(() => {
            running = false;
          });
      }, ms),
    );
  }

  // ---- node ---------------------------------------------------------------------------

  private nodeStatus(): V1Node["status"] {
    const cap = this.opts.capacity ?? { cpu: "16", memory: "32Gi", pods: "110" };
    const now = new Date();
    return {
      capacity: cap,
      allocatable: cap,
      addresses: [
        { type: "InternalIP", address: this.opts.hostIp },
        { type: "Hostname", address: this.nodeName },
      ],
      conditions: [
        { type: "Ready", status: "True", reason: "VKubeletReady", message: "vkubelet runs pods as Virtax machines", lastHeartbeatTime: now, lastTransitionTime: now },
        { type: "MemoryPressure", status: "False", reason: "VKubeletReady", lastHeartbeatTime: now, lastTransitionTime: now },
        { type: "DiskPressure", status: "False", reason: "VKubeletReady", lastHeartbeatTime: now, lastTransitionTime: now },
        { type: "PIDPressure", status: "False", reason: "VKubeletReady", lastHeartbeatTime: now, lastTransitionTime: now },
      ],
      nodeInfo: {
        architecture: "amd64",
        operatingSystem: "linux",
        kubeletVersion: "v1.31.4-vkubelet",
        kubeProxyVersion: "",
        containerRuntimeVersion: "virtax://microvm",
        kernelVersion: "",
        osImage: "Virtax machines",
        machineID: "",
        systemUUID: "",
        bootID: "",
      },
      daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
    };
  }

  private async registerNode(): Promise<void> {
    try {
      await this.core.readNode({ name: this.nodeName });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.core.createNode({
        body: {
          metadata: {
            name: this.nodeName,
            labels: {
              "kubernetes.io/hostname": this.nodeName,
              "kubernetes.io/os": "linux",
              "kubernetes.io/arch": "amd64",
              "node.kubernetes.io/instance-type": "virtax-microvm",
              type: "virtual-kubelet",
            },
          },
        },
      });
    }
    await this.writeNodeStatus();
  }

  private async writeNodeStatus(): Promise<void> {
    await this.core.patchNodeStatus(
      { name: this.nodeName, body: { status: this.nodeStatus() } },
      mergePatch,
    );
  }

  private async renewLease(): Promise<void> {
    const namespace = "kube-node-lease";
    // The client serializes Date with milliseconds, but a Lease's renewTime is a MicroTime that
    // the API server only accepts with 6 fractional digits; a merge patch sends the string as is.
    const renewTime = new Date().toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
    try {
      await this.coordination.readNamespacedLease({ name: this.nodeName, namespace });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.coordination.createNamespacedLease({
        namespace,
        body: {
          metadata: { name: this.nodeName, namespace },
          spec: { holderIdentity: this.nodeName, leaseDurationSeconds: LEASE_SECONDS },
        },
      });
    }
    await this.coordination.patchNamespacedLease(
      {
        name: this.nodeName,
        namespace,
        body: { spec: { holderIdentity: this.nodeName, leaseDurationSeconds: LEASE_SECONDS, renewTime } },
      },
      mergePatch,
    );
  }

  // ---- pods ---------------------------------------------------------------------------

  private async reconcile(): Promise<void> {
    await this.volumes.reconcile().catch((error) =>
      this.log(`volumes: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`),
    );
    const [podList, machines, services] = await Promise.all([
      this.core.listPodForAllNamespaces({ fieldSelector: `spec.nodeName=${this.nodeName}` }),
      this.client.machine.list({
        labels: { "vkube.cluster": this.opts.clusterName, "vkube.role": POD_ROLE },
      }),
      this.core.listServiceForAllNamespaces(),
    ]);
    const pods = podList.items;
    const byUid = new Map<string, Machine>();
    for (const m of machines) {
      const uid = m.labels?.["vkube.pod.uid"];
      if (uid) byUid.set(uid, m);
    }
    const live = new Set(pods.map((p) => p.metadata?.uid ?? ""));

    for (const pod of pods) {
      const uid = pod.metadata?.uid;
      if (!uid || this.busy.has(uid)) continue;
      const machine = byUid.get(uid);

      if (pod.metadata?.deletionTimestamp) {
        this.track(uid, this.removePod(pod, machine));
        continue;
      }
      if (!machine) {
        if (pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed") continue;
        const failure = this.failures.get(uid);
        if (failure && Date.now() < failure.retryAt) continue;
        this.track(uid, this.createMachine(pod));
        continue;
      }
      await this.writeStatus(pod, machine);
    }

    // Machines whose pod is gone (deleted while vkubelet was down, or force-deleted).
    for (const [uid, m] of byUid) {
      if (!live.has(uid) && !this.busy.has(uid)) {
        this.track(uid, this.removeMachine(m).then(() => this.log(`removed ${m.name ?? m.id}: its pod is gone`)));
      }
    }

    await this.syncServiceNames(pods, byUid, services.items);
  }

  private track(uid: string, work: Promise<void>): void {
    this.busy.add(uid);
    work
      .catch((error) => this.log(`error: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.busy.delete(uid));
  }

  private async writeStatus(
    pod: V1Pod,
    machine: Machine | undefined,
    waiting?: { reason: string; message?: string },
  ): Promise<void> {
    const status = podStatusFor(pod, machine, this.opts.hostIp, waiting);
    const key = statusKey(status);
    const uid = pod.metadata!.uid!;
    if (this.written.get(uid) === key) return;
    await this.core.patchNamespacedPodStatus(
      { name: pod.metadata!.name!, namespace: pod.metadata!.namespace!, body: { status } },
      mergePatch,
    );
    this.written.set(uid, key);
    this.log(`${podKey(pod)} → ${status.phase}${status.podIP ? ` ${status.podIP}` : ""}${waiting ? ` (${waiting.reason})` : ""}`);
  }

  /** Reads the Secrets (decoded) and ConfigMaps a pod refers to; missing ones are left out. */
  private async readRefs(pod: V1Pod): Promise<PodRefs> {
    const namespace = pod.metadata?.namespace ?? "default";
    const { secrets, configMaps } = referencedObjects(pod);
    const out = { secrets: new Map<string, Record<string, string>>(), configMaps: new Map<string, Record<string, string>>() };
    for (const name of secrets) {
      try {
        const s = await this.core.readNamespacedSecret({ name, namespace });
        const data: Record<string, string> = {};
        for (const [k, v] of Object.entries(s.data ?? {})) data[k] = Buffer.from(v, "base64").toString("utf8");
        for (const [k, v] of Object.entries(s.stringData ?? {})) data[k] = v;
        out.secrets.set(name, data);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    for (const name of configMaps) {
      try {
        const cm = await this.core.readNamespacedConfigMap({ name, namespace });
        const data: Record<string, string> = { ...(cm.data ?? {}) };
        for (const [k, v] of Object.entries(cm.binaryData ?? {})) data[k] = Buffer.from(v, "base64").toString("utf8");
        out.configMaps.set(name, data);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    return out;
  }

  private async createMachine(pod: V1Pod): Promise<void> {
    const uid = pod.metadata!.uid!;
    const planned = planMachine(pod, this.opts.clusterName, this.nodeName, await this.readRefs(pod));
    if ("unsupported" in planned) {
      await this.writeStatus(pod, undefined, { reason: "Unsupported", message: planned.unsupported });
      this.failures.set(uid, { reason: "Unsupported", message: planned.unsupported, retryAt: Number.MAX_SAFE_INTEGER });
      return;
    }
    if ("missing" in planned) {
      // Kubernetes' CreateContainerConfigError: try again once the object may exist.
      const message = `${planned.missing} not found`;
      this.failures.set(uid, { reason: "CreateContainerConfigError", message, retryAt: Date.now() + 5_000 });
      await this.writeStatus(pod, undefined, { reason: "CreateContainerConfigError", message });
      return;
    }
    const { plan } = planned;
    // PVC volumes: their Virtax disks, once the claims are bound (Kubernetes shows the pod as
    // ContainerCreating meanwhile, as for a volume being attached).
    const vols = await this.volumes.devicesFor(pod);
    if ("waiting" in vols) {
      this.failures.set(uid, { reason: "ContainerCreating", message: vols.waiting, retryAt: Date.now() + 3_000 });
      await this.writeStatus(pod, undefined, { reason: "ContainerCreating", message: vols.waiting });
      return;
    }
    await this.writeStatus(pod, undefined, { reason: "ContainerCreating" });
    const started = Date.now();
    try {
      const image = await this.client.image.oci(plan.image, {
        name: `${plan.name}-boot`,
        labels: plan.labels,
      });
      // The pod's Secret and ConfigMap values go into a secret store of its own; the VM gets
      // them as variables and files, and the store is removed with the VM.
      const hasStore = Object.keys(plan.store).length > 0;
      await this.removeStores(uid); // a store left by an earlier, failed attempt
      const store = hasStore
        ? await this.client.secret.createStore({ name: plan.name, labels: plan.labels, secrets: plan.store })
        : undefined;
      const env: Record<string, string | SecretRef> = { ...plan.env };
      if (store) {
        for (const [name, key] of Object.entries(plan.secretEnv)) env[name] = this.client.secret.ref(store, key);
      }
      await this.client.machine.create({
        name: plan.name,
        labels: plan.labels,
        cpus: plan.cpus,
        memory: plan.memoryBytes,
        from: image,
        ...(plan.command ? { command: plan.command } : {}),
        ...(plan.args ? { args: plan.args } : {}),
        env,
        ...(store && plan.files.length > 0
          ? { files: plan.files.map((f) => ({ path: f.path, secret: this.client.secret.ref(store, f.storeKey), mode: f.mode })) }
          : {}),
        whenItEnds: plan.whenItEnds,
        devices: [this.client.machine.device.net({ name: "eth0", network: this.opts.networkId }), ...vols.devices],
      });
      this.failures.delete(uid);
      this.log(`${podKey(pod)}: made machine ${plan.name} from ${plan.image} in ${Date.now() - started} ms`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason = /image|registry|manifest|pull/i.test(message) ? "ErrImagePull" : "CreateContainerError";
      // A data disk still held by the pod's previous VM is let go within seconds: retry soon.
      const soon = failed(error, "conflict");
      this.failures.set(uid, { reason, message, retryAt: Date.now() + (soon ? 3_000 : RETRY_AFTER_MS) });
      this.written.delete(uid);
      await this.writeStatus(pod, undefined, { reason, message });
    }
  }

  private async removePod(pod: V1Pod, machine: Machine | undefined): Promise<void> {
    if (machine) await this.removeMachine(machine);
    try {
      await this.core.deleteNamespacedPod({
        name: pod.metadata!.name!,
        namespace: pod.metadata!.namespace!,
        gracePeriodSeconds: 0,
      });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    this.written.delete(pod.metadata!.uid!);
    this.failures.delete(pod.metadata!.uid!);
    this.log(`${podKey(pod)}: deleted${machine ? ` with machine ${machine.name ?? machine.id}` : ""}`);
  }

  private async removeMachine(machine: Machine): Promise<void> {
    try {
      if (machine.phase === "running" || machine.phase === "paused") {
        await this.client.machine.stop(machine.id, { wait: true });
      }
      // Only the boot disk: a PVC's disk outlives the pod and is removed with its PV.
      await this.client.machine.remove(machine.id, { disks: "boot" });
    } catch (error) {
      if (!failed(error, "missing")) throw error;
    } finally {
      this.names.delete(machine.id);
    }
    await this.removeStores(machine.labels?.["vkube.pod.uid"]);
  }

  /** Removes the secret stores made for a pod (once its VM no longer uses them). */
  private async removeStores(uid: string | undefined): Promise<void> {
    if (!uid) return;
    const stores = await this.client.secret.listStores({
      labels: { "vkube.cluster": this.opts.clusterName, "vkube.pod.uid": uid },
    });
    for (const s of stores) await this.client.secret.removeStore(s.id).catch(() => undefined);
  }

  // ---- services -----------------------------------------------------------------------

  /**
   * Gives each pod VM the DNS names of the Services that select it (`svc`, `svc.ns`,
   * `svc.ns.svc`, `svc.ns.svc.cluster.local`). Virtax answers a name that several machines
   * share with all their addresses, so a Service's name reaches every pod behind it.
   */
  private async syncServiceNames(
    pods: readonly V1Pod[],
    byUid: ReadonlyMap<string, Machine>,
    services: readonly V1Service[],
  ): Promise<void> {
    for (const pod of pods) {
      const machine = byUid.get(pod.metadata?.uid ?? "");
      if (!machine || machine.phase !== "running" || pod.metadata?.deletionTimestamp) continue;
      const ns = pod.metadata?.namespace ?? "default";
      const labels = pod.metadata?.labels ?? {};
      const names: string[] = [];
      for (const svc of services) {
        const sel = svc.spec?.selector;
        if (svc.metadata?.namespace !== ns || !sel || Object.keys(sel).length === 0) continue;
        if (!Object.entries(sel).every(([k, v]) => labels[k] === v)) continue;
        const s = svc.metadata!.name!;
        names.push(s, `${s}.${ns}`, `${s}.${ns}.svc`, `${s}.${ns}.svc.cluster.local`);
      }
      const key = names.sort().join(",");
      if ((this.names.get(machine.id) ?? "") === key) continue;
      await this.client.machine.setNames(id.machine(machine.id), "eth0", names);
      this.names.set(machine.id, key);
      this.log(`${podKey(pod)}: DNS names ${names.length ? names.filter((_, i) => i % 4 === 0).join(", ") : "(none)"}`);
    }
  }
}
