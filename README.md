# vkube + vxtop

**Snapshot, fork, roll back, and hibernate entire multi-VM `k3s` clusters on [Virtax](https://virtax.dev) — with `vxtop` live shared-RAM visibility.**

Built for the **Virtax Holiday Hackathon** (21 Dec 2026 – 2 Jan 2027).

---

## The Problem

Virtax lets you snapshot and clone **one** VM — but real Kubernetes (`k3s`) apps run across **multiple** VMs, and Kubernetes itself cannot downgrade a broken cluster upgrade or undo a cluster-wide networking outage (e.g. etcd v3.5→v3.6 member bugs or deprecated node labels breaking CoreDNS/CNI) without rebuilding from backups.

## What `vkube` + `vxtop` Does

1. **Coordinated multi-VM snapshots (`vkube save`)** — quiesces worker nodes then the control plane (etcd snapshot + `sync`), captures one Virtax `point` per node in parallel (with conflict retry and optional pinning).
2. **Split-brain-safe cluster forking (`vkube fork`)** — creates a brand-new isolated Virtax private `network`, copies every attached disk from each node's `point`, boots all VMs from memory checkpoints, regenerates `/etc/machine-id`, restarts k3s on each VM's new address under the same node names, and waits until every node is Ready on its own IP with CoreDNS running.
3. **Fast rollback (`vkube rollback`)** — replaces broken cluster nodes from a saved snapshot, and removes the broken VMs and disk copies only once the replacements are healthy.
4. **Whole-cluster sleep & wake (`vkube sleep` / `wake`)** — hibernates and wakes every VM in a cluster as one unit.
5. **`vxtop` live console (`vkube ui`)** — single-process Node server serving the built React dashboard with a live cluster fork tree, action buttons, event/latency log, and strictly real RAM metrics (`proc-smaps` on Linux workers, or `virtax-api` remotely).

---

## Pods as VMs (`vkube up`)

`vkube up <name>` makes one Virtax VM that runs only the Kubernetes control plane (k3s without a kubelet), and starts **vkubelet**, a virtual kubelet that registers the node `virtax`. Every pod the scheduler puts on that node runs as **its own Virtax VM**, booted from the pod's image. After `up`, you use plain `kubectl`:

```bash
node dist/src/cli.js up demo                       # control plane + vkubelet, ~26 s
export KUBECONFIG=~/.vkube/kubeconfigs/demo.yaml
kubectl create deployment web --image=nginx:alpine --replicas=2   # 2 VMs, Running in ~15 s
kubectl expose deployment web --port=80            # pods reach it as http://web (Virtax DNS names)
kubectl scale deployment web --replicas=3          # a 3rd VM
kubectl delete pod <one>                           # its VM goes, the Deployment makes a new one
node dist/src/cli.js down demo                     # removes every VM of the cluster
```

| Kubernetes | Virtax |
|---|---|
| Pod (one container) | A machine from the container's image |
| `command`, `args`, `env` | The machine's command, args and environment |
| CPU / memory limits (or requests) | Processors (rounded up) and memory (128 MiB steps, at least 512 MiB) |
| `restartPolicy` | `whenItEnds`: `restart`, `restart-on-failure` or `stop` |
| Pod IP | The machine's address on the cluster's Virtax network |
| Pod phase | The machine's phase; a stopped machine's exit code gives `Succeeded` or `Failed` |
| Service | Virtax DNS names on every pod VM it selects (`web`, `web.default.svc.cluster.local`) |

Checked live with `test/e2e-pods.sh` (11 of 11): node Ready, pods Running as VMs, nginx answering on its pod IP, a second pod VM reaching the Service by name, scaling, deleting a pod (no stuck `Terminating`, VM removed, pod replaced), deleting the Deployment removing every VM, and `down` leaving nothing.

Not supported yet: pods with more than one container or init containers, env from Secrets/ConfigMaps, volumes, `kubectl logs`/`exec` for pod VMs, Service port remapping (a Service's port must be the container's port), and running vkubelet anywhere but the computer that ran `vkube up`.

---

## Project Layout

```text
vkube/
├── src/
│   ├── cli.ts         # CLI commands: create/save/fork/rollback/sleep/wake/break/destroy/ls/ui
│   ├── cluster.ts     # VKubeEngine (multi-VM orchestration on Virtax SDK)
│   ├── k3s.ts         # k3s bootstrap, pre-capture quiesce, post-fork identity rebind, fault injection
│   ├── metrics.ts     # Linux /proc/<pid>/smaps_rollup + Virtax disk own/size collector
│   ├── server.ts      # Node HTTP + SSE API + static serving of dist/web
│   ├── store.ts       # Atomic JSON state + kubeconfig storage
│   ├── types.ts       # Shared domain types (imported by both Node and React UI)
│   └── virtax.ts      # Live Virtax SDK connector
├── web/               # vxtop React + Vite + Tailwind dashboard
├── guest/
│   ├── guest-service.ts  # Native Virtax serveGuestService lifecycle hooks
│   ├── host-service.ts   # Native Virtax hostServiceRuntime /whois service
│   ├── k3s-setup.sh      # k3s server/agent bootstrap + sample workload
│   └── stateful-counter.yaml  # Demo app: counter on a PVC behind NodePort 30080 (used by the e2e check)
├── bench/
│   ├── bench.ts          # End-to-end live timing + RAM benchmark script
│   └── break-demo.sh     # Reproduces a CoreDNS nodeSelector outage on a forked cluster
└── test/
    ├── vkube.test.ts     # Unit tests (topology, token, status, smaps parser, atomic store)
    └── e2e-live.sh       # End-to-end check against a live Virtax cluster (22 checks)
```

---

## Verified Live Results (Virtax `0.1.28`, single-node install on a 4 vCPU / 16 GiB VM)

Measured on 31 Dec 2026 with `test/e2e-live.sh` (22 of 22 checks pass), 2-node clusters of 1 vCPU / 2 GiB VMs:

| Operation | Latency | What the test checks afterwards |
|---|---:|---|
| `vkube create vt --nodes 2 --cpus 1 --memory 2` | **60 s** | Nodes are exactly `cp-1`, `w-1`, both Ready; CoreDNS Ready |
| `vkube save vt snap1` | **2 s** | 2 CoW memory+disk points |
| `vkube fork vt vtf --from snap1` | **85 s** | Same node names, own IPs (Node objects match the VMs), CoreDNS Ready, `kubectl exec` works, the stateful app's data (count=42) came along, and a write in the fork doesn't reach the parent |
| `vkube break vtf` | **1 s** | Fork's CoreDNS down, parent's still Ready |
| `vkube rollback vtf --to snap1` | **84 s** | Nodes Ready, CoreDNS Ready again, app data back to the snapshot's 42 |
| `vkube sleep vtf` / `wake vtf` | **1 s / 12 s** | After wake: nodes Ready, app data intact (wake includes the health check) |
| `vkube create` that can't fit | fails | Leaves no machine, disk or network behind |
| `vkube destroy` | **1 s** | Nothing left on Virtax |

Fork and rollback spend about half their time waiting until Virtax and each new VM agree on its new address: a machine started from a point can briefly still hold its parent's address, and starting k3s then would register the fork's nodes under the parent's IPs.

### Real Virtax + k3s Issues Solved
1. **No systemd inside OCI microVMs:** downloads `k3s` binary directly and launches via `setsid` with `--snapshotter=native --flannel-backend=host-gw`.
2. **Post-fork `cgroup2` unmount:** `rebindForkedNode` remounts `/sys/fs/cgroup` before restarting `k3s`.
3. **Process rename on `k3s`:** kills `k3s`, `k3s-server`, and `k3s-agent` via `pkill -x` (never `pkill -f`, avoiding self-kill and port `6444` conflicts).
4. **Forked identity & split-brain:** regenerates `/etc/machine-id`, restarts k3s on the new `--node-ip`/`--tls-san` and places each fork on its own Virtax network.
5. **Stable node names:** nodes register as `cp-1`, `w-1`, … and keep those names in every fork and rollback, so pods and `local-path` volumes stay bound to their nodes.
6. **Stale state copied from a snapshot:** the health check prunes stray Node objects and pods on deleted nodes, and only counts a node as healthy once its lease was renewed after the check began and its InternalIP and flannel public-ip are its current VM address.
7. **The parent's address in a fresh fork:** waits until Virtax and the guest agree on the new address before restarting k3s.
8. **`kubectl exec` broken by `XDG_RUNTIME_DIR`:** the login shell vkube runs k3s from sets `/run/user/0`, which doesn't exist; runc then fails every exec. It is unset before k3s starts.
9. **Failures part-way:** `create`, `fork` and `rollback` remove the VMs, disks and network they made when they fail; `rollback` only removes the old VMs once the replacements are healthy; `wake` reports a VM that doesn't wake instead of waiting forever.
10. **Real RAM mapping:** parses `/proc/<pid>/smaps_rollup` (`Pss`, `Private_*`, `Shared_*`) for active `virtax-vmm` processes and maps sockets via `/run/virtax/vmm/vmm.<hex>.log` (shown by `ls` only when those kernel counters are readable).

### Known limitations
- **kubeconfigs point at the clusters' private addresses** (`10.192.x.x`), so `kubectl` works from the Virtax server, not from another computer.
- **Waking a VM with a long history can fail on Virtax:** after many saves, forks and hibernations, one control-plane VM failed to resume with `Invalid argument (os error 22)` from the worker. Fresh clusters sleep and wake reliably; a cluster that can't wake is rebuilt with `vkube rollback`.
- **Memory:** a fork can use up to twice its memory on the worker while its pages are copied, so leave room.
- **State lives in `~/.vkube/state.json`** on the machine that runs vkube; `vkube ls` compares it with Virtax and marks VMs that are gone or stopped.

### Built during the hackathon
The git history starts on 29 Dec 2026, inside the hackathon (21 Dec 2026 – 2 Jan 2027), and every line of this repository is in it.

---

## Setup & Usage

Requires a **live Virtax cluster** running on Linux (`x86-64` or `arm64`) with KVM and kernel 6.17+ (Virtax `0.1.20+` recommended to avoid the 64-layer capture cap bug in `<=0.1.19`).

```bash
npm install
npm run typecheck
npm run build
npm test

export VIRTAX_API="https://api.your-virtax-cluster"
export VIRTAX_API_KEY="your-api-key"

# Create, snapshot, and fork a 3-node k3s cluster
node dist/src/cli.js create staging --nodes 3 --cpus 2 --memory 2
node dist/src/cli.js save staging pre-upgrade --pin
node dist/src/cli.js fork staging test-v132 --from pre-upgrade

# Break the fork while staging stays healthy
./bench/break-demo.sh ~/.vkube/kubeconfigs/test-v132.yaml

# Recover in seconds
node dist/src/cli.js rollback test-v132 --to pre-upgrade

# Sleep / wake an idle cluster
node dist/src/cli.js sleep test-v132
node dist/src/cli.js wake test-v132

# Open vxtop live console at http://127.0.0.1:3847
npm start

# Run live benchmarks
npm run bench

# Run the end-to-end check (on the Virtax server; needs vx and ~8 GiB free)
bash test/e2e-live.sh
```

## License

MIT
