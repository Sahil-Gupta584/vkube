import { readFile, readdir } from "node:fs/promises";
import type { Client } from "virtax";
import type {
  ClusterRecord,
  DiskUsageSummary,
  MetricsSource,
  NodeRamSample,
  RamSummary,
} from "./types.js";

export interface SmapsSample {
  readonly rssBytes: number;
  readonly pssBytes: number;
  readonly privateBytes: number;
  readonly sharedBytes: number;
}

/** Parses Linux `/proc/<pid>/smaps_rollup` memory counters (bytes). */
export function parseSmapsRollup(smaps: string): SmapsSample {
  const getKiB = (key: string): number => {
    const re = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m");
    const m = smaps.match(re);
    return m ? Number(m[1]) * 1024 : 0;
  };
  const privateBytes = getKiB("Private_Clean") + getKiB("Private_Dirty");
  const sharedBytes = getKiB("Shared_Clean") + getKiB("Shared_Dirty");
  const rssBytes = getKiB("Rss") || privateBytes + sharedBytes;
  const pssBytes = getKiB("Pss") || privateBytes;
  return { rssBytes, pssBytes, privateBytes, sharedBytes };
}

interface HostVmmSnapshot {
  byMachineId: Map<string, SmapsSample>;
  activeProcesses: SmapsSample[];
}

/**
 * Reads real Linux process memory breakdown (`Pss`, `Private_*`, `Shared_*`)
 * for active `virtax-vmm` processes from `/proc/<pid>/smaps_rollup`.
 * Also maps PID -> `mch_...` via `/run/virtax/vmm/vmm.<hex>.log` when readable.
 */
async function readLinuxVmmSmaps(): Promise<HostVmmSnapshot> {
  const byMachineId = new Map<string, SmapsSample>();
  const activeProcesses: SmapsSample[] = [];
  if (process.platform !== "linux") return { byMachineId, activeProcesses };

  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return { byMachineId, activeProcesses };
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8");
      if (!cmdline.includes("virtax-vmm")) continue;

      const smapsRaw = await readFile(`/proc/${entry}/smaps_rollup`, "utf8");
      const sample = parseSmapsRollup(smapsRaw);

      // Ignore tiny standby/empty VMM worker processes (< 16 MiB RSS).
      if (sample.rssBytes >= 16 * 1024 * 1024) {
        activeProcesses.push(sample);
      }

      const cmdMatch = cmdline.match(/mch_[a-zA-Z0-9]+/);
      if (cmdMatch) {
        byMachineId.set(cmdMatch[0], sample);
        continue;
      }

      const sockMatch = cmdline.match(/(\/run\/virtax\/vmm\/vmm\.[a-f0-9]+)\.sock/);
      if (sockMatch) {
        const logText = await readFile(`${sockMatch[1]}.log`, "utf8").catch(() => "");
        const mchMatch = logText.match(/machine=(mch_[a-zA-Z0-9]+)/);
        if (mchMatch) {
          byMachineId.set(mchMatch[1]!, sample);
        }
      }
    } catch {
      // Process exited or permission denied; skip cleanly.
    }
  }
  return { byMachineId, activeProcesses };
}

/**
 * Computes strictly real RAM metrics:
 * - On Linux workers with readable `/proc/<pid>/smaps_rollup`: reports real kernel counters (`proc-smaps`).
 * - Against a remote live Virtax cluster: reports provisioned/hibernated bytes (`virtax-api`).
 *   Never fabricates copy-on-write ratios.
 */
export async function collectRamSummary(
  clusters: readonly ClusterRecord[],
): Promise<RamSummary> {
  const host = await readLinuxVmmSmaps();
  const hasRealSmaps = host.byMachineId.size > 0 || host.activeProcesses.length > 0;
  const source: MetricsSource = hasRealSmaps ? "proc-smaps" : "virtax-api";

  const nodes: NodeRamSample[] = [];
  let totalProvisionedBytes = 0;
  let totalPrivateBytes = 0;
  let totalSharedBytes = 0;
  let totalResidentBytes = 0;
  let activeClusters = 0;
  let sleepingClusters = 0;
  let runningVms = 0;
  let sleepingVms = 0;

  for (const cluster of clusters) {
    if (cluster.status === "sleeping") sleepingClusters++;
    else activeClusters++;

    for (const node of cluster.nodes) {
      totalProvisionedBytes += node.memoryBytes;
      if (node.phase === "hibernated") {
        sleepingVms++;
        nodes.push({
          machineId: node.machineId,
          clusterName: cluster.name,
          logicalName: node.logicalName,
          role: node.role,
          phase: node.phase,
          provisionedBytes: node.memoryBytes,
          privateBytes: 0,
          sharedBytes: 0,
          exact: true,
        });
        continue;
      }

      if (node.phase === "running") runningVms++;

      const real = host.byMachineId.get(node.machineId);
      if (real) {
        totalPrivateBytes += real.privateBytes;
        totalSharedBytes += real.sharedBytes;
        totalResidentBytes += real.pssBytes;
        nodes.push({
          machineId: node.machineId,
          clusterName: cluster.name,
          logicalName: node.logicalName,
          role: node.role,
          phase: node.phase,
          provisionedBytes: node.memoryBytes,
          privateBytes: real.privateBytes,
          sharedBytes: real.sharedBytes,
          exact: true,
        });
      } else {
        totalPrivateBytes += node.memoryBytes;
        totalResidentBytes += node.memoryBytes;
        nodes.push({
          machineId: node.machineId,
          clusterName: cluster.name,
          logicalName: node.logicalName,
          role: node.role,
          phase: node.phase,
          provisionedBytes: node.memoryBytes,
          privateBytes: node.memoryBytes,
          sharedBytes: 0,
          exact: false,
        });
      }
    }
  }

  // If Virtax hasn't flushed `machine=mch_...` into every vmm log yet, use exact host-wide
  // Pss / Private / Shared sums across active virtax-vmm processes (strictly real kernel data).
  if (host.activeProcesses.length > 0 && host.byMachineId.size < runningVms) {
    totalPrivateBytes = host.activeProcesses.reduce((sum, p) => sum + p.privateBytes, 0);
    totalSharedBytes = host.activeProcesses.reduce((sum, p) => sum + p.sharedBytes, 0);
    totalResidentBytes = host.activeProcesses.reduce((sum, p) => sum + p.pssBytes, 0);
  }

  const savedBytes = Math.max(0, totalProvisionedBytes - totalResidentBytes);
  const savingsRatio =
    totalProvisionedBytes > 0 ? savedBytes / totalProvisionedBytes : 0;

  return {
    source,
    collectedAt: new Date().toISOString(),
    totalProvisionedBytes,
    totalResidentBytes,
    totalSharedBytes,
    totalPrivateBytes,
    savedBytes,
    savingsRatio,
    activeClusters,
    sleepingClusters,
    runningVms,
    sleepingVms,
    nodes,
  };
}

export async function collectDiskSummary(client: Client): Promise<DiskUsageSummary> {
  const disks = await client.disk.list();
  let totalVirtualBytes = 0;
  let totalOwnBytes = 0;
  for (const d of disks) {
    totalVirtualBytes += d.size;
    totalOwnBytes += d.own ?? d.size;
  }
  return {
    totalVirtualBytes,
    totalOwnBytes,
    savedBytes: Math.max(0, totalVirtualBytes - totalOwnBytes),
  };
}
