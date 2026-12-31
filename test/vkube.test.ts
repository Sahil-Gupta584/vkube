import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildLogicalNodes, generateK3sToken, legacyNodeName } from "../src/k3s.js";
import { deriveStatus } from "../src/cluster.js";
import { parseSmapsRollup } from "../src/metrics.js";
import { StateStore } from "../src/store.js";

describe("vkube core logic", () => {
  it("builds control-plane + worker node topology", () => {
    const nodes = buildLogicalNodes(3);
    assert.deepEqual(nodes, [
      { logicalName: "cp-1", role: "server" },
      { logicalName: "w-1", role: "worker" },
      { logicalName: "w-2", role: "worker" },
    ]);
    assert.equal(buildLogicalNodes(0).length, 1);
    assert.equal(buildLogicalNodes(20).length, 9);
  });

  it("generates unique k3s tokens", () => {
    const a = generateK3sToken();
    const b = generateK3sToken();
    assert.match(a, /^vk_[0-9a-f]{32}$/);
    assert.notEqual(a, b);
  });

  it("names legacy nodes the way vkube 0.1.3 registered them", () => {
    assert.equal(legacyNodeName("staging", "cp-1"), "staging-cp-1");
  });

  it("derives cluster status from the real machine phases", () => {
    assert.equal(deriveStatus("running", ["running", "running"]), "running");
    assert.equal(deriveStatus("running", ["running", "missing"]), "degraded");
    assert.equal(deriveStatus("running", ["running", "stopped"]), "degraded");
    assert.equal(deriveStatus("running", ["hibernated", "hibernated"]), "sleeping");
    assert.equal(deriveStatus("sleeping", ["hibernated", "running"]), "degraded");
    assert.equal(deriveStatus("sleeping", ["running", "running"]), "running");
    assert.equal(deriveStatus("degraded", ["running", "running"]), "degraded");
  });

  it("parses Linux /proc/<pid>/smaps_rollup private vs shared bytes", () => {
    const sample = [
      "55f0-7ffd ---p 00000000 00:00 0 [rollup]",
      "Rss:              102400 kB",
      "Shared_Clean:      65536 kB",
      "Shared_Dirty:       4096 kB",
      "Private_Clean:      8192 kB",
      "Private_Dirty:     24576 kB",
    ].join("\n");
    const parsed = parseSmapsRollup(sample);
    assert.equal(parsed.sharedBytes, (65536 + 4096) * 1024);
    assert.equal(parsed.privateBytes, (8192 + 24576) * 1024);
  });

  it("persists and reloads clusters, snapshots, and events atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vkube-store-"));
    try {
      const file = join(dir, "state.json");
      const store = new StateStore(file);
      await store.load();
      await store.upsertCluster({
        name: "staging",
        networkId: "net_123",
        networkName: "vk-staging",
        image: "docker.io/library/debian:bookworm-slim",
        status: "running",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        k3sVersion: "v1.31.4+k3s1",
        k3sToken: generateK3sToken(),
        nodes: [],
      });
      await store.recordEvent({
        kind: "create",
        clusterName: "staging",
        message: "created",
        ok: true,
      });

      const reloaded = new StateStore(file);
      await reloaded.load();
      assert.equal(reloaded.getCluster("staging")?.networkId, "net_123");
      assert.equal(reloaded.getEvents().length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
