# Demo script (3 minutes)

Record on dull-seal (the Linux server Virtax runs on), in one terminal.
Font large, window about 120 columns. Before recording:

```bash
source /tmp/env.sh                         # sets VIRTAX_API, VIRTAX_API_KEY, PATH
vkube destroy demo 2>/dev/null; vkube destroy copy 2>/dev/null
```

---

### Spin up a cluster

```bash
vkube create demo
vkube use demo                             # like `gcloud container clusters get-credentials`
kubectl get nodes                          # one node: "virtax" (our virtual kubelet)
```

> "vkube creates the control plane inside a Virtax VM. Then vkubelet — running on the host as a
> systemd service — registers itself as the node. From here it's plain kubectl."

---

### Every pod is a real microVM

```bash
kubectl apply -f counter.yaml
kubectl get pods -o wide                   # Running, with its own IP
vx machine list                            # demo-control + demo-default-counter-xxx
```

> "The counter app is a simple HTTP server. Its count lives only in RAM — we'll use that to prove
> the fork carries the VM's memory."

---

### Increment the counter to 5

```bash
IP=$(kubectl get pod -l app=counter -o jsonpath='{.items[0].status.podIP}')
for i in 1 2 3 4 5; do curl -sX POST $IP:8080; echo; done
curl $IP:8080                              # 5
```

---

### Save a snapshot, fork the cluster

```bash
vkube save demo s1
vkube fork demo copy --from s1
vkube use copy
```

> "Save snapshots every VM's memory and disks in one shot. Fork boots a whole new isolated cluster
> from that snapshot — control plane and every pod."

---

### Prove the fork has the exact memory state

```bash
CIP=$(kubectl get pod -l app=counter -o jsonpath='{.items[0].status.podIP}')
curl $CIP:8080                             # 5 — the fork remembers
curl -sX POST $CIP:8080; echo             # 6 in the copy...
vkube use demo
curl $IP:8080                              # ...still 5 in the original
```

> "The fork starts from exactly where the original was. Incrementing the copy doesn't touch the
> original — they're on isolated networks with their own VMs."

---

### Sleep and wake — memory survives

```bash
vkube sleep copy
vx machine list                            # every copy VM: hibernated
vkube wake copy
vkube use copy
curl $CIP:8080                             # still 6
```

> "Sleep hibernates every VM — no CPU, no RAM used. Wake brings them back, memory intact."

---

### Clean up

```bash
vkube destroy copy && vkube destroy demo
```

---

Hand-in: virtax.dev/hackathon/submit, before 2 Jan 23:59 CET.
Public repo + video (3 min or less).
