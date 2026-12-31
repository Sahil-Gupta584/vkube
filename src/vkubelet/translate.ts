import type { V1Container, V1Pod, V1PodStatus } from "@kubernetes/client-node";
import type { Machine } from "virtax";

/** What vkubelet asks Virtax for to run one pod. Pure data, so it can be unit-tested. */
export interface MachinePlan {
  readonly name: string;
  readonly image: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Env vars whose value comes from the pod's secret store: env name → store key. */
  readonly secretEnv: Readonly<Record<string, string>>;
  /** Files written into the VM from the pod's secret store (Secret and ConfigMap volumes). */
  readonly files: readonly PlannedFile[];
  /** The pod's secret store: store key → value. Empty when the pod needs none. */
  readonly store: Readonly<Record<string, string>>;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly whenItEnds: "stop" | "restart" | "restart-on-failure";
  readonly labels: Readonly<Record<string, string>>;
}

export interface PlannedFile {
  readonly path: string;
  readonly storeKey: string;
  readonly mode: number;
}

/** The Secrets (decoded) and ConfigMaps a pod refers to, by name, as vkubelet read them. */
export interface PodRefs {
  readonly secrets: ReadonlyMap<string, Readonly<Record<string, string>>>;
  readonly configMaps: ReadonlyMap<string, Readonly<Record<string, string>>>;
}

export type Plan =
  | { readonly plan: MachinePlan }
  | { readonly unsupported: string }
  /** A Secret, ConfigMap or key it needs isn't there (yet): Kubernetes' CreateContainerConfigError. */
  | { readonly missing: string };

const MiB = 1024 ** 2;
/** Memory steps of a Virtax machine, and the smallest pod VM vkubelet makes. */
const MEMORY_STEP = 128 * MiB;
const MIN_MEMORY = 512 * MiB;
const DEFAULT_MEMORY = 512 * MiB;

export const POD_ROLE = "pod";

/** Labels that tie a Virtax machine to the pod it runs. */
export function podLabels(clusterName: string, pod: V1Pod): Record<string, string> {
  return {
    "vkube.cluster": clusterName,
    "vkube.role": POD_ROLE,
    "vkube.pod.uid": pod.metadata?.uid ?? "",
    "vkube.pod.namespace": pod.metadata?.namespace ?? "default",
    "vkube.pod.name": pod.metadata?.name ?? "",
  };
}

/** Kubernetes CPU quantity ("500m", "2") → whole Virtax processors, at least 1. */
export function parseCpu(q: string | undefined): number {
  if (!q) return 1;
  const cores = q.endsWith("m") ? Number(q.slice(0, -1)) / 1000 : Number(q);
  return Number.isFinite(cores) && cores > 0 ? Math.max(1, Math.ceil(cores)) : 1;
}

