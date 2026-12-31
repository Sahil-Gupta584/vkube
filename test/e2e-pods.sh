#!/usr/bin/env bash
# Live test of pods as VMs: vkube create, then plain kubectl, then vkube destroy. Run it on the Virtax
# server after `npm run build`:  VIRTAX_API=... VIRTAX_API_KEY=... bash test/e2e-pods.sh
# Needs `vx` and `node` on PATH. Uses its own state, so your clusters are not touched.
set -u
: "${VIRTAX_API:?set VIRTAX_API}" "${VIRTAX_API_KEY:?set VIRTAX_API_KEY}"
cd "$(dirname "$0")/.."
WORK=$(mktemp -d)
S=$WORK
V="node dist/src/cli.js --state $S"
export KUBECONFIG=$WORK/kubeconfigs/demo.yaml
KUBECTL=$(command -v kubectl || echo "$WORK/kubectl")
[ -x "$KUBECTL" ] || { curl -sfL -o "$KUBECTL" https://dl.k8s.io/release/v1.31.4/bin/linux/amd64/kubectl && chmod +x "$KUBECTL"; }
K="timeout 300 $KUBECTL"
PASS=0; FAIL=0
ok()  { echo "  PASS $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
podvms() { vx machine list 2>/dev/null | grep -c ' demo-default-' ; }
running() { $K get pods -l app=web -o jsonpath='{range .items[*]}{.status.phase}{"\n"}{end}' 2>/dev/null | grep -c Running; }
wait_running() { for _ in $(seq 1 80); do [ "$(running)" = "$1" ] && return 0; sleep 3; done; return 1; }
wait_vms() { for _ in $(seq 1 60); do [ "$(podvms)" = "$1" ] && return 0; sleep 3; done; return 1; }

echo "=== vkube create demo"; T=$(date +%s)
$V create demo || { echo "up failed"; tail -30 "$WORK/clusters/demo-vkubelet.log"; exit 1; }
echo "    ($(( $(date +%s) - T ))s)"
check "node virtax is Ready" '$K get node virtax -o jsonpath="{.status.conditions[?(@.type==\"Ready\")].status}" | grep -q True'
$K get nodes -o wide

echo; echo "=== kubectl create deployment web --image=nginx:alpine --replicas=2"; T=$(date +%s)
$K create deployment web --image=nginx:alpine --replicas=2 >/dev/null
check "2 pods Running" 'wait_running 2'
echo "    ($(( $(date +%s) - T ))s)"
check "2 pod VMs on Virtax" '[ "$(podvms)" = 2 ]'
$K get pods -o wide; vx machine list 2>/dev/null | grep -E 'NAME| demo-'
IP=$($K get pods -l app=web -o jsonpath='{.items[0].status.podIP}')
check "nginx answers on its pod IP $IP" 'curl -s -m 5 "http://$IP/" | grep -q nginx'

echo; echo "=== Service name resolves from another pod VM"
$K expose deployment web --port=80 >/dev/null
sleep 6
$K run client --image=busybox:1.37 --restart=Never -- wget -q -T 5 -O /dev/null http://web.default.svc.cluster.local >/dev/null
for _ in $(seq 1 60); do p=$($K get pod client -o jsonpath='{.status.phase}'); [ "$p" = Succeeded ] || [ "$p" = Failed ] && break; sleep 3; done
check "client pod reached http://web.default.svc.cluster.local (Succeeded)" '[ "$($K get pod client -o jsonpath="{.status.phase}")" = Succeeded ]'
$K delete pod client --wait=false >/dev/null

echo; echo "=== kubectl scale --replicas=3"; T=$(date +%s)
$K scale deployment web --replicas=3 >/dev/null
check "3 pods Running" 'wait_running 3'
echo "    ($(( $(date +%s) - T ))s)"

echo; echo "=== kubectl delete pod (self-healing)"
OLD=$($K get pods -l app=web -o jsonpath='{.items[0].metadata.name}')
$K delete pod "$OLD" --wait=true --timeout=120s >/dev/null
check "deleted pod is gone (no stuck Terminating)" '! $K get pod "$OLD" >/dev/null 2>&1'
check "Deployment brought it back: 3 Running" 'wait_running 3'
check "3 pod VMs on Virtax (old VM removed)" 'wait_vms 3'

echo; echo "=== kubectl delete deployment web"
$K delete deployment web >/dev/null; $K delete service web >/dev/null
check "all web pod VMs removed" 'wait_vms 0'

echo; echo "=== vkube destroy demo"
$V destroy demo
check "nothing left from demo" '! vx machine list 2>/dev/null | grep -q " demo-" && ! vx network list 2>/dev/null | grep -q "vk-demo"'
echo; echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
