import { randomBytes } from "node:crypto";
import type { Client, MachineId, OciMachine } from "virtax";
import type { NodeRole } from "./types.js";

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

/**
 * The Kubernetes node name of a node recorded without one (state from vkube 0.1.3 and earlier):
 * clusters created then registered nodes as `<cluster>-<logical>`, their machine's hostname.
 */
export function legacyNodeName(clusterName: string, logicalName: string): string {
  return `${clusterName}-${logicalName}`;
}

/** Single-quotes a value for a POSIX shell. */
function sq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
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

const MOUNT_CGROUP = [
  `mkdir -p /sys/fs/cgroup`,
  `mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null || true`,
].join("\n");

function serverCommand(p: {
  token: string;
  nodeName: string;
  nodeIp: string;
  clusterName: string;
  controlPlaneOnly?: boolean;
}): string {
  // Control plane only (pods-as-VMs mode): no kubelet, no CNI, no in-cluster add-ons; vkubelet
  // is the only node. The egress selector would tunnel to kubelets k3s doesn't run.
  const only = p.controlPlaneOnly
    ? [
        `  --disable-agent \\`,
        `  --disable=traefik,servicelb,metrics-server,coredns,local-storage \\`,
        `  --egress-selector-mode=disabled \\`,
        `  --disable-network-policy \\`,
      ]
    : [
        `  --snapshotter=native \\`,
        `  --disable=traefik,servicelb,metrics-server \\`,
        `  --flannel-backend=host-gw \\`,
        `  --node-name=${sq(p.nodeName)} \\`,
        `  --node-ip=${sq(p.nodeIp)} \\`,
      ];
  return [
    // A login shell sets XDG_RUNTIME_DIR=/run/user/0, which does not exist here; runc then fails every `kubectl exec`.
    `unset XDG_RUNTIME_DIR`,
    `export K3S_TOKEN=${sq(p.token)}`,
    `setsid /usr/local/bin/k3s server \\`,
    ...only,
    `  --advertise-address=${sq(p.nodeIp)} \\`,
    `  --tls-san=${sq(p.nodeIp)} \\`,
    `  --tls-san='127.0.0.1' \\`,
    `  --tls-san=${sq(`${p.clusterName}.vkube.local`)} \\`,
    `  --write-kubeconfig-mode=0644 \\`,
    `  >/var/log/k3s.log 2>&1 </dev/null &`,
  ].join("\n");
}

function agentCommand(p: { token: string; nodeName: string; nodeIp: string; serverIp: string }): string {
  return [
    `unset XDG_RUNTIME_DIR`,
    `export K3S_URL=${sq(`https://${p.serverIp}:6443`)} K3S_TOKEN=${sq(p.token)}`,
    `setsid /usr/local/bin/k3s agent \\`,
    `  --snapshotter=native \\`,
    `  --node-name=${sq(p.nodeName)} \\`,
    `  --node-ip=${sq(p.nodeIp)} \\`,
    `  >/var/log/k3s.log 2>&1 </dev/null &`,
  ].join("\n");
}

/** Waits until the agent's kubelet runs; the server-side health check confirms it joined. */
const WAIT_AGENT = [
  `for i in $(seq 1 45); do`,
  `  if grep -qE 'Running kubelet|Starting node|Successfully registered' /var/log/k3s.log 2>/dev/null; then exit 0; fi`,
  `  sleep 2`,
  `done`,
  `tail -n 30 /var/log/k3s.log >&2 || true`,
  `exit 1`,
].join("\n");

/** Waits until the server's API answers. Node readiness is checked by `waitForClusterHealthy`. */
const WAIT_SERVER_API = [
  `for i in $(seq 1 60); do`,
  `  if kubectl get --raw=/readyz >/dev/null 2>&1; then exit 0; fi`,
  `  sleep 2`,
  `done`,
  `tail -n 30 /var/log/k3s.log >&2 || true`,
  `exit 1`,
].join("\n");

/**
 * Installs and starts k3s server or agent inside a running Virtax OCI machine
 * (no systemd required — runs directly via `setsid` after mounting cgroup2).
 */
