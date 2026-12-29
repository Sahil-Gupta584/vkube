# vkube + vxtop

**Snapshot, fork, roll back, and hibernate entire multi-VM `k3s` clusters on [Virtax](https://virtax.dev) — with `vxtop` live shared-RAM visibility.**

Built for the **Virtax Holiday Hackathon** (21 Dec 2026 – 2 Jan 2027).

---

## The Problem

Virtax lets you snapshot and clone **one** VM — but real Kubernetes (`k3s`) apps run across **multiple** VMs, and Kubernetes itself cannot downgrade a broken cluster upgrade or undo a cluster-wide networking outage (e.g. etcd v3.5→v3.6 member bugs or deprecated node labels breaking CoreDNS/CNI) without rebuilding from backups.

## What `vkube` + `vxtop` Does

1. **Coordinated multi-VM snapshots (`vkube save`)** — quiesces worker nodes then the control plane (etcd snapshot + `sync`), captures one Virtax `point` per node in parallel (with conflict retry and optional pinning).
2. **Split-brain-safe cluster forking (`vkube fork`)** — creates a brand-new isolated Virtax private `network`, copies every attached disk from each node's `point`, boots all VMs from memory checkpoints, regenerates `/etc/machine-id` + k3s peer config, and verifies real Kubernetes health (`kubectl get nodes` + CoreDNS replicas).
3. **Fast rollback (`vkube rollback`)** — replaces broken cluster nodes from a saved snapshot, checks k3s health, and cleans up the broken VMs and disk copies.
4. **Whole-cluster sleep & wake (`vkube sleep` / `wake`)** — hibernates and wakes every VM in a cluster as one unit.
5. **`vxtop` live console (`vkube ui`)** — single-process Node server serving the built React dashboard with a live cluster fork tree, action buttons, event/latency log, and strictly real RAM metrics (`proc-smaps` on Linux workers, or `virtax-api` remotely).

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
│   └── k3s-setup.sh      # k3s server/agent bootstrap + sample workload
├── bench/
│   ├── bench.ts          # End-to-end live timing + RAM benchmark script
│   └── break-demo.sh     # Reproduces a CoreDNS nodeSelector outage on a forked cluster
└── test/
    └── vkube.test.ts     # Unit tests (topology, token, smaps parser, atomic store)
```

---

## Verified Live Results (Virtax `0.1.21`, nested 2 vCPU / 8 GiB Ubuntu VM)

| Operation | Latency | Notes |
|---|---:|---|
| `vkube create staging --nodes 2 --cpus 1 --memory 2` | **175.00 s** | Cold boot + apt + `k3s v1.31.4+k3s1` + CoreDNS |
| `vkube save staging pre-upgrade --pin` | **12.07 s** | 2 CoW points (VMM pause was `721 µs` on `cp-1`) |
| `vkube fork staging test-upg --from pre-upgrade` | **38.06 s** | **4.6× faster** than cold create; isolated net + identity rebind |
| `vkube rollback test-upg --to pre-upgrade` | **38.16 s** | Recovered from injected CoreDNS `nodeSelector` outage |
| `vkube sleep test-upg` | **1.22 s** | Hibernated full 2-node cluster |
| `vkube wake test-upg` | **2.38 s** | Woke full 2-node cluster to `running` + healthy |

- **Real kernel RAM (`proc-smaps` `Pss`):** 4 running `k3s` VMs (`8.00 GiB` provisioned across `staging` + `test-upg`) saved **5.24–5.74 GiB (65–72%)** via copy-on-write memory sharing (and **5.83 GiB / 73%** while `test-upg` slept).
- **Isolation verified:** `staging` stayed `10.192.0.2/3` (`coredns 1/1`), `test-upg` got `10.192.0.4/5` on a separate Virtax network with zero stale parent nodes.

### Real Virtax + k3s Issues Solved
1. **No systemd inside OCI microVMs:** downloads `k3s` binary directly and launches via `setsid` with `--snapshotter=native --flannel-backend=host-gw`.
2. **Post-fork `cgroup2` unmount:** `rebindForkedNode` remounts `/sys/fs/cgroup` before restarting `k3s`.
3. **Process rename on `k3s`:** kills `k3s`, `k3s-server`, and `k3s-agent` via `pkill -x` (never `pkill -f`, avoiding self-kill and port `6444` conflicts).
4. **Forked identity & split-brain:** regenerates `/etc/machine-id`, sets `--node-name` + new `--node-ip`/`--tls-san`, prunes stale parent nodes, and places each fork on its own Virtax network.
5. **Real RAM mapping:** parses `/proc/<pid>/smaps_rollup` (`Pss`, `Private_*`, `Shared_*`) for active `virtax-vmm` processes and maps sockets via `/run/virtax/vmm/vmm.<hex>.log`.

*(Note: timings above were captured on a nested 2 vCPU / 8 GiB cloud VM; bare-metal NVMe/TCP hosts will be faster.)*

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
```

## License

MIT
