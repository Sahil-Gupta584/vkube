import { randomBytes } from "node:crypto";
import type { Client, MachineId, OciMachine } from "virtax";

const decoder = new TextDecoder();

export const DEFAULT_K3S_VERSION = "v1.31.4+k3s1";
export const DEFAULT_BASE_IMAGE = "docker.io/library/debian:bookworm-slim";

export function generateK3sToken(): string {
  return `vk_${randomBytes(16).toString("hex")}`;
}

/** Single-quotes a value for a POSIX shell. */
export function sq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function execShell(
  client: Client,
  machine: MachineId | OciMachine,
  script: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const res = await client.machine.exec(machine, ["bash", "-lc", script]);
  return {
    code: res.code,
    stdout: decoder.decode(res.output),
    stderr: decoder.decode(res.errors),
  };
}

const MOUNT_CGROUP = [
  `mkdir -p /sys/fs/cgroup`,
  `mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null || true`,
].join("\n");

/**
 * The k3s control plane alone: API server, scheduler, controller manager and SQLite, with no
 * kubelet, no CNI and no in-cluster add-ons. vkubelet is the cluster's only node. The egress
 * selector would tunnel to kubelets k3s doesn't run, so it is off.
 */
function serverCommand(p: { token: string; ip: string; clusterName: string }): string {
  return [
    // A login shell sets XDG_RUNTIME_DIR=/run/user/0, which does not exist here.
    `unset XDG_RUNTIME_DIR`,
    `export K3S_TOKEN=${sq(p.token)}`,
    `setsid /usr/local/bin/k3s server \\`,
    `  --disable-agent \\`,
    `  --disable=traefik,servicelb,metrics-server,coredns,local-storage \\`,
    `  --egress-selector-mode=disabled \\`,
    `  --disable-network-policy \\`,
    `  --advertise-address=${sq(p.ip)} \\`,
    `  --tls-san=${sq(p.ip)} \\`,
    `  --tls-san='127.0.0.1' \\`,
    `  --tls-san=${sq(`${p.clusterName}.vkube.local`)} \\`,
    `  --write-kubeconfig-mode=0644 \\`,
    `  >>/var/log/k3s.log 2>&1 </dev/null &`,
  ].join("\n");
}

/** Waits until the API server answers `/readyz`. */
const WAIT_API = [
  `for i in $(seq 1 60); do`,
  `  if kubectl get --raw=/readyz >/dev/null 2>&1; then exit 0; fi`,
  `  sleep 2`,
  `done`,
  `tail -n 30 /var/log/k3s.log >&2 || true`,
  `exit 1`,
].join("\n");

/**
 * Installs k3s in a running Virtax OCI machine and starts its control plane
 * (no systemd in the VM: it runs directly via `setsid` after mounting cgroup2).
 */
export async function startControlPlane(params: {
  client: Client;
  machine: OciMachine;
  clusterName: string;
  token: string;
  k3sVersion: string;
  ip: string;
}): Promise<void> {
  const { client, machine, clusterName, token, k3sVersion, ip } = params;
  const script = [
    `set -eu`,
    MOUNT_CGROUP,
    `if [ ! -x /usr/local/bin/k3s ]; then`,
    `  apt-get update -qq`,
    `  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates iproute2 procps python3-minimal >/dev/null`,
    `  curl -sfL -o /usr/local/bin/k3s https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(k3sVersion)}/k3s`,
    `  chmod +x /usr/local/bin/k3s`,
    `  ln -sf /usr/local/bin/k3s /usr/local/bin/kubectl`,
    `fi`,
    `pkill -x k3s 2>/dev/null || true`,
    serverCommand({ token, ip, clusterName }),
    WAIT_API,
  ].join("\n");
  const res = await execShell(client, machine.id, script);
  if (res.code !== 0) {
    throw new Error(`Failed to start k3s on ${machine.name ?? machine.id}: ${res.stderr || res.stdout}`);
  }
}

/**
 * After a fork: the copied k3s still advertises the parent's address and its serving
 * certificate names it. Stop it, let it mint a certificate for the new address, start it again.
 */
export async function restartControlPlane(params: {
  client: Client;
  machineId: MachineId;
  clusterName: string;
  token: string;
  ip: string;
}): Promise<void> {
  const { client, machineId, clusterName, token, ip } = params;
  const script = [
    `set -eu`,
    MOUNT_CGROUP,
    `for proc in k3s k3s-server; do pkill -TERM -x "$proc" 2>/dev/null || true; done`,
    `for _ in $(seq 1 20); do pgrep -x k3s >/dev/null 2>&1 || pgrep -x k3s-server >/dev/null 2>&1 || break; sleep 0.5; done`,
    `for proc in k3s k3s-server; do pkill -KILL -x "$proc" 2>/dev/null || true; done`,
    `sleep 1`,
    `if [ -w /etc/machine-id ]; then cat /proc/sys/kernel/random/uuid | tr -d '-' > /etc/machine-id; fi`,
    `rm -f /var/lib/rancher/k3s/server/tls/dynamic-cert.json`,
    serverCommand({ token, ip, clusterName }),
    WAIT_API,
  ].join("\n");
  const res = await execShell(client, machineId, script);
  if (res.code !== 0) {
    throw new Error(`Failed to restart k3s on ${machineId}: ${res.stderr || res.stdout}`);
  }
}

export async function fetchKubeconfig(
  client: Client,
  serverMachineId: MachineId,
  serverIp: string,
): Promise<string> {
  const res = await execShell(client, serverMachineId, `cat /etc/rancher/k3s/k3s.yaml`);
  if (res.code !== 0 || !res.stdout.includes("apiVersion:")) {
    throw new Error(`Could not read k3s.yaml: ${res.stderr || res.stdout}`);
  }
  return res.stdout.replaceAll("https://127.0.0.1:6443", `https://${serverIp}:6443`);
}
