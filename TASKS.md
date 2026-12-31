# vkube: remaining work

Order of priority. Each task is built on the laptop, pushed to GitHub, pulled and built on
dull-seal, and tested there on its own before it is marked done.

Status: `[ ]` todo · `[x]` done · `[!]` stuck, needs a discussion (see its note)

## Must have
1. [x] **vkubelet as a systemd service** — `vkube up` installs and starts `vkubelet-<name>.service`, which restarts it if it dies; `vkube down` removes it. *Live: 8/8 (service active and enabled, env file 0600, `kill -9` → restarted with a new pid, node stays Ready, a pod runs after the restart, unit and VMs gone after down).*
2. [x] **Remove mode A** (node-VM clusters: old `create`/`save`/`fork`/`rollback`/`sleep`/`wake`/`break`/`destroy`/`ls`/`get`/`ui`, the dashboard, metrics) and make pods-as-VMs the only mode, with `create`/`destroy` (`up`/`down` kept as aliases). Done before 3 because 3 and 4 reuse those command names. *Live: test/e2e-pods.sh with the new commands (see the commit that marks this done).*
3. [ ] **`vkube save` / `fork` / `sleep` / `wake`** for pods-as-VMs clusters: snapshot the control VM and every pod VM together; fork onto a new network with a new vkubelet; hibernate and wake the whole cluster.
4. [ ] **`vkube ls`**: clusters, their VMs (control plane and pods), vkubelet's state, snapshots, parent.
5. [ ] **End-to-end test** of create → kubectl → save → fork → sleep/wake → destroy, run live.
6. [ ] **Demo script** (`DEMO.md`) for the 3-minute video. Recording and submitting is for Sahil.

## Should have
7. [ ] **`kubectl logs`** through a relay in the control VM (a VM can't open connections to dull-seal).
8. [ ] **Secrets and ConfigMaps** → Virtax secret stores, given to the pod VM as env vars and files.
9. [ ] **PVC → Virtax disk**, attached to the pod VM at its `mountPath`.

## Nice to have
10. [ ] **`kubectl exec`** through the same relay.
11. [ ] **Auto-sleep an idle pod VM**, woken on request.
12. [ ] **kubectl from a laptop** (a Virtax public port to the API server).

## Stays a limitation
- Pods with more than one container, and init containers (one Virtax VM runs one image).
