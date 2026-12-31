# Demo script (3 minutes)

Record on dull-seal (the Linux server Virtax runs on), in one terminal, after a dry run.
Font large, window about 120 columns. Prepare beforehand:

```bash
. ~/virtax-env.sh                          # VIRTAX_API, VIRTAX_API_KEY, PATH with vx
cd ~/vkube && npm run build
alias vkube="node ~/vkube/dist/src/cli.js"
vkube destroy demo 2>/dev/null; vkube destroy copy 2>/dev/null
# Optional, to keep the take short: run the images once so Virtax has them cached
vkube create warm && KUBECONFIG=$(vkube kubeconfig warm) kubectl create deployment w --image=nginx:alpine \
  && KUBECONFIG=$(vkube kubeconfig warm) kubectl create deployment c --image=python:3.12-alpine -- sleep 1 \
  && sleep 30; vkube destroy warm
```

Save the counter app from `test/e2e.sh` (the `counter.yaml` heredoc) as `~/counter.yaml`.

---

### 0:00 – 0:20 · What it is (say it over the terminal)
> "vkube runs Kubernetes on Virtax where every pod is its own Virtax microVM, with its own kernel.
> vkube makes the cluster, like kind; after that it's plain kubectl."

### 0:20 – 0:50 · A cluster in about 25 seconds
```bash
time vkube create demo
export KUBECONFIG=$(vkube kubeconfig demo)
kubectl get nodes -o wide          # one node, "virtax": our virtual kubelet
```
> "The control plane is one VM running k3s without a kubelet. vkubelet, a systemd service on
> the host, is the node: it turns every pod scheduled on it into a Virtax VM."

### 0:50 – 1:30 · Pods are VMs
```bash
kubectl create deployment web --image=nginx:alpine --replicas=2
kubectl get pods -o wide           # Running, each with its own IP
vx machine list                    # demo-control + one VM per pod
kubectl scale deployment web --replicas=3 && vx machine list
kubectl delete pod <one of them>   # its VM goes; the Deployment makes a new pod, a new VM
kubectl expose deployment web --port=80
kubectl run client --image=busybox:1.37 --restart=Never -- wget -qO- http://web
kubectl logs client 2>/dev/null || kubectl get pod client   # Succeeded: reached the Service by name
```

### 1:30 – 2:30 · Fork a running cluster, memory included
```bash
kubectl apply -f ~/counter.yaml
IP=$(kubectl get pod -l app=counter -o jsonpath='{.items[0].status.podIP}')
for i in 1 2 3 4 5; do curl -s -X POST $IP:8080; echo; done   # count is kept only in memory: 5
vkube save demo s1                 # every VM's memory and disks, ~1-2 s
time vkube fork demo copy --from s1
KUBECONFIG=$(vkube kubeconfig copy) kubectl get pods -o wide   # same pods, new IPs
CIP=$(KUBECONFIG=$(vkube kubeconfig copy) kubectl get pod -l app=counter -o jsonpath='{.items[0].status.podIP}')
curl -s $CIP:8080; echo            # 5: the fork carries the process's memory
curl -s -X POST $CIP:8080; echo    # 6 in the copy ...
curl -s $IP:8080; echo             # ... 5 in the original: isolated networks and VMs
vkube ls
```
> "A fork is a copy of the whole running cluster: the control plane's state and every pod's
> memory, on its own network, with its own vkubelet."

### 2:30 – 2:55 · Sleep and wake
```bash
time vkube sleep copy              # every VM hibernated: no CPU, no RAM
vx machine list
time vkube wake copy
curl -s $CIP:8080; echo            # still 6
```

### 2:55 – 3:00 · Close
```bash
vkube destroy copy && vkube destroy demo
```
> "Plain kubectl, VM isolation per pod, and whole-cluster snapshots, forks and sleep, from Virtax."

---

Hand-in (virtax.dev/hackathon/submit, before 2 Jan 23:59 CET): the public repo URL, the video
(3 minutes or less), and a short note that the README lists what was built during the hackathon.
