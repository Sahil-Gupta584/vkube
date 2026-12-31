#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Clusters } from "./clusters.js";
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
