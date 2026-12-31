# vkube

**Kubernetes on [Virtax](https://virtax.dev) where every pod is its own Virtax VM.**

`vkube` makes and manages clusters, the way `kind` does. You run workloads with plain `kubectl`.
Each pod boots as a Virtax microVM from the pod's image, with its own kernel, so pods are
isolated from each other the way VMs are.

Built for the **Virtax Holiday Hackathon** (21 Dec 2026 – 2 Jan 2027).

```bash
vkube create demo                                   # control plane + vkubelet, ~26 s
export KUBECONFIG=$(vkube kubeconfig demo)
kubectl create deployment web --image=nginx:alpine --replicas=2   # 2 Virtax VMs
kubectl expose deployment web --port=80             # other pods reach it as http://web
kubectl scale deployment web --replicas=3           # a 3rd VM
vkube destroy demo                                  # removes every VM of the cluster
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

| Kubernetes | Virtax |
|---|---|
| Pod (one container) | A machine booted from the container's image |
| `command`, `args`, `env` | The machine's command, args and environment |
| CPU / memory limits (or requests) | Processors (rounded up), memory (128 MiB steps, at least 512 MiB) |
| `restartPolicy` | `whenItEnds`: `restart`, `restart-on-failure` or `stop` |
| Pod IP | The machine's address on the cluster's Virtax network |
| Pod phase | The machine's phase; a stopped machine's exit code gives `Succeeded` or `Failed` |
| Service | Virtax DNS names on every pod VM it selects (`web`, `web.default.svc.cluster.local`) |

## Commands

| Command | What it does |
|---|---|
| `vkube create <name>` (`up`) | Control-plane VM, kubeconfig, vkubelet service |
| `vkube destroy <name>` (`delete`, `down`) | Removes vkubelet, every VM of the cluster and its network |
| `vkube kubeconfig <name>` | Prints the kubeconfig's path |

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
bash test/e2e-pods.sh             # end-to-end check against the live cluster
```

## Verified live

On Virtax 0.1.28, a single-node install on a 4 vCPU / 16 GiB VM, with `test/e2e-pods.sh`:
node Ready, pods Running as VMs, nginx answering on its pod IP, a second pod VM reaching the
Service by name, scaling, deleting a pod (no stuck `Terminating`, VM removed, pod replaced),
deleting the Deployment removing every VM, and `destroy` leaving nothing behind.

## Not supported yet

Pods with more than one container or init containers (one Virtax VM runs one image), env from
Secrets and ConfigMaps, volumes, `kubectl logs` and `exec`, and Service port remapping (a
Service's port must be the container's port). See [TASKS.md](TASKS.md) for what is being built.

## Built during the hackathon

The git history starts on 29 Dec 2026, inside the hackathon (21 Dec 2026 – 2 Jan 2027), and every
line of this repository is in it.

## License

MIT
