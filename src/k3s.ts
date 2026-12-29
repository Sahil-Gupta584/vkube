import { randomBytes } from "node:crypto";
import type { Client, MachineId, OciMachine } from "virtax";
import type { ClusterNode, NodeRole } from "./types.js";

const decoder = new TextDecoder();

export const DEFAULT_K3S_VERSION = "v1.31.4+k3s1";
export const DEFAULT_BASE_IMAGE = "docker.io/library/debian:bookworm-slim";

export function generateK3sToken(): string {
  return `vk_${randomBytes(16).toString("hex")}`;
}

export function buildLogicalNodes(count: number): { logicalName: string; role: NodeRole }[] {
  const safeCount = Math.max(1, Math.min(9, Math.floor(count)));
  const out: { logicalName: string; role: NodeRole }[] = [
    { logicalName: "cp-1", role: "server" },
  ];
  for (let i = 1; i < safeCount; i++) {
    out.push({ logicalName: `w-${i}`, role: "worker" });
  }
  return out;
}

async function execShell(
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

/**
 * Installs and starts k3s server or worker inside a running Virtax OCI machine
 * (no systemd required — runs directly via `setsid` after mounting cgroup2).
 */
export async function bootstrapK3sNode(params: {
  client: Client;
  machine: OciMachine;
  role: NodeRole;
  clusterName: string;
  token: string;
  k3sVersion: string;
  serverIp?: string;
  nodeIp: string;
}): Promise<void> {
  const { client, machine, role, clusterName, token, k3sVersion, serverIp, nodeIp } = params;
  const encodedVersion = encodeURIComponent(k3sVersion);
  const commonSetup = [
    `set -eu`,
    `mkdir -p /sys/fs/cgroup`,
    `mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null || true`,
    `if [ ! -x /usr/local/bin/k3s ]; then`,
    `  apt-get update -qq`,
    `  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates iptables iproute2 procps >/dev/null`,
    `  curl -sfL -o /usr/local/bin/k3s https://github.com/k3s-io/k3s/releases/download/${encodedVersion}/k3s`,
    `  chmod +x /usr/local/bin/k3s`,
    `  ln -sf /usr/local/bin/k3s /usr/local/bin/kubectl`,
    `fi`,
  ].join("\n");

  const startCmd =
    role === "server"
      ? [
          commonSetup,
          `pkill -x k3s 2>/dev/null || true`,
          `export K3S_TOKEN='${token}'`,
          `setsid /usr/local/bin/k3s server \\`,
          `  --snapshotter=native \\`,
          `  --disable=traefik,servicelb,metrics-server \\`,
          `  --flannel-backend=host-gw \\`,
          `  --node-ip='${nodeIp}' \\`,
          `  --advertise-address='${nodeIp}' \\`,
          `  --tls-san='${nodeIp}' \\`,
          `  --tls-san='127.0.0.1' \\`,
          `  --tls-san='${clusterName}.vkube.local' \\`,
          `  --write-kubeconfig-mode=0644 \\`,
          `  >/var/log/k3s.log 2>&1 </dev/null &`,
          `for i in $(seq 1 60); do`,
          `  if kubectl get nodes --no-headers 2>/dev/null | grep -q ' Ready '; then exit 0; fi`,
          `  sleep 2`,
          `done`,
          `tail -n 30 /var/log/k3s.log >&2 || true`,
          `exit 1`,
        ].join("\n")
      : [
          commonSetup,
          `pkill -x k3s 2>/dev/null || true`,
          `export K3S_URL='https://${serverIp}:6443' K3S_TOKEN='${token}'`,
          `setsid /usr/local/bin/k3s agent \\`,
          `  --snapshotter=native \\`,
          `  --node-ip='${nodeIp}' \\`,
          `  >/var/log/k3s.log 2>&1 </dev/null &`,
          `for i in $(seq 1 45); do`,
          `  if grep -q 'Successfully registered' /var/log/k3s.log 2>/dev/null || grep -q 'Running kubelet' /var/log/k3s.log 2>/dev/null; then exit 0; fi`,
          `  sleep 2`,
          `done`,
          `tail -n 30 /var/log/k3s.log >&2 || true`,
          `exit 1`,
        ].join("\n");

  const res = await execShell(client, machine.id, startCmd);
  if (res.code !== 0) {
    throw new Error(
      `Failed to bootstrap k3s ${role} on ${machine.name ?? machine.id}: ${res.stderr || res.stdout}`,
    );
  }
}

/**
 * Pre-capture quiesce executed before Virtax captures a node's memory+disk point.
 * On clusters with `vkube-guest` configured in `cluster.toml`, Virtax ALSO invokes
 * `before-capture` natively inside init; this explicit call guarantees clean etcd/sqlite
 * and page-cache state even without the custom guest service image installed.
 */
export async function quiesceBeforeCapture(
  client: Client,
  node: ClusterNode,
): Promise<void> {
  const cmd =
    node.role === "server"
      ? `command -v k3s >/dev/null 2>&1 && (k3s etcd-snapshot save --name vkube-pre-save 2>/dev/null || true); sync`
      : `sync`;
  const res = await execShell(client, node.machineId as MachineId, cmd);
  if (res.code !== 0) {
    throw new Error(`Pre-capture quiesce failed on ${node.logicalName}: ${res.stderr || res.stdout}`);
  }
}

/**
 * Post-fork identity refresh:
 * Virtax CoW RAM clones carry the parent's in-memory `/etc/machine-id` and old IP.
 * After a fork starts on its isolated network, regenerate identity, stop the cloned
 * k3s process bound to the parent IP, and restart k3s bound to the new node/server IP.
 */
export async function rebindForkedNode(params: {
  client: Client;
  machineId: MachineId;
  role: NodeRole;
  logicalName: string;
  clusterName: string;
  token: string;
  nodeIp: string;
  serverIp: string;
  /** Old logical hostname/node names to prune from the forked server after rebinding. */
  pruneOldNodes?: readonly string[];
}): Promise<void> {
  const { client, machineId, role, logicalName, clusterName, token, nodeIp, serverIp } = params;
  const newNodeName = `${clusterName}-${logicalName}`;
  const pruneCmd = (params.pruneOldNodes ?? [])
    .filter((old) => old !== newNodeName)
    .map((old) => `kubectl delete node '${old}' --ignore-not-found=true >/dev/null 2>&1 || true`)
    .join("\n");

  const stopOld = [
    `mkdir -p /sys/fs/cgroup`,
    `mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null || true`,
    `for proc in k3s k3s-server k3s-agent; do pkill -TERM -x "$proc" 2>/dev/null || true; done`,
    `for _ in $(seq 1 12); do`,
    `  if ! pgrep -x k3s >/dev/null 2>&1 && ! pgrep -x k3s-server >/dev/null 2>&1 && ! pgrep -x k3s-agent >/dev/null 2>&1; then break; fi`,
    `  sleep 0.5`,
    `done`,
    `for proc in k3s k3s-server k3s-agent; do pkill -KILL -x "$proc" 2>/dev/null || true; done`,
    `sleep 1`,
    `rm -f /var/log/k3s.log`,
    `: > /var/log/k3s.log`,
  ].join("\n");

  const script =
    role === "server"
      ? [
          `set -eu`,
          stopOld,
          `if [ -w /etc/machine-id ]; then cat /proc/sys/kernel/random/uuid | tr -d '-' > /etc/machine-id; fi`,
          `echo '${newNodeName}' > /etc/hostname 2>/dev/null || true`,
          `export K3S_TOKEN='${token}'`,
          `rm -f /var/lib/rancher/k3s/server/tls/dynamic-cert.json /var/lib/rancher/k3s/agent/client-kubelet.crt 2>/dev/null || true`,
          `setsid /usr/local/bin/k3s server \\`,
          `  --snapshotter=native \\`,
          `  --disable=traefik,servicelb,metrics-server \\`,
          `  --flannel-backend=host-gw \\`,
          `  --node-name='${newNodeName}' \\`,
          `  --node-ip='${nodeIp}' \\`,
          `  --advertise-address='${nodeIp}' \\`,
          `  --tls-san='${nodeIp}' \\`,
          `  --tls-san='127.0.0.1' \\`,
          `  --tls-san='${clusterName}.vkube.local' \\`,
          `  --write-kubeconfig-mode=0644 \\`,
          `  >/var/log/k3s.log 2>&1 </dev/null &`,
          `for i in $(seq 1 45); do`,
          `  if kubectl get node '${newNodeName}' --no-headers 2>/dev/null | grep -q ' Ready '; then`,
          pruneCmd || `true`,
          `    exit 0`,
          `  fi`,
          `  sleep 2`,
          `done`,
          `tail -n 30 /var/log/k3s.log >&2 || true`,
          `exit 1`,
        ].join("\n")
      : [
          `set -eu`,
          stopOld,
          `if [ -w /etc/machine-id ]; then cat /proc/sys/kernel/random/uuid | tr -d '-' > /etc/machine-id; fi`,
          `echo '${newNodeName}' > /etc/hostname 2>/dev/null || true`,
          `rm -f /var/lib/rancher/k3s/agent/etc/k3s-agent-load-balancer.json /var/lib/rancher/k3s/agent/client-kubelet.crt 2>/dev/null || true`,
          `export K3S_URL='https://${serverIp}:6443' K3S_TOKEN='${token}'`,
          `setsid /usr/local/bin/k3s agent \\`,
          `  --snapshotter=native \\`,
          `  --node-name='${newNodeName}' \\`,
          `  --node-ip='${nodeIp}' \\`,
          `  >/var/log/k3s.log 2>&1 </dev/null &`,
          `for i in $(seq 1 40); do`,
          `  if grep -q 'Running kubelet' /var/log/k3s.log 2>/dev/null || grep -q 'Starting node' /var/log/k3s.log 2>/dev/null; then exit 0; fi`,
          `  if grep -q 'node.*registered' /var/log/k3s.log 2>/dev/null; then exit 0; fi`,
          `  sleep 2`,
          `done`,
          `tail -n 30 /var/log/k3s.log >&2 || true`,
          `exit 1`,
        ].join("\n");

  const res = await execShell(client, machineId, script);
  if (res.code !== 0) {
    throw new Error(`Failed to rebind node ${machineId}: ${res.stderr || res.stdout}`);
  }
}

export async function fetchKubeconfig(
  client: Client,
  serverMachineId: MachineId,
  serverIp: string,
): Promise<string> {
  const res = await execShell(
    client,
    serverMachineId,
    `cat /etc/rancher/k3s/k3s.yaml`,
  );
  if (res.code !== 0 || !res.stdout.includes("apiVersion:")) {
    throw new Error(`Could not read k3s.yaml: ${res.stderr || res.stdout}`);
  }
  return res.stdout.replaceAll("https://127.0.0.1:6443", `https://${serverIp}:6443`);
}

export async function checkK3sHealth(
  client: Client,
  serverMachineId: MachineId,
): Promise<boolean> {
  const res = await execShell(
    client,
    serverMachineId,
    `kubectl get nodes --no-headers && kubectl -n kube-system get deploy coredns -o jsonpath='{.status.availableReplicas}' | grep -Eq '^[1-9]'`,
  );
  return res.code === 0;
}

/**
 * Injects a real cluster-wide CoreDNS nodeSelector outage on a forked cluster
 * (mirroring Reddit's 1.23 -> 1.24 deprecated node-label Calico outage) so you can
 * verify the parent cluster stays healthy while the fork breaks and rolls back cleanly.
 */
export async function injectBreakFault(
  client: Client,
  serverMachineId: MachineId,
): Promise<void> {
  const res = await execShell(
    client,
    serverMachineId,
    `kubectl -n kube-system patch deployment coredns --type=json -p='[{"op":"add","path":"/spec/template/spec/nodeSelector","value":{"node-role.kubernetes.io/removed-legacy-label":"true"}}]'`,
  );
  if (res.code !== 0) {
    throw new Error(`Failed to inject CoreDNS fault: ${res.stderr || res.stdout}`);
  }
}
