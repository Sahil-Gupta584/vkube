/**
 * Native Virtax guest service for k3s nodes.
 * Register in `cluster.toml`:
 *
 *   [[cluster.guest_services]]
 *   name = "vkube-guest"
 *   image = "ghcr.io/<you>/vkube-guest:latest"
 *   hooks = ["before-capture", "after-start-from-point", "after-wake"]
 *
 * Responsibilities:
 * - `before-capture`: flushes k3s etcd snapshot (on server nodes) and syncs dirty page cache.
 * - `after-start-from-point`: CoW RAM clones carry the parent's `mch_...` ID and `/etc/machine-id`
 *   in memory — calls `vkube-host` (`WhoIs` at 169.254.169.254) to learn its real new identity,
 *   regenerates `/etc/machine-id`, and logs the fork event cleanly.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { serveGuestService, type Hook, type Json, type MachineId } from "virtax";

const run = promisify(execFile);
const HOST_WHOIS_URL = process.env["VKUBE_HOST_URL"] ?? "http://169.254.169.254/whois";

let currentMachine: MachineId | undefined;
let role: "server" | "worker" = "worker";
const hooksSeen: Hook[] = [];

async function refreshIdentity(): Promise<void> {
  try {
    const res = await fetch(HOST_WHOIS_URL, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const info = (await res.json()) as { id?: MachineId; name?: string };
      if (info.id) currentMachine = info.id;
    }
  } catch {
    // Host service is optional; continue gracefully.
  }

  try {
    const newId = randomUUID().replaceAll("-", "") + "\n";
    await writeFile("/etc/machine-id", newId, "utf8");
  } catch {
    // Non-fatal in read-only test roots.
  }
}

async function flushBeforeCapture(): Promise<void> {
  if (role === "server") {
    try {
      await run("k3s", ["etcd-snapshot", "save", "--name", "vkube-pre-capture"], {
        timeout: 4000,
      });
    } catch {
      // Fallback cleanly if k3s is not initialized yet.
    }
  }
  await run("sync", [], { timeout: 2000 }).catch(() => undefined);
}

const served = await serveGuestService({
  init: async (given) => {
    currentMachine = given.machine;
    const cfg = given.config as Record<string, Json> | null;
    if (cfg && cfg["role"] === "server") role = "server";
    console.log(`[vkube-guest] init machine=${currentMachine} role=${role} why=${given.why}`);
  },
  hook: async ({ moment }) => {
    hooksSeen.push(moment);
    if (moment === "before-capture") {
      await flushBeforeCapture();
    } else if (moment === "after-start-from-point") {
      await refreshIdentity();
    } else if (moment === "after-wake") {
      await refreshIdentity();
    }
    console.log(`[vkube-guest] handled hook=${moment} machine=${currentMachine} total=${hooksSeen.length}`);
  },
});

console.log(`[vkube-guest] listening on ${served.socket}`);
