# vkube: remaining work

Order of priority. Each task is built on the laptop, pushed to GitHub, pulled and built on
dull-seal, and tested there on its own before it is marked done.

Status: `[ ]` todo · `[x]` done · `[!]` stuck, needs a discussion (see its note)

## Must have
1. [x] **vkubelet as a systemd service** — `vkube up` installs and starts `vkubelet-<name>.service`, which restarts it if it dies; `vkube down` removes it. *Live: 8/8 (service active and enabled, env file 0600, `kill -9` → restarted with a new pid, node stays Ready, a pod runs after the restart, unit and VMs gone after down).*
2. [x] **Remove mode A** (node-VM clusters: old `create`/`save`/`fork`/`rollback`/`sleep`/`wake`/`break`/`destroy`/`ls`/`get`/`ui`, the dashboard, metrics) and make pods-as-VMs the only mode, with `create`/`destroy` (`up`/`down` kept as aliases). Done before 3 because 3 and 4 reuse those command names. *Live: test/e2e-pods.sh 11/11 on the new `create`/`destroy` commands.*
3. [x] **`vkube save` / `fork` / `sleep` / `wake`** for pods-as-VMs clusters: snapshot the control VM and every pod VM together; fork onto a new network with a new vkubelet; hibernate and wake the whole cluster. *Live: 17/17. Save of 2 VMs in 1.5 s; fork in 20�22 s; the fork has the memory of the snapshot (an in-memory counter at 5 is 5 in the fork), writes in the fork don't reach the parent, the fork scales on its own; `fork` without `--from` snapshots first; sleep 1 s / wake 1.4 s with memory intact; nothing left after destroy. Found and fixed: right after a fork, copied pods still reported the parent's pod IP; fork now waits until every pod reports its new VM's IP.*
4. [x] **`vkube ls`**: clusters, their VMs (control plane and pods), vkubelet's state, snapshots, parent. *Live: 7/7 (empty list, running cluster with active vkubelet, control plane and pod VMs, snapshot, a sleeping fork with its parent and hibernated VMs).*
5. [x] **End-to-end test** of create → kubectl → save → fork → sleep/wake → destroy, run live. *`test/e2e.sh`: 22/22 live (create 29 s, 2 pods Running in 15 s, Service by name, scale, self-healing, save 1 s, fork 21 s with memory, isolation, fork scales on its own, sleep 0.8 s / wake 1.5 s with memory, ls, nothing left).*
6. [x] **Demo script** (`DEMO.md`) for the 3-minute video. Recording and submitting is for Sahil.

## Should have
7. [x] **`kubectl logs`** through a relay in the control VM (a VM can't open connections to dull-seal). *Live: 10/10 (logs, `--tail`, `--timestamps`, `-f`, a missing pod fails cleanly, the kubelet port refuses clients without the API server's certificate, after a vkubelet restart, in a fork, after sleep/wake). Found and fixed: the relay's start script killed itself (`pkill -f` matched its own command line); `create` now waits for the default service account, without which the first pod is refused.*
8. [x] **Secrets and ConfigMaps** → Virtax secret stores, given to the pod VM as env vars and files. *Live: 9/9 (secretKeyRef/configMapKeyRef/envFrom values reach env, Secret and ConfigMap volumes become files, `defaultMode: 0400` kept, the secret value never appears in the VM's plain variables, a missing Secret gives `CreateContainerConfigError` and the pod starts once it exists, the pod's store is removed with the pod).*
9. [x] **PVC → Virtax disk**, attached to the pod VM at its `mountPath`. *Live: 13/13 (default StorageClass `virtax`, PVC Bound with its own Virtax disk, data written to it survives deleting the pod (the disk moves to the new VM), a fork has the data on its own disk and writes there don't reach the parent, a new pod in the fork gets the fork's disk, deleting the PVC removes the PV and the disk, nothing left after destroy). Found and fixed: a snapshot's frozen disks don't keep labels, so save now records each data disk's labels for fork.*

## Nice to have
10. [x] **`kubectl exec`** through the same relay. *Live: 9/9 (output, runs inside the pod's own VM, exit code passed through, stdin with `-i`, stderr kept apart, a terminal with `-it`, a missing pod fails cleanly, exec in a fork, nothing left).*
11. [!] **Auto-sleep an idle pod VM**, woken on request. *Stuck, needs a discussion: waking on request needs a Virtax host made with `--wakes`, and on this single-node install the ingress serves hosts through packet programs on the network card. Requests from dull-seal itself never reach it (nothing listens on 80/443; curl to the host fails), and a host also needs a DNS name. Testing it needs a domain pointed at the server and a client outside it. Probed with a plain nginx VM: host created with `Wakes: yes`, but no request got through, running or hibernated.*
12. [x] **kubectl from a laptop** (a Virtax public port to the API server). *`vkube expose <name> [--via host:port]`. Live: from the laptop, through a boxd raw TCP forward to the public port: `kubectl get nodes` (node `virtax` Ready), `kubectl run` (pod Completed), `kubectl exec` (hostname of the pod's VM). The kubeconfig keeps verifying the API server's certificate (`tls-server-name`). Found: `kubectl logs` of a finished pod gets nothing, because Virtax serves logs only of running VMs; vkubelet now says so.*

## Stays a limitation
- Pods with more than one container, and init containers (one Virtax VM runs one image).