export async function bootstrapK3sNode(params: {
  client: Client;
  machine: OciMachine;
  role: NodeRole;
  clusterName: string;
  nodeName: string;
  token: string;
  k3sVersion: string;
  serverIp?: string;
  nodeIp: string;
  /** Start only the control plane (no kubelet), for the pods-as-VMs mode. */
  controlPlaneOnly?: boolean;
}): Promise<void> {
  const { client, machine, role, clusterName, nodeName, token, k3sVersion, serverIp, nodeIp, controlPlaneOnly } = params;
  if (role === "worker" && !serverIp) {
    throw new Error(`Worker ${nodeName} needs the server's IP to join.`);
  }
  const encodedVersion = encodeURIComponent(k3sVersion);
  const install = [
    `set -eu`,
    MOUNT_CGROUP,
    `if [ ! -x /usr/local/bin/k3s ]; then`,
    `  apt-get update -qq`,
    `  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates iptables iproute2 procps >/dev/null`,
    `  curl -sfL -o /usr/local/bin/k3s https://github.com/k3s-io/k3s/releases/download/${encodedVersion}/k3s`,
    `  chmod +x /usr/local/bin/k3s`,
    `  ln -sf /usr/local/bin/k3s /usr/local/bin/kubectl`,
    `fi`,
    `pkill -x k3s 2>/dev/null || true`,
  ].join("\n");

  const script =
    role === "server"
      ? [install, serverCommand({ token, nodeName, nodeIp, clusterName, ...(controlPlaneOnly ? { controlPlaneOnly } : {}) }), WAIT_SERVER_API].join("\n")
      : [install, agentCommand({ token, nodeName, nodeIp, serverIp: serverIp! }), WAIT_AGENT].join("\n");

  const res = await execShell(client, machine.id, script);
  if (res.code !== 0) {
    throw new Error(
      `Failed to bootstrap k3s ${role} on ${machine.name ?? machine.id}: ${res.stderr || res.stdout}`,
    );
  }
}

/**
 * Pre-capture quiesce executed before Virtax captures a node's memory+disk point:
 * flushes the page cache so the captured disk holds what k3s wrote.
 */
export async function quiesceBeforeCapture(
  client: Client,
  node: { machineId: string; logicalName: string },
): Promise<void> {
  const res = await execShell(client, node.machineId as MachineId, `sync`);
  if (res.code !== 0) {
    throw new Error(`Pre-capture quiesce failed on ${node.logicalName}: ${res.stderr || res.stdout}`);
  }
}

/**
 * Post-fork identity refresh:
 * Virtax CoW RAM clones carry the parent's `/etc/machine-id` and old IP.
 * After a fork starts on its isolated network, regenerate the machine id, stop the cloned
 * k3s process bound to the parent IP, and restart k3s on the new IP under the SAME node name,
 * so the pods and local-path volumes bound to that node keep working in the copy.
 */
export async function rebindForkedNode(params: {
  client: Client;
  machineId: MachineId;
  role: NodeRole;
  clusterName: string;
  nodeName: string;
  token: string;
  nodeIp: string;
  serverIp: string;
}): Promise<void> {
  const { client, machineId, role, clusterName, nodeName, token, nodeIp, serverIp } = params;

  const stopOld = [
    MOUNT_CGROUP,
    `for proc in k3s k3s-server k3s-agent; do pkill -TERM -x "$proc" 2>/dev/null || true; done`,
    `for _ in $(seq 1 12); do`,
    `  if ! pgrep -x k3s >/dev/null 2>&1 && ! pgrep -x k3s-server >/dev/null 2>&1 && ! pgrep -x k3s-agent >/dev/null 2>&1; then break; fi`,
    `  sleep 0.5`,
    `done`,
    `for proc in k3s k3s-server k3s-agent; do pkill -KILL -x "$proc" 2>/dev/null || true; done`,
    `sleep 1`,
    `: > /var/log/k3s.log`,
    `if [ -w /etc/machine-id ]; then cat /proc/sys/kernel/random/uuid | tr -d '-' > /etc/machine-id; fi`,
  ].join("\n");

  const script =
    role === "server"
      ? [
          `set -eu`,
          stopOld,
          // The serving certificate names the old IP: let k3s mint one for the new IP.
          `rm -f /var/lib/rancher/k3s/server/tls/dynamic-cert.json /var/lib/rancher/k3s/agent/client-kubelet.crt 2>/dev/null || true`,
          serverCommand({ token, nodeName, nodeIp, clusterName }),
          WAIT_SERVER_API,
        ].join("\n")
      : [
          `set -eu`,
          stopOld,
          `rm -f /var/lib/rancher/k3s/agent/etc/k3s-agent-load-balancer.json /var/lib/rancher/k3s/agent/client-kubelet.crt 2>/dev/null || true`,
          agentCommand({ token, nodeName, nodeIp, serverIp }),
          WAIT_AGENT,
        ].join("\n");

  const res = await execShell(client, machineId, script);
  if (res.code !== 0) {
    throw new Error(`Failed to rebind node ${nodeName} (${machineId}): ${res.stderr || res.stdout}`);
  }
}

