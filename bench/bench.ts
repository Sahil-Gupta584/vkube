/**
 * Measures cold cluster create, multi-VM snapshot capture, cluster fork,
 * break + rollback, and whole-cluster hibernate/wake latency on a LIVE Virtax cluster.
 *
 * Usage:
 *   VIRTAX_API=https://api.example.com VIRTAX_API_KEY=... npm run bench
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VKubeEngine } from "../src/cluster.js";
import { StateStore } from "../src/store.js";
import { openVirtax } from "../src/virtax.js";

const tempDir = await mkdtemp(join(tmpdir(), "vkube-bench-"));
const conn = await openVirtax({});
const store = new StateStore(join(tempDir, "state.json"));
const engine = new VKubeEngine(conn.client, store, conn.endpoint);
await engine.init();

interface Row {
  operation: string;
  ms: number;
  notes: string;
}

const rows: Row[] = [];
const run = async (operation: string, notes: string, fn: () => Promise<void>) => {
  const t0 = performance.now();
  await fn();
  rows.push({ operation, ms: Math.round(performance.now() - t0), notes });
};

try {
  await run("create (3-node k3s)", "cold boot + network + bootstrap", async () => {
    await engine.createCluster({ name: "bench-src", nodes: 3, cpus: 2, memoryGiB: 2 });
  });

  await run("save (3 points)", "quiesce + parallel capture", async () => {
    await engine.saveCluster({ cluster: "bench-src", name: "clean", pin: true });
  });

  await run("fork #1 (isolated net)", "clone from clean point", async () => {
    await engine.forkCluster({ source: "bench-src", name: "bench-f1", fromSnapshot: "clean" });
  });

  await run("fork #2 (isolated net)", "second parallel copy", async () => {
    await engine.forkCluster({ source: "bench-src", name: "bench-f2", fromSnapshot: "clean" });
  });

  await run("break + rollback", "inject CoreDNS fault -> recover", async () => {
    await engine.breakCluster("bench-f1");
    await engine.rollbackCluster({ cluster: "bench-f1", toSnapshot: "clean" });
  });

  await run("sleep (3-node cluster)", "hibernate all VMs together", async () => {
    await engine.sleepCluster("bench-f2");
  });

  await run("wake (3-node cluster)", "wake all VMs together", async () => {
    await engine.wakeCluster("bench-f2");
  });

  const state = await engine.getState();

  console.log(`\n### vkube benchmark (${state.endpoint} · RAM source: ${state.ram.source})\n`);
  console.log("| Operation | Latency (ms) | Notes |");
  console.log("|---|---:|---|");
  for (const r of rows) {
    console.log(`| ${r.operation} | ${r.ms} | ${r.notes} |`);
  }
  console.log(
    `\nProvisioned RAM: ${(state.ram.totalProvisionedBytes / 1024 ** 3).toFixed(2)} GiB · ` +
      `Resident: ${(state.ram.totalResidentBytes / 1024 ** 3).toFixed(2)} GiB · ` +
      `Saved: ${(state.ram.savedBytes / 1024 ** 3).toFixed(2)} GiB (${Math.round(state.ram.savingsRatio * 100)}%)`,
  );

  for (const name of ["bench-f1", "bench-f2", "bench-src"]) {
    await engine.destroyCluster(name).catch(() => undefined);
  }
} finally {
  await conn.close();
  await rm(tempDir, { recursive: true, force: true });
}
