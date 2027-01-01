#!/usr/bin/env node
import { Command } from "commander";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Clusters, ipOf } from "./clusters.js";
import { fork, save, sleep, wake } from "./lifecycle.js";
import { openVirtax } from "./virtax.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = JSON.parse(
  readFileSync(resolve(__dirname, "..", "..", "package.json"), "utf8"),
).version as string;

export const DEFAULT_STATE_DIR = resolve(homedir(), ".vkube");

interface GlobalOpts {
  api?: string;
  key?: string;
  state?: string;
}

const fmtMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);

const program = new Command()
  .name("vkube")
  .version(PKG_VERSION, "-v, --version", "Show the vkube version")
  .description(
    "Kubernetes on Virtax: every pod runs as its own Virtax VM.\n" +
      "vkube makes and manages clusters (like kind); you run your workloads with kubectl.",
  )
  .option("--api <address>", "Virtax API (defaults to $VIRTAX_API or 172.31.255.251)")
  .option("--key <secret>", "Virtax API key (defaults to $VIRTAX_API_KEY)")
  .option("--state <dir>", "vkube's state directory", DEFAULT_STATE_DIR);

async function withClusters<T>(fn: (clusters: Clusters) => Promise<T>): Promise<T> {
  const opts = program.opts<GlobalOpts>();
  const conn = await openVirtax({
    ...(opts.api ? { endpoint: opts.api } : {}),
    ...(opts.key ? { apiKey: opts.key } : {}),
  });
  const apiKey = opts.key ?? process.env["VIRTAX_API_KEY"];
  try {
    return await fn(
      new Clusters(
        conn.client,
        resolve(opts.state ?? DEFAULT_STATE_DIR),
        { endpoint: conn.endpoint, ...(apiKey ? { apiKey } : {}) },
        resolve(process.argv[1]!),
      ),
    );
  } finally {
    await conn.close();
  }
}

program
  .command("create")
  .alias("up")
  .argument("<name>", "Cluster name")
  .description("Make a cluster: a control-plane VM, and vkubelet running every pod as its own VM")
  .action(async (name: string) => {
    await withClusters(async (clusters) => {
      const start = Date.now();
      const c = await clusters.create(name);
      console.log(`Created ${c.name} in ${fmtMs(Date.now() - start)}: control plane ${c.controlIp}, node "virtax" Ready`);
      console.log(`Kubeconfig: ${c.kubeconfigPath}`);
      console.log(
        c.kubelet?.kind === "systemd"
          ? `vkubelet:   systemd service ${c.kubelet.service}, log ${c.logPath}`
          : `vkubelet:   pid ${c.kubelet?.pid} (no systemd: not restarted if it dies), log ${c.logPath}`,
      );
      console.log(`\nEvery pod becomes a Virtax VM, e.g.:`);
      console.log(`  export KUBECONFIG=${c.kubeconfigPath}`);
      console.log(`  kubectl create deployment web --image=nginx:alpine --replicas=2`);
    });
  });

program
  .command("destroy")
  .aliases(["delete", "down"])
  .argument("<name>", "Cluster name")
  .description("Remove a cluster: vkubelet, the control-plane VM, every pod VM and the network")
  .action(async (name: string) => {
    await withClusters(async (clusters) => {
      const removed = await clusters.destroy(name);
      console.log(`Destroyed ${name}: ${removed} VMs and its network`);
    });
  });

program
  .command("save")
  .alias("snapshot")
  .argument("<name>", "Cluster name")
  .argument("<snapshot>", "Snapshot name")
  .description("Snapshot the whole cluster: memory and disks of the control-plane VM and every pod VM")
  .action(async (name: string, snapshot: string) => {
    await withClusters(async (clusters) => {
      const s = await save(clusters, name, snapshot);
      console.log(`Saved ${name}@${s.name}: ${s.machines.length} VMs in ${fmtMs(s.captureMs)}`);
    });
  });