export interface ClusterHealth {
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Brings the cluster's Kubernetes state in line with its VMs, then waits until it is healthy:
 * 1. deletes Node objects that are not one of `expected` (copied in from a snapshot
 *    or left by an older vkube),
 * 2. force-deletes pods bound to nodes that no longer exist, so their controllers recreate them,
 * 3. requires every expected node to be Ready with its node lease renewed AFTER the check began
 *    (a Ready status copied from a snapshot alone does not count),
 * 4. requires every node's InternalIP and flannel public-ip to be the node's current VM address
 *    (after a fork they start as the parent's, which would route pods and kubelet calls there),
 * 5. requires a Ready CoreDNS pod on one of the expected nodes.
 */
export async function waitForClusterHealthy(
  client: Client,
  serverMachineId: MachineId,
  expected: readonly { name: string; ip: string }[],
  timeoutSec = 150,
): Promise<ClusterHealth> {
  const names = expected.map((n) => sq(n.name)).join(" ");
  const ips = expected.map((n) => sq(n.ip)).join(" ");
  const script = [
    `EXPECTED=(${names})`,
    `IPS=(${ips})`,
    `in_expected() { for e in "\${EXPECTED[@]}"; do [ "$1" = "$e" ] && return 0; done; return 1; }`,
    `START=$(date -u +%s); DEADLINE=$((START + ${Math.max(10, Math.floor(timeoutSec))}))`,
    `while :; do`,
    `  NOW=$(date -u +%s)`,
    `  for n in $(kubectl get nodes -o jsonpath='{.items[*].metadata.name}' 2>/dev/null); do`,
    `    in_expected "$n" || kubectl delete node "$n" --wait=false >/dev/null 2>&1 || true`,
    `  done`,
    `  kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace} {.metadata.name} {.spec.nodeName}{"\\n"}{end}' 2>/dev/null |`,
    `  while read -r ns pod node; do`,
    `    if [ -n "$node" ] && ! in_expected "$node"; then kubectl -n "$ns" delete pod "$pod" --force --grace-period=0 >/dev/null 2>&1 || true; fi`,
    `  done`,
    `  ok=1; detail=""`,
    `  for i in "\${!EXPECTED[@]}"; do`,
    `    n=\${EXPECTED[$i]}; want=\${IPS[$i]}`,
    `    ready=$(kubectl get node "$n" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)`,
    `    addr=$(kubectl get node "$n" -o jsonpath='{.status.addresses[?(@.type=="InternalIP")].address}' 2>/dev/null || true)`,
    `    flip=$(kubectl get node "$n" -o jsonpath='{.metadata.annotations.flannel\\.alpha\\.coreos\\.com/public-ip}' 2>/dev/null || true)`,
    `    renew=$(kubectl -n kube-node-lease get lease "$n" -o jsonpath='{.spec.renewTime}' 2>/dev/null || true)`,
    `    renewed=0; [ -n "$renew" ] && renewed=$(date -u -d "$renew" +%s 2>/dev/null || echo 0)`,
    `    if [ "$ready" != "True" ] || [ "$renewed" -lt "$START" ] || [ "$addr" != "$want" ] || [ "$flip" != "$want" ]; then`,
    `      ok=0; detail="$detail node $n ready=\${ready:-none} lease=\${renew:-none} ip=\${addr:-none} flannel=\${flip:-none} want=$want;"`,
    `    fi`,
    `  done`,
    `  dns=$(kubectl -n kube-system get pods -l k8s-app=kube-dns -o jsonpath='{range .items[*]}{.spec.nodeName} {.status.conditions[?(@.type=="Ready")].status}{"\\n"}{end}' 2>/dev/null |`,
    `    while read -r node r; do if in_expected "$node" && [ "$r" = "True" ]; then echo yes; fi; done | head -n 1)`,
    `  [ "$dns" = "yes" ] || { ok=0; detail="$detail coredns not ready;"; }`,
    `  if [ "$ok" = 1 ]; then echo "healthy after $((NOW - START))s"; exit 0; fi`,
    `  if [ "$NOW" -ge "$DEADLINE" ]; then echo "unhealthy:$detail"; exit 1; fi`,
    `  sleep 3`,
    `done`,
  ].join("\n");
  const res = await execShell(client, serverMachineId, script);
  return { ok: res.code === 0, detail: (res.stdout || res.stderr).trim() };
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
