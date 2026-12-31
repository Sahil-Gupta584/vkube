# vkube

**Kubernetes on [Virtax](https://virtax.dev) where every pod is its own Virtax VM.**

`vkube` makes and manages clusters, the way `kind` does. You run workloads with plain `kubectl`.
Each pod boots as a Virtax microVM from the pod's image, with its own kernel, so pods are
isolated from each other the way VMs are. And because a cluster is just Virtax VMs, vkube can
snapshot, fork and hibernate a whole running cluster, memory included.

Built for the **Virtax Holiday Hackathon** (21 Dec 2026 – 2 Jan 2027).

```bash
vkube create demo                                   # control plane + vkubelet, ~30 s
export KUBECONFIG=$(vkube kubeconfig demo)
kubectl create deployment web --image=nginx:alpine --replicas=2   # 2 Virtax VMs
kubectl expose deployment web --port=80             # other pods reach it as http://web
kubectl logs deploy/web; kubectl exec deploy/web -- uname -a       # each pod has its own kernel
vkube save demo s1                                  # snapshot every VM, ~1 s
vkube fork demo copy --from s1                      # a copy of the running cluster, ~20 s
vkube sleep copy && vkube wake copy                 # hibernate / wake the whole cluster
vkube destroy copy && vkube destroy demo
```

## How it works

```
┌──────────────────────── the Linux server Virtax runs on ─────────────────────────┐
│   = the Kubernetes node "virtax"                                                 │
│                                                                                  │
│   vkube (CLI)     kubectl     ┌──────────────────────────────────────┐           │
│                               │ vkubelet (systemd service)           │           │
│                               │ the node's kubelet: pods → VMs       │           │
│                               └──────────────────────────────────────┘           │
│  ┌──────────────────────────────── Virtax ────────────────────────────────────┐  │
│  │  ┌──── VM "demo-control" ────────┐  ┌── VM = pod web-1 ─┐ ┌─ VM = pod web-2┐│  │
│  │  │ k3s control plane only:       │  │  nginx            │ │  nginx         ││  │
│  │  │ API server, scheduler,        │  └───────────────────┘ └────────────────┘│  │
│  │  │ controller manager, SQLite    │                                          │  │
│  │  │ + kubelet-port relay          │                                          │  │
│  │  └───────────────────────────────┘                                          │  │
│  └─────────────────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────────┘
```

- **`vkube create`** makes one VM that runs only the Kubernetes control plane (k3s with its
  kubelet turned off), writes a kubeconfig, and starts **vkubelet** as a systemd service.
- **vkubelet** is a virtual kubelet. It registers the node `virtax`, renews its lease, and runs
  every pod the scheduler puts on that node as a Virtax machine. It reports each pod's status
  back, and removes the VM when the pod is deleted.
- Deployments, ReplicaSets, scaling, rolling updates and self-healing all come from Kubernetes
  itself: vkubelet only has to run pods and report on them.
- **`kubectl logs` and `exec`**: the API server reaches a kubelet on port 10250, but a Virtax VM
  can't open connections to its host. So vkubelet keeps tunnels open *into* the control VM
  (host → VM, through the Virtax API) to a small relay there, which hands each API-server
  connection to a tunnel. TLS stays end to end: vkubelet's serving certificate is signed by the
  cluster's CA, and it only answers the API server's client certificate.

| Kubernetes | Virtax |
|---|---|
| Pod (one container) | A machine booted from the container's image |
| `command`, `args`, `env` | The machine's command, args and environment |
| CPU / memory limits (or requests) | Processors (rounded up), memory (128 MiB steps, at least 512 MiB) |
| `restartPolicy` | `whenItEnds`: `restart`, `restart-on-failure` or `stop` |
| Pod IP | The machine's address on the cluster's Virtax network |
| Pod phase | The machine's phase; a stopped machine's exit code gives `Succeeded` or `Failed` |
| Service | Virtax DNS names on every pod VM it selects (`web`, `web.default.svc.cluster.local`) |
| Secret / ConfigMap (env, `envFrom`, volumes) | A Virtax secret store made for the pod, given to the VM as variables and files |
| PersistentVolumeClaim (StorageClass `virtax`, the default) | A Virtax disk, plugged into the pod's VM at the `mountPath` |
| `kubectl logs` / `kubectl exec` | Virtax machine logs / `machine.spawn`, through the relay |

## Commands

| Command | What it does |
|---|---|
| `vkube create <name>` (`up`) | Control-plane VM, kubeconfig, vkubelet service |
| `vkube save <name> <snapshot>` | Snapshot the whole cluster: memory and disks of every VM, and PVC disks |
| `vkube fork <name> <new> [--from <snapshot>]` | Copy the running cluster onto a new isolated network, with its own vkubelet |
| `vkube sleep <name>` / `vkube wake <name>` | Hibernate every VM (no CPU or RAM used) / wake them |
| `vkube ls` | Clusters, their VMs, vkubelet's state, snapshots and parents |
| `vkube expose <name> [--via host:port]` | A Virtax public port to the API server, and a kubeconfig for other computers |
| `vkube kubeconfig <name>` | The kubeconfig's path |
| `vkube destroy <name>` (`delete`, `down`) | Removes vkubelet, every VM, disk and snapshot of the cluster, and its network |

## Setup

Run vkube on the Linux server Virtax runs on (the cluster's VMs have private addresses that only
it reaches). It needs Node 22+, `kubectl`, a Virtax API key, and passwordless `sudo` to install
the vkubelet service.

```bash
npm install
npm run build
npm test                          # unit tests
export VIRTAX_API=172.31.255.251  # a single-node Virtax install's API
export VIRTAX_API_KEY=...         # e.g. $(cat ~/virtax-one/.virtax-state/api-key)
node dist/src/cli.js create demo
bash test/e2e.sh                  # end-to-end check against live Virtax
```

## Verified live

On Virtax 0.1.28, a single-node install on a 4 vCPU / 16 GiB VM. `test/e2e.sh` (22/22):

| Step | Time | Checked |
|---|---:|---|
| `vkube create` | ~30 s | node `virtax` Ready, vkubelet a systemd service |
| `kubectl create deployment` (2 replicas) | ~15 s | 2 pods Running as 2 VMs, nginx answers on its pod IP |
| Service | | another pod VM reaches `http://web.default.svc.cluster.local` |
| scale / delete a pod | | 3 VMs; a deleted pod's VM is removed and the Deployment replaces it |
| `vkube save` | ~1 s | both VMs captured; the cluster keeps serving |
| `vkube fork` | ~21 s | the fork's pods have their own IPs and **the memory of the snapshot** (an in-memory counter at 5 is 5 in the fork); writes in the fork don't reach the parent; the fork scales on its own |
| `vkube sleep` / `wake` | ~0.8 s / ~1.5 s | every VM hibernated; memory intact after wake |
| `vkube destroy` | | no VMs, points, networks or services left |

Feature checks run the same way: `kubectl logs` (with `--tail`, `--timestamps`, `-f`, in a fork,
after sleep/wake), `kubectl exec` (exit codes, stdin, stderr, `-it`, in a fork), Secrets and
ConfigMaps as env vars and files (a secret's value never appears in the VM's plain variables),
and PVCs (data survives the pod being replaced; a fork has its own copy of the disk).

## Not supported

- Pods with more than one container, and init containers: one Virtax VM runs one image.
- A Service's port must be the container's port (Services are DNS names, not a proxy), and
  ClusterIPs don't route anywhere: use the names.
- `kubectl attach`, `port-forward` and `cp`; NetworkPolicy; DaemonSets.
- `kubectl logs` of a finished pod: Virtax keeps a VM's logs only while it runs.
- Auto-sleeping idle pods: needs a Virtax host with `--wakes` and a DNS name (see TASKS.md).

`vkube expose <name>` gives the API server a Virtax public port and writes a kubeconfig for
other computers (`--via host:port` when they reach it through a forward). Without it, kubectl
runs on the Virtax server.

## Built during the hackathon

The git history starts on 29 Dec 2026, inside the hackathon (21 Dec 2026 – 2 Jan 2027), and every
line of this repository is in it. [TASKS.md](TASKS.md) lists the work with its live test results.

## License

MIT
