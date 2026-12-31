#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { VKubeEngine } from "./cluster.js";
import { startServer } from "./server.js";
import { DEFAULT_STATE_FILE, StateStore } from "./store.js";
import { openVirtax } from "./virtax.js";
import { PodClusters } from "./vkubelet/up.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, "..", "web");
const PKG_VERSION = JSON.parse(
  readFileSync(resolve(__dirname, "..", "..", "package.json"), "utf8"),
).version as string;

interface GlobalOpts {
  api?: string;
  key?: string;
  state?: string;
}

async function withEngine<T>(
  opts: GlobalOpts,
  fn: (engine: VKubeEngine, close: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const conn = await openVirtax({
    ...(opts.api ? { endpoint: opts.api } : {}),
    ...(opts.key ? { apiKey: opts.key } : {}),
  });
  const statePath = opts.state ?? DEFAULT_STATE_FILE;
  const store = new StateStore(statePath);
  const engine = new VKubeEngine(conn.client, store, conn.endpoint);
  await engine.init();
  return fn(engine, conn.close);
}

const fmtMs = (ms?: number) =>
  ms === undefined ? "—" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;

async function withPodClusters<T>(
  opts: GlobalOpts,
  fn: (pods: PodClusters, stateFile: string) => Promise<T>,
): Promise<T> {
  const conn = await openVirtax({
    ...(opts.api ? { endpoint: opts.api } : {}),
    ...(opts.key ? { apiKey: opts.key } : {}),
  });
  const stateFile = resolve(opts.state ?? DEFAULT_STATE_FILE);
  const apiKey = opts.key ?? process.env["VIRTAX_API_KEY"];
  try {
    return await fn(
      new PodClusters(conn.client, stateFile, { endpoint: conn.endpoint, ...(apiKey ? { apiKey } : {}) }),
      stateFile,
    );
  } finally {
    await conn.close();
  }
}

const program = new Command()
  .name("vkube")
  .version(PKG_VERSION, "-v, --version", "Show vkube CLI version")
  .description("Snapshot, fork, roll back, and hibernate multi-VM k3s clusters on Virtax")
  .option("--api <url>", "Virtax API endpoint (defaults to $VIRTAX_API or 172.31.255.251)")
  .option("--key <secret>", "Virtax API key (defaults to $VIRTAX_API_KEY)")
  .option("--state <file>", "Path to local state.json");

program
  .command("create")
  .argument("<name>", "Cluster name")
  .option("-n, --nodes <count>", "Number of k3s nodes (1 server + N-1 workers)", "3")
  .option("--cpus <count>", "vCPUs per node", "2")
  .option("--memory <gib>", "Memory (GiB) per node", "2")
  .option("--image <oci>", "Base OCI image")
  .action(async (name: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const c = await engine.createCluster({
          name,
          nodes: Number(cmdOpts.nodes),
          cpus: Number(cmdOpts.cpus),
          memoryGiB: Number(cmdOpts.memory),
          ...(cmdOpts.image ? { image: cmdOpts.image } : {}),
        });
        console.log(`Created ${c.name} (${c.nodes.length} nodes) in ${fmtMs(c.lastActionMs)}`);
        console.log(`Network:    ${c.networkId}`);
        if (c.kubeconfigPath) console.log(`Kubeconfig: ${c.kubeconfigPath}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("save")
  .argument("<cluster>", "Cluster name")
  .argument("<snapshot>", "Snapshot name")
  .option("--note <text>", "Optional note")
  .option("--pin", "Pin captured points on all workers")
  .action(async (cluster: string, snapshot: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const s = await engine.saveCluster({
          cluster,
          name: snapshot,
          ...(cmdOpts.note ? { note: cmdOpts.note } : {}),
          pin: Boolean(cmdOpts.pin),
        });
        console.log(`Saved ${cluster}@${s.name} (${s.nodes.length} points) in ${fmtMs(s.captureMs)}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("fork")
  .argument("<source>", "Source cluster name")
  .argument("<target>", "New forked cluster name")
  .option("--from <snapshot>", "Snapshot name or ID (defaults to latest)")
  .action(async (source: string, target: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const c = await engine.forkCluster({
          source,
          name: target,
          ...(cmdOpts.from ? { fromSnapshot: cmdOpts.from } : {}),
        });
        console.log(`Forked ${source} -> ${c.name} in ${fmtMs(c.lastActionMs)} (net ${c.networkId})`);
        if (c.kubeconfigPath) console.log(`Kubeconfig: ${c.kubeconfigPath}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("rollback")
  .argument("<cluster>", "Cluster name")
  .requiredOption("--to <snapshot>", "Target snapshot name or ID")
  .action(async (cluster: string, cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const c = await engine.rollbackCluster({ cluster, toSnapshot: cmdOpts.to });
        console.log(`Rolled back ${cluster} to ${cmdOpts.to} in ${fmtMs(c.lastActionMs)} (status: ${c.status})`);
        if (c.kubeconfigPath) console.log(`Kubeconfig: ${c.kubeconfigPath}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("sleep")
  .argument("<cluster>", "Cluster name")
  .action(async (cluster: string) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const c = await engine.sleepCluster(cluster);
        console.log(`Hibernated ${c.name} (${c.nodes.length} nodes) in ${fmtMs(c.lastActionMs)}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("wake")
  .argument("<cluster>", "Cluster name")
  .action(async (cluster: string) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const c = await engine.wakeCluster(cluster);
        console.log(`Woke ${c.name} (${c.status}) in ${fmtMs(c.lastActionMs)}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("break")
  .argument("<cluster>", "Forked cluster to inject CoreDNS outage into")
  .action(async (cluster: string) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        await engine.breakCluster(cluster);
        console.log(`Injected CoreDNS outage on ${cluster}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("destroy")
  .argument("<cluster>", "Cluster name")
  .action(async (cluster: string) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        await engine.destroyCluster(cluster);
        console.log(`Destroyed ${cluster}`);
      } finally {
        await close();
      }
    });
  });

const fmtGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

function printClusterDetails(
  c: {
    name: string;
    status: string;
    networkId: string;
    parentCluster?: string | undefined;
    parentSnapshotName?: string | undefined;
    k3sVersion: string;
    kubeconfigPath?: string | undefined;
    nodes: readonly {
      logicalName: string;
      role: string;
      machineId: string;
      ip?: string | undefined;
      phase: string;
      cpus: number;
      memoryBytes: number;
    }[];
  },
  snapshots: readonly { name: string; clusterName: string; captureMs: number; pinned: boolean }[],
): void {
  const parent = c.parentCluster ? ` <- ${c.parentCluster}@${c.parentSnapshotName ?? "latest"}` : "";
  console.log(`${c.name}  [${c.status}]  ${c.nodes.length} nodes  ${c.networkId}${parent}`);
  for (const n of c.nodes) {
    const ip = n.ip ?? "—";
    console.log(
      `  ├─ ${n.logicalName.padEnd(6)} ${n.role.padEnd(7)} [${n.phase}]  ${ip.padEnd(13)} ${n.cpus}c / ${fmtGiB(n.memoryBytes)}  ${n.machineId}`,
    );
  }
  const ownSnaps = snapshots.filter((s) => s.clusterName === c.name);
  if (ownSnaps.length > 0) {
    const list = ownSnaps
      .map((s) => `${s.name} (${fmtMs(s.captureMs)}${s.pinned ? ", pinned" : ""})`)
      .join(", ");
    console.log(`  └─ snapshots: ${list}`);
  }
}

program
  .command("ls")
  .description("List clusters, VMs, snapshots, and RAM summary")
  .action(async () => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const state = await engine.getState();
        if (state.clusters.length === 0) {
          console.log("No clusters found.");
          return;
        }
        for (const c of state.clusters) {
          printClusterDetails(c, state.snapshots);
        }
        // Only real per-process kernel counters say anything about shared RAM; the API fallback
        // has no sharing data, so its "0% saved" line would only mislead.
        if (state.ram.source === "proc-smaps") {
          const savedGiB = (state.ram.savedBytes / 1024 ** 3).toFixed(2);
          console.log(`\nRAM (kernel smaps) · Saved: ${savedGiB} GiB (${Math.round(state.ram.savingsRatio * 100)}%) by copy-on-write sharing`);
        }
      } finally {
        await close();
      }
    });
  });

program
  .command("get")
  .alias("inspect")
  .argument("<cluster>", "Cluster name")
  .description("Show VMs, snapshots, network, and kubeconfig for one cluster")
  .action(async (clusterName: string) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      try {
        const state = await engine.getState();
        const c = state.clusters.find((x) => x.name === clusterName);
        if (!c) {
          throw new Error(`Cluster "${clusterName}" not found.`);
        }
        printClusterDetails(c, state.snapshots);
        console.log(`  k3s:        ${c.k3sVersion}`);
        if (c.kubeconfigPath) console.log(`  kubeconfig: ${c.kubeconfigPath}`);
      } finally {
        await close();
      }
    });
  });

program
  .command("up")
  .argument("<name>", "Cluster name")
  .description("Pods as VMs: make a control-plane VM and run every pod as its own Virtax VM (use kubectl)")
  .action(async (name: string) => {
    const opts = program.opts<GlobalOpts>();
    await withPodClusters(opts, async (pods) => {
      const start = Date.now();
      const c = await pods.up({ name, cliPath: resolve(process.argv[1]!) });
      console.log(`Cluster ${c.name} is up in ${fmtMs(Date.now() - start)}: control plane ${c.controlIp}, node "virtax" Ready`);
      console.log(`Kubeconfig: ${c.kubeconfigPath}`);
      console.log(
        c.kubelet?.kind === "systemd"
          ? `vkubelet:   systemd service ${c.kubelet.service}, log ${c.logPath}`
          : `vkubelet:   pid ${c.kubelet?.pid} (no systemd: not restarted if it dies), log ${c.logPath}`,
      );
      console.log(`\nEvery pod scheduled on it becomes a Virtax VM, e.g.:`);
      console.log(`  KUBECONFIG=${c.kubeconfigPath} kubectl create deployment web --image=nginx --replicas=2`);
    });
  });

program
  .command("down")
  .argument("<name>", "Cluster name")
  .description("Stop vkubelet and remove the cluster's control-plane VM, pod VMs and network")
  .action(async (name: string) => {
    const opts = program.opts<GlobalOpts>();
    await withPodClusters(opts, async (pods) => {
      const removed = await pods.down(name);
      console.log(`Removed ${name}: ${removed} VMs and its network`);
    });
  });

program
  .command("kubelet")
  .argument("<name>", "Cluster name")
  .description("Run vkubelet for a cluster in the foreground (vkube up starts it in the background)")
  .action(async (name: string) => {
    const opts = program.opts<GlobalOpts>();
    await withPodClusters(opts, (pods) => pods.runKubelet(name));
  });

program
  .command("ui")
  .description("Start the vkube API + live web console")
  .option("-p, --port <port>", "HTTP port", "3847")
  .option("--host <host>", "Bind host", "127.0.0.1")
  .action(async (cmdOpts) => {
    const opts = program.opts<GlobalOpts>();
    await withEngine(opts, async (engine, close) => {
      const srv = await startServer({
        engine,
        port: Number(cmdOpts.port),
        host: cmdOpts.host,
        staticDir: WEB_DIR,
      });
      console.log(`vkube console running at ${srv.url}`);

      const shutdown = async () => {
        await srv.close();
        await close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    });
  });

program.parseAsync(process.argv).catch((error) => {
  console.error(`vkube: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