/** Kubernetes memory quantity ("256Mi", "1Gi", "500M", "1e9") → bytes, or undefined. */
export function parseMemory(q: string | undefined): number | undefined {
  if (!q) return undefined;
  const m = /^([0-9.e+]+)(Ki|Mi|Gi|Ti|k|K|M|G|T)?$/.exec(q.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit: Record<string, number> = {
    Ki: 1024, Mi: MiB, Gi: 1024 ** 3, Ti: 1024 ** 4,
    k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12,
  };
  const bytes = n * (m[2] ? unit[m[2]]! : 1);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
}

/** Bytes → a Virtax memory size: rounded up to 128 MiB steps, at least 512 MiB. */
export function machineMemory(bytes: number | undefined): number {
  const wanted = Math.max(MIN_MEMORY, bytes ?? DEFAULT_MEMORY);
  return Math.ceil(wanted / MEMORY_STEP) * MEMORY_STEP;
}

/** A Virtax machine name for a pod: lowercase letters, digits and hyphens, at most 63 characters. */
export function machineName(clusterName: string, namespace: string, podName: string): string {
  const raw = `${clusterName}-${namespace}-${podName}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return raw.slice(0, 63).replace(/-+$/, "");
}

function envOf(
  container: V1Container,
  pod: V1Pod,
  nodeName: string,
  refs: PodRefs,
  store: StoreBuilder,
): { env: Record<string, string>; secretEnv: Record<string, string> } | { missing: string } | { unsupported: string } {
  const env: Record<string, string> = {};
  const secretEnv: Record<string, string> = {};
  // envFrom first: explicit env entries override it, as in Kubernetes.
  for (const from of container.envFrom ?? []) {
    const prefix = from.prefix ?? "";
    if (from.configMapRef?.name) {
      const cm = refs.configMaps.get(from.configMapRef.name);
      if (!cm) {
        if (from.configMapRef.optional) continue;
        return { missing: `configmap ${from.configMapRef.name}` };
      }
      for (const [k, v] of Object.entries(cm)) env[prefix + k] = v;
    } else if (from.secretRef?.name) {
      const s = refs.secrets.get(from.secretRef.name);
      if (!s) {
        if (from.secretRef.optional) continue;
        return { missing: `secret ${from.secretRef.name}` };
      }
      for (const [k, v] of Object.entries(s)) secretEnv[prefix + k] = store.key(`secret/${from.secretRef.name}/${k}`, v);
    }
  }
  for (const e of container.env ?? []) {
    delete env[e.name];
    delete secretEnv[e.name];
    if (e.value !== undefined || !e.valueFrom) {
      env[e.name] = e.value ?? "";
      continue;
    }
    const field = e.valueFrom.fieldRef?.fieldPath;
    const cmRef = e.valueFrom.configMapKeyRef;
    const sRef = e.valueFrom.secretKeyRef;
    if (field === "metadata.name") env[e.name] = pod.metadata?.name ?? "";
    else if (field === "metadata.namespace") env[e.name] = pod.metadata?.namespace ?? "default";
    else if (field === "spec.nodeName") env[e.name] = nodeName;
    else if (field === "metadata.uid") env[e.name] = pod.metadata?.uid ?? "";
    else if (cmRef) {
      const v = refs.configMaps.get(cmRef.name ?? "")?.[cmRef.key];
      if (v === undefined) {
        if (cmRef.optional) continue;
        return { missing: `key ${cmRef.key} of configmap ${cmRef.name}` };
      }
      env[e.name] = v;
    } else if (sRef) {
      const v = refs.secrets.get(sRef.name ?? "")?.[sRef.key];
      if (v === undefined) {
        if (sRef.optional) continue;
        return { missing: `key ${sRef.key} of secret ${sRef.name}` };
      }
      secretEnv[e.name] = store.key(`secret/${sRef.name}/${sRef.key}`, v);
    } else {
      return { unsupported: `env ${e.name} uses a valueFrom vkubelet does not support yet` };
    }
  }
  return { env, secretEnv };
}

/** Secret and ConfigMap volumes → files written into the VM from the pod's secret store. */
function filesOf(
  pod: V1Pod,
  container: V1Container,
  refs: PodRefs,
  store: StoreBuilder,
): { files: PlannedFile[] } | { missing: string } {
  const files: PlannedFile[] = [];
  const volumes = new Map((pod.spec?.volumes ?? []).map((v) => [v.name, v]));
  for (const mount of container.volumeMounts ?? []) {
    const vol = volumes.get(mount.name);
    if (!vol) continue;
    const source = vol.secret
      ? { kind: "secret", name: vol.secret.secretName ?? "", items: vol.secret.items, mode: vol.secret.defaultMode, optional: vol.secret.optional, data: refs.secrets.get(vol.secret.secretName ?? "") }
      : vol.configMap
        ? { kind: "configmap", name: vol.configMap.name ?? "", items: vol.configMap.items, mode: vol.configMap.defaultMode, optional: vol.configMap.optional, data: refs.configMaps.get(vol.configMap.name ?? "") }
        : undefined;
    if (!source) continue;
    if (!source.data) {
      if (source.optional) continue;
      return { missing: `${source.kind} ${source.name}` };
    }
    const entries = source.items?.length
      ? source.items.map((i) => ({ key: i.key, path: i.path, mode: i.mode }))
      : Object.keys(source.data).map((key) => ({ key, path: key, mode: undefined as number | undefined }));
    const dir = mount.mountPath.replace(/\/+$/, "");
    for (const { key, path, mode } of entries) {
      const value = source.data[key];
      if (value === undefined) {
        if (source.optional) continue;
        return { missing: `key ${key} of ${source.kind} ${source.name}` };
      }
      files.push({
        path: mount.subPath ? dir : `${dir}/${path}`,
        storeKey: store.key(`${source.kind}/${source.name}/${key}`, value),
        mode: mode ?? source.mode ?? 0o644,
      });
      if (mount.subPath) break;
    }
  }
  return { files };
}

/** Collects the values a pod's VM needs from a secret store, one store key per distinct value. */
class StoreBuilder {
  readonly values: Record<string, string> = {};
  private readonly keys = new Map<string, string>();
  key(source: string, value: string): string {
    let k = this.keys.get(source);
    if (!k) {
      k = `k${this.keys.size + 1}`;
      this.keys.set(source, k);
      this.values[k] = value;
    }
    return k;
  }
}

/** The Secrets and ConfigMaps a pod refers to (by name, in the pod's namespace). */
export function referencedObjects(pod: V1Pod): { secrets: Set<string>; configMaps: Set<string> } {
  const secrets = new Set<string>();
  const configMaps = new Set<string>();
  for (const c of pod.spec?.containers ?? []) {
    for (const f of c.envFrom ?? []) {
      if (f.secretRef?.name) secrets.add(f.secretRef.name);
      if (f.configMapRef?.name) configMaps.add(f.configMapRef.name);
    }
    for (const e of c.env ?? []) {
      if (e.valueFrom?.secretKeyRef?.name) secrets.add(e.valueFrom.secretKeyRef.name);
      if (e.valueFrom?.configMapKeyRef?.name) configMaps.add(e.valueFrom.configMapKeyRef.name);
    }
  }
  for (const v of pod.spec?.volumes ?? []) {
    if (v.secret?.secretName) secrets.add(v.secret.secretName);
    if (v.configMap?.name) configMaps.add(v.configMap.name);
  }
  return { secrets, configMaps };
}

const NO_REFS: PodRefs = { secrets: new Map(), configMaps: new Map() };

/** The Virtax machine that runs `pod`, or why vkubelet can't run it (yet). */
export function planMachine(pod: V1Pod, clusterName: string, nodeName: string, refs: PodRefs = NO_REFS): Plan {
  const spec = pod.spec;
  if (!spec) return { unsupported: "the pod has no spec" };
  if (spec.containers.length !== 1) {
    return { unsupported: `the pod has ${spec.containers.length} containers; vkubelet runs pods of exactly one` };
  }
  if ((spec.initContainers ?? []).length > 0) {
    return { unsupported: "the pod has init containers, which vkubelet does not support yet" };
  }
  const c = spec.containers[0]!;
  if (!c.image) return { unsupported: "the container has no image" };
  const store = new StoreBuilder();
  const envs = envOf(c, pod, nodeName, refs, store);
  if ("missing" in envs || "unsupported" in envs) return envs;
  const files = filesOf(pod, c, refs, store);
  if ("missing" in files) return files;
  const env = envs.env;

  const res = c.resources;
  const cpus = parseCpu(res?.limits?.["cpu"] ?? res?.requests?.["cpu"]);
  const memoryBytes = machineMemory(parseMemory(res?.limits?.["memory"] ?? res?.requests?.["memory"]));
  const policy = spec.restartPolicy ?? "Always";
  const whenItEnds = policy === "Never" ? "stop" : policy === "OnFailure" ? "restart-on-failure" : "restart";

  return {
    plan: {
      name: machineName(clusterName, pod.metadata?.namespace ?? "default", pod.metadata?.name ?? "pod"),
      image: c.image,
      ...(c.command && c.command.length > 0 ? { command: c.command } : {}),
      ...(c.args && c.args.length > 0 ? { args: c.args } : {}),
      env,
      secretEnv: envs.secretEnv,
      files: files.files,
      store: store.values,
      cpus,
      memoryBytes,
      whenItEnds,
      labels: podLabels(clusterName, pod),
    },
  };
}

function ipOf(machine: Machine): string | undefined {
  const net = machine.devices.find((d) => d.kind === "net");
  return net?.kind === "net" ? net.ip : undefined;
}

/**
 * The pod status that describes `machine` (undefined while vkubelet is still making it).
 * `waitingReason`/`message` describe a pod whose machine isn't there yet.
 */
export function podStatusFor(
  pod: V1Pod,
  machine: Machine | undefined,
  hostIp: string,
  waiting?: { reason: string; message?: string },
): V1PodStatus {
  const c = pod.spec!.containers[0]!;
  const now = new Date();
  const startTime = pod.status?.startTime ?? now;
  const base = { name: c.name, image: c.image ?? "", imageID: c.image ?? "", restartCount: 0 };
  const cond = (type: string, ok: boolean) => ({
    type,
    status: ok ? "True" : "False",
    lastTransitionTime: now,
  });

  if (!machine || machine.phase !== "running") {
    const ended = machine?.kind === "oci" && machine.phase === "stopped" ? machine.ended : undefined;
    if (ended) {
      const exitCode = "code" in ended ? ended.code : 128;
      const succeeded = exitCode === 0;
      return {
        phase: succeeded ? "Succeeded" : "Failed",
        hostIP: hostIp,
        startTime,
        conditions: [cond("PodScheduled", true), cond("Initialized", true), cond("ContainersReady", false), cond("Ready", false)],
        containerStatuses: [{
          ...base,
          containerID: `virtax://${machine!.id}`,
          ready: false,
          started: false,
          state: {
            terminated: {
              exitCode,
              reason: succeeded ? "Completed" : "Error",
              ...("signal" in ended ? { signal: 9, message: `ended by signal ${ended.signal}` } : {}),
              finishedAt: now,
            },
          },
        }],
      };
    }
    return {
      phase: "Pending",
      hostIP: hostIp,
      startTime,
      conditions: [cond("PodScheduled", true), cond("Initialized", true), cond("ContainersReady", false), cond("Ready", false)],
      containerStatuses: [{
        ...base,
        ready: false,
        started: false,
        state: { waiting: { reason: waiting?.reason ?? "ContainerCreating", ...(waiting?.message ? { message: waiting.message } : {}) } },
      }],
    };
  }

  const ip = ipOf(machine);
  return {
    phase: "Running",
    hostIP: hostIp,
    ...(ip ? { podIP: ip, podIPs: [{ ip }] } : {}),
    startTime,
    conditions: [cond("PodScheduled", true), cond("Initialized", true), cond("ContainersReady", true), cond("Ready", true)],
    containerStatuses: [{
      ...base,
      containerID: `virtax://${machine.id}`,
      ready: true,
      started: true,
      state: { running: { startedAt: startTime } },
    }],
  };
}

/** The fields of a status that matter for deciding whether to write it again. */
export function statusKey(s: V1PodStatus): string {
  const cs = s.containerStatuses?.[0];
  return JSON.stringify([
    s.phase,
    s.podIP,
    cs?.ready,
    cs?.state?.waiting?.reason,
    cs?.state?.waiting?.message,
    cs?.state?.terminated?.exitCode,
    cs?.containerID,
  ]);
}
