#!/usr/bin/env bash
# End-to-end check of vkube against a live Virtax cluster. Run it on the Linux server Virtax runs
# on, after `npm run build`:
#
#   VIRTAX_API=... VIRTAX_API_KEY=... bash test/e2e.sh
#
# Needs `vx`, `node`, `curl` and passwordless sudo (for the vkubelet services). It uses its own
# state directory, so your clusters are not touched, and it checks what is inside each cluster,
# not only exit codes: pods as VMs, Services, scaling, self-healing, and a cluster's memory
# across save, fork, sleep and wake.
set -u
: "${VIRTAX_API:?set VIRTAX_API}" "${VIRTAX_API_KEY:?set VIRTAX_API_KEY}"
cd "$(dirname "$0")/.."
W=$(mktemp -d)
V="node dist/src/cli.js --state $W"
KUBECTL=$(command -v kubectl || echo "$W/kubectl")
[ -x "$KUBECTL" ] || { curl -sfL -o "$KUBECTL" https://dl.k8s.io/release/v1.31.4/bin/linux/amd64/kubectl && chmod +x "$KUBECTL"; }
PASS=0; FAIL=0
check() { if eval "$2"; then echo "  PASS $1"; PASS=$((PASS+1)); else echo "  FAIL $1"; FAIL=$((FAIL+1)); fi; }
step() { echo; echo "=== $1"; T0=$(date +%s); }
took() { echo "    ($(( $(date +%s) - T0 ))s)"; }
k() { local c=$1; shift; KUBECONFIG=$W/kubeconfigs/$c.yaml timeout 240 "$KUBECTL" "$@"; }
running() { k "$1" get pods -l "app=$2" -o jsonpath='{range .items[*]}{.status.phase}{"\n"}{end}' 2>/dev/null | grep -c Running; }
wait_running() { for _ in $(seq 1 80); do [ "$(running "$1" "$2")" = "$3" ] && return 0; sleep 3; done; return 1; }
vms() { vx machine list 2>/dev/null | awk -v p=" $1-" 'index($0,p)' | grep -c "$2"; }
wait_vms() { for _ in $(seq 1 60); do [ "$(vms "$1" "$2")" = "$3" ] && return 0; sleep 3; done; return 1; }
ip_of() { k "$1" get pods -l app=counter -o jsonpath='{.items[0].status.podIP}' 2>/dev/null; }
count() { curl -s -m 5 "http://$(ip_of "$1"):8080/" 2>/dev/null; }
bump() { curl -s -m 5 -X POST "http://$(ip_of "$1"):8080/" >/dev/null; }
wait_count() { for _ in $(seq 1 40); do [ "$(count "$1")" = "$2" ] && return 0; sleep 3; done; return 1; }

cat > "$W/counter.yaml" <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata: { name: counter }
spec:
  replicas: 1
  selector: { matchLabels: { app: counter } }
  template:
    metadata: { labels: { app: counter } }
    spec:
      containers:
        - name: counter
          image: python:3.12-alpine
          command: ["python3", "-c"]
          args:
            - |
              from http.server import BaseHTTPRequestHandler, HTTPServer
              n = 0
              class H(BaseHTTPRequestHandler):
                  def reply(self):
                      b = str(n).encode(); self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
                  def do_GET(self): self.reply()
                  def do_POST(self):
                      global n; n += 1; self.reply()
                  def log_message(self, *a): pass
              HTTPServer(("0.0.0.0", 8080), H).serve_forever()
EOF

step "vkube create demo"
$V create demo || { echo "create failed"; tail -30 "$W/clusters/demo-vkubelet.log"; exit 1; }; took
check "node virtax Ready" 'k demo get node virtax -o jsonpath="{.status.conditions[?(@.type==\"Ready\")].status}" | grep -q True'
check "vkubelet runs as a systemd service" '[ "$(systemctl is-active vkubelet-demo.service)" = active ]'

step "kubectl create deployment web --image=nginx:alpine --replicas=2"
k demo create deployment web --image=nginx:alpine --replicas=2 >/dev/null
check "2 web pods Running" 'wait_running demo web 2'; took
check "2 web pod VMs on Virtax" '[ "$(vms demo-default-web running)" = 2 ]'
IP=$(k demo get pods -l app=web -o jsonpath='{.items[0].status.podIP}')
check "nginx answers on its pod IP" 'curl -s -m 5 "http://$IP/" | grep -q nginx'

step "Service: another pod VM reaches http://web.default.svc.cluster.local"
k demo expose deployment web --port=80 >/dev/null; sleep 6
k demo run client --image=busybox:1.37 --restart=Never -- wget -q -T 5 -O /dev/null http://web.default.svc.cluster.local >/dev/null
for _ in $(seq 1 60); do p=$(k demo get pod client -o jsonpath='{.status.phase}'); [ "$p" = Succeeded ] || [ "$p" = Failed ] && break; sleep 3; done
check "client pod Succeeded" '[ "$(k demo get pod client -o jsonpath="{.status.phase}")" = Succeeded ]'
k demo delete pod client --wait=false >/dev/null

step "scale and self-healing"
k demo scale deployment web --replicas=3 >/dev/null
check "3 web pods Running" 'wait_running demo web 3'
OLD=$(k demo get pods -l app=web -o jsonpath='{.items[0].metadata.name}')
k demo delete pod "$OLD" --wait=true --timeout=120s >/dev/null
check "deleted pod gone (no stuck Terminating)" '! k demo get pod "$OLD" >/dev/null 2>&1'
check "Deployment replaced it: 3 Running, 3 VMs" 'wait_running demo web 3 && wait_vms demo-default-web running 3'
k demo delete deployment web >/dev/null; k demo delete service web >/dev/null
check "deleting the Deployment removes its VMs" 'wait_vms demo-default-web running 0'

step "counter app (its count lives only in memory) = 5"
k demo apply -f "$W/counter.yaml" >/dev/null
check "counter Running" 'wait_running demo counter 1'
for _ in 1 2 3 4 5; do bump demo; done
check "count is 5" 'wait_count demo 5'

step "vkube save demo s1"
$V save demo s1; took
check "demo still answers after the save" 'bump demo && wait_count demo 6'

step "vkube fork demo copy --from s1"
$V fork demo copy --from s1; took
check "copy: node Ready, counter Running" 'k copy get node virtax >/dev/null && wait_running copy counter 1'
check "copy's pod reports its own VM's IP" '[ -n "$(ip_of copy)" ] && [ "$(ip_of copy)" != "$(ip_of demo)" ]'
check "copy has the memory of s1: count 5" 'wait_count copy 5'
bump copy; bump copy
check "copy goes to 7, demo stays 6" 'wait_count copy 7 && [ "$(count demo)" = 6 ]'
CIP=$(ip_of copy)   # the pod that counted to 7 (scaling adds one that starts at 0)
k copy scale deployment counter --replicas=2 >/dev/null
check "copy scales on its own (2 counters), demo keeps 1" 'wait_running copy counter 2 && [ "$(running demo counter)" = 1 ]'

step "vkube sleep copy / vkube wake copy"
$V sleep copy; took
check "every copy VM hibernated" '[ "$(vms copy running)" = 0 ] && [ "$(vms copy hibernated)" = 3 ]'
$V wake copy; took
check "copy's memory survived: count still 7" 'for _ in $(seq 1 20); do [ "$(curl -s -m 5 "http://$CIP:8080/")" = 7 ] && break; sleep 3; done; [ "$(curl -s -m 5 "http://$CIP:8080/")" = 7 ]'

step "vkube ls"
$V ls | tee "$W/ls.txt"
check "ls shows both clusters, the snapshot and the parent" 'grep -q "^demo " "$W/ls.txt" && grep -q "snapshots: s1" "$W/ls.txt" && grep -E "^copy " "$W/ls.txt" | grep -q "forked from demo@s1"'

step "vkube destroy copy, demo"
$V destroy copy; $V destroy demo
check "no VMs, points, networks or services left" '! (vx machine list; vx point list; vx network list) 2>/dev/null | grep -qE " (demo|copy)-|vk-(demo|copy)" && ! systemctl cat vkubelet-demo.service >/dev/null 2>&1'

echo; echo "RESULT: $PASS passed, $FAIL failed"
rm -rf "$W"
[ "$FAIL" = 0 ]
