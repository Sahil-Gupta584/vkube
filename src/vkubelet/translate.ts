import type { V1Container, V1Pod, V1PodStatus } from "@kubernetes/client-node";
import type { Machine } from "virtax";

/** What vkubelet asks Virtax for to run one pod. Pure data, so it can be unit-tested. */
export interface MachinePlan {
  readonly name: string;
  readonly image: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly whenItEnds: "stop" | "restart" | "restart-on-failure";
  readonly labels: Readonly<Record<string, string>>;
}

export type Plan = { readonly plan: MachinePlan } | { readonly unsupported: string };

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

function envOf(container: V1Container, pod: V1Pod, nodeName: string): Record<string, string> | string {
  const env: Record<string, string> = {};
  for (const e of container.env ?? []) {
    if (e.value !== undefined) {
      env[e.name] = e.value;
      continue;
    }
    const field = e.valueFrom?.fieldRef?.fieldPath;
    if (field === "metadata.name") env[e.name] = pod.metadata?.name ?? "";
    else if (field === "metadata.namespace") env[e.name] = pod.metadata?.namespace ?? "default";
    else if (field === "spec.nodeName") env[e.name] = nodeName;
    else if (e.valueFrom) return `env ${e.name} uses valueFrom, which vkubelet does not support yet`;
    else env[e.name] = "";
  }
  return env;
}

/** The Virtax machine that runs `pod`, or why vkubelet can't run it. */
export function planMachine(pod: V1Pod, clusterName: string, nodeName: string): Plan {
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
  const env = envOf(c, pod, nodeName);
  if (typeof env === "string") return { unsupported: env };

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