program
  .command("fork")
  .argument("<source>", "Cluster to fork")
  .argument("<name>", "Name of the new cluster")
  .option("--from <snapshot>", "Snapshot to fork from (default: take one now)")
  .description("Copy a cluster, with its running pods and their memory, onto a new isolated network")
  .action(async (source: string, name: string, cmdOpts: { from?: string }) => {
    await withClusters(async (clusters) => {
      const start = Date.now();
      const { cluster, snapshot } = await fork(clusters, source, name, cmdOpts.from);
      console.log(`Forked ${source}@${snapshot} -> ${cluster.name} in ${fmtMs(Date.now() - start)}: control plane ${cluster.controlIp}`);
      console.log(`Kubeconfig: ${cluster.kubeconfigPath}`);
    });
  });

program
  .command("sleep")
  .argument("<name>", "Cluster name")
  .description("Hibernate every VM of the cluster (no CPU or RAM used) and stop its vkubelet")
  .action(async (name: string) => {
    await withClusters(async (clusters) => {
      const start = Date.now();
      const n = await sleep(clusters, name);
      console.log(`${name} is asleep: ${n} VMs hibernated in ${fmtMs(Date.now() - start)}`);
    });
  });

program
  .command("wake")
  .argument("<name>", "Cluster name")
  .description("Wake every VM of the cluster and start its vkubelet again")
  .action(async (name: string) => {
    await withClusters(async (clusters) => {
      const start = Date.now();
      const n = await wake(clusters, name);
      console.log(`${name} is awake: ${n} VMs woken, node "virtax" Ready in ${fmtMs(Date.now() - start)}`);
    });
  });

program
  .command("ls")
  .alias("list")
  .description("List clusters: their VMs (control plane and pods), vkubelet, snapshots and parent")
  .action(async () => {
    await withClusters(async (clusters) => {
      const all = await clusters.list();
      if (all.length === 0) {
        console.log("No clusters. Make one with: vkube create <name>");
        return;
      }
      for (const c of all) {
        const machines = await clusters.client.machine.list({ labels: { "vkube.cluster": c.name } });
        const parent = c.parent ? `  forked from ${c.parent.cluster}@${c.parent.snapshot}` : "";
        console.log(`${c.name}  [${c.status ?? "running"}]  vkubelet: ${clusters.kubeletState(c)}${parent}`);
        const rows = machines
          .map((m) => {
            const pod = m.labels?.["vkube.pod.name"];
            const what = m.id === c.controlMachineId ? "control plane" : pod ? `pod ${m.labels?.["vkube.pod.namespace"]}/${pod}` : "vm";
            return { what, phase: m.phase, ip: ipOf(m) ?? "-", id: m.id };
          })
          .sort((a, b) => (a.what === "control plane" ? -1 : b.what === "control plane" ? 1 : a.what.localeCompare(b.what)));
        for (const r of rows) {
          console.log(`  ├─ ${r.what.padEnd(40)} ${r.phase.padEnd(11)} ${r.ip.padEnd(13)} ${r.id}`);
        }
        if (!machines.some((m) => m.id === c.controlMachineId)) {
          console.log(`  ├─ control plane ${c.controlMachineId} is missing on Virtax`);
        }
        const snaps = c.snapshots ?? [];
        console.log(
          snaps.length > 0
            ? `  └─ snapshots: ${snaps.map((s) => `${s.name} (${s.machines.length} VMs, ${fmtMs(s.captureMs)})`).join(", ")}`
            : `  └─ snapshots: none`,
        );
      }
    });
  });

program
  .command("expose")
  .argument("<name>", "Cluster name")
  .option("--via <host:port>", "The address other computers reach the public port at, if not its own")
  .description("Let kubectl on other computers reach the cluster: a Virtax public port to its API server")
  .action(async (name: string, cmdOpts: { via?: string }) => {
    await withClusters(async (clusters) => {
      const { cluster, kubeconfig, endpoint } = await clusters.expose(name, cmdOpts.via);
      const p = cluster.publicApi!;
      console.log(`API server of ${name} on Virtax public port ${p.address}:${p.port}`);
      console.log(`Kubeconfig for other computers: ${kubeconfig} (server https://${endpoint})`);
      if (!cmdOpts.via) {
        console.log(`If that address isn't reachable from where kubectl runs, put a forward in front of it and run:`);
        console.log(`  vkube expose ${name} --via <public-host>:<port>`);
      }
    });
  });

program
  .command("use")
  .argument("<name>", "Cluster name")
  .description("Set this cluster as the current kubectl context (merges into ~/.kube/config, like gcloud/aws eks)")
  .action(async (name: string) => {
    await withClusters(async (clusters) => {
      const cluster = await clusters.require(name);
      const kubeDir = resolve(homedir(), ".kube");
      const kubeConfigPath = resolve(kubeDir, "config");
      await mkdir(kubeDir, { recursive: true });

      // Read the cluster's kubeconfig
      const clusterKc = await readFile(cluster.kubeconfigPath, "utf8");

      // Parse the existing ~/.kube/config, or start from scratch
      let existing = "";
      try { existing = await readFile(kubeConfigPath, "utf8"); } catch { /* not found */ }

      // Merge: remove any existing vkube entry for this cluster, then append
      const contextName = `vkube-${name}`;
      if (existing) {
        // Strip existing vkube-<name> cluster/user/context blocks
        existing = existing
          .replace(new RegExp(`- cluster:\\s*\\n(?:[ \\t]+.*\\n)*?[ \\t]+name: ${contextName}\\n`, "gm"), "")
          .replace(new RegExp(`- context:\\s*\\n(?:[ \\t]+.*\\n)*?[ \\t]+name: ${contextName}\\n`, "gm"), "")
          .replace(new RegExp(`- name: ${contextName}\\n(?:[ \\t]+.*\\n)*?  user:.*\\n`, "gm"), "");
      }

      // Re-label the cluster's kubeconfig entries to contextName
      const renamed = clusterKc
        .replace(/name: default/g, `name: ${contextName}`)
        .replace(/cluster: default/g, `cluster: ${contextName}`)
        .replace(/user: default/g, `user: ${contextName}`);

      // Extract clusters/users/contexts blocks from renamed kubeconfig
      const extract = (key: string, src: string) => {
        const m = src.match(new RegExp(`^${key}:(\\n(?:[ \\t].*\\n?)*)`, "m"));
        return m ? m[1] : "\n";
      };

      if (!existing) {
        // Write a fresh config
        const fresh = renamed.replace(/^current-context:.*$/m, `current-context: ${contextName}`);
        await writeFile(kubeConfigPath, fresh, { mode: 0o600 });
      } else {
        // Append clusters/users/contexts entries and set current-context
        const addClusters = extract("clusters", renamed);
        const addUsers = extract("users", renamed);
        const addContexts = extract("contexts", renamed);

        let merged = existing.trim() + "\n";
        merged = merged.replace(/^(clusters:)([\s\S]*?)(?=\n\w|\n$|$)/m, `$1$2${addClusters}`);
        merged = merged.replace(/^(users:)([\s\S]*?)(?=\n\w|\n$|$)/m, `$1$2${addUsers}`);
        merged = merged.replace(/^(contexts:)([\s\S]*?)(?=\n\w|\n$|$)/m, `$1$2${addContexts}`);
        merged = merged.replace(/^current-context:.*$/m, `current-context: ${contextName}`);
        if (!merged.includes("current-context:")) merged += `\ncurrent-context: ${contextName}\n`;
        await writeFile(kubeConfigPath, merged, { mode: 0o600 });
      }

      console.log(`Switched to cluster "${name}" (context: ${contextName})`);
      console.log(`kubectl is now talking to: ${cluster.controlIp}`);
    });
  });

program
  .command("kubeconfig")
  .argument("<name>", "Cluster name")
  .description("Print the path of a cluster's kubeconfig (use: export KUBECONFIG=$(vkube kubeconfig NAME))")
  .action(async (name: string) => {
    await withClusters(async (clusters) => {
      console.log((await clusters.require(name)).kubeconfigPath);
    });
  });

program
  .command("kubelet", { hidden: true })
  .argument("<name>", "Cluster name")
  .description("Run vkubelet for a cluster in the foreground (what its systemd service runs)")
  .action(async (name: string) => {
    await withClusters((clusters) => clusters.runKubelet(name));
  });

program.parseAsync(process.argv).catch((error) => {
  console.error(`vkube: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
