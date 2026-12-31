#!/usr/bin/env bash
# End-to-end check of vkube against a live Virtax cluster, run on a host that reaches the
# clusters' private addresses (e.g. the Virtax server itself), after `npm run build`.
#
#   VIRTAX_API=... VIRTAX_API_KEY=... bash test/e2e-live.sh
#
# It uses its own state file, so your ~/.vkube state and clusters are not touched, and it
# checks what is inside each cluster (node names and IPs, CoreDNS, kubectl exec, and the
# stateful counter app's data across fork, rollback and wake), not only exit codes.
# Needs `vx` and `node` on PATH, and about 8 GiB free on the workers (two 2-node clusters of 2 GiB VMs).
set -u
: "${VIRTAX_API:?set VIRTAX_API}" "${VIRTAX_API_KEY:?set VIRTAX_API_KEY}"
cd "$(dirname "$0")/.."
APP="$PWD/guest/stateful-counter.yaml"
WORK=$(mktemp -d)
S=$WORK/state.json
V="node dist/src/cli.js --state $S"
KC=$WORK/kubeconfigs
PASS=0; FAIL=0
step() { echo; echo "=== $1"; T0=$(date +%s); }
took() { echo "    ($(( $(date +%s) - T0 ))s)"; }
ok()   { echo "  PASS $1"; PASS=$((PASS+1)); }
bad()  { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
k()    { local c=$1; shift; KUBECONFIG=$KC/$c.yaml timeout 240 "$KUBECTL" "$@"; }
nodes() { k "$1" get nodes -o jsonpath='{range .items[*]}{.metadata.name}={.status.conditions[?(@.type=="Ready")].status} {end}' 2>/dev/null; }
dns_ready() { k "$1" -n kube-system get pods -l k8s-app=kube-dns -o jsonpath='{.items[*].status.conditions[?(@.type=="Ready")].status}' 2>/dev/null | grep -q True; }
node_ip() { k "$1" get node "$2" -o jsonpath='{.status.addresses[?(@.type=="InternalIP")].address}' 2>/dev/null; }
count() { curl -s -m 5 "http://$(node_ip "$1" w-1):30080/" | grep -o '"count": *[0-9]*' | grep -o '[0-9]*$'; }
setcount() { for _ in $(seq 1 40); do curl -s -m 5 -X POST "http://$(node_ip "$1" w-1):30080/set/$2" >/dev/null && [ "$(count "$1")" = "$2" ] && return 0; sleep 3; done; return 1; }
wait_count() { for _ in $(seq 1 40); do [ "$(count "$1")" = "$2" ] && return 0; sleep 3; done; return 1; }
state_ip() { vx machine get "$(node -e "const s=require('$S');console.log(s.clusters.find(c=>c.name==='$1').nodes.find(n=>n.logicalName==='$2').machineId)")" 2>/dev/null | awk '$1=="eth0"{print $4}'; }

KUBECTL=$(command -v kubectl || echo "$WORK/kubectl")
[ -x "$KUBECTL" ] || { curl -sfL -o "$KUBECTL" https://dl.k8s.io/release/v1.31.4/bin/linux/amd64/kubectl && chmod +x "$KUBECTL"; }

step "create vt (2 nodes)"
$V create vt --nodes 2 --cpus 1 --memory 2; took
check "vt nodes are exactly cp-1 and w-1, both Ready" '[ "$(nodes vt)" = "cp-1=True w-1=True " ]'
check "vt CoreDNS Ready" 'dns_ready vt'

step "deploy the stateful counter app (PVC + NodePort) and set count=42"
k vt apply -f "$APP" >/dev/null
check "counter app rolled out" 'k vt rollout status deploy/vkube-counter --timeout=220s >/dev/null 2>&1'
check "vt count set to 42" 'setcount vt 42'

step "save vt@snap1"
$V save vt snap1; took

step "fork vt -> vtf"
$V fork vt vtf --from snap1; took
check "vtf nodes are exactly cp-1 and w-1, both Ready" '[ "$(nodes vtf)" = "cp-1=True w-1=True " ]'
check "vtf CoreDNS Ready" 'dns_ready vtf'
check "vtf has its own IPs" '[ "$(node_ip vtf cp-1)" != "$(node_ip vt cp-1)" ] && [ "$(node_ip vtf w-1)" != "$(node_ip vt w-1)" ]'
check "vtf Node IPs match its VMs" '[ "$(node_ip vtf w-1)" = "$(state_ip vtf w-1)" ] && [ "$(node_ip vtf cp-1)" = "$(state_ip vtf cp-1)" ]'
check "kubectl exec works in vt and vtf" 'k vt exec deploy/vkube-counter -- true && k vtf exec deploy/vkube-counter -- true'
check "vtf count is 42 (data came with the fork)" 'wait_count vtf 42'
check "vtf count changed to 7" 'setcount vtf 7'
check "vt still 42 (fork is isolated)" '[ "$(count vt)" = 42 ]'

step "break vtf (CoreDNS outage)"
$V break vtf
sleep 10
check "vtf CoreDNS is down" '! dns_ready vtf'
check "vt CoreDNS still Ready" 'dns_ready vt'

step "rollback vtf -> snap1"
$V rollback vtf --to snap1; took
check "vtf nodes are exactly cp-1 and w-1, both Ready" '[ "$(nodes vtf)" = "cp-1=True w-1=True " ]'
check "vtf CoreDNS Ready again" 'dns_ready vtf'
check "vtf count back to 42" 'wait_count vtf 42'

step "sleep + wake vtf"
$V sleep vtf; took
step "wake vtf"
$V wake vtf; took
check "vtf nodes Ready after wake" '[ "$(nodes vtf)" = "cp-1=True w-1=True " ]'
check "vtf count still 42 after wake" 'wait_count vtf 42'

step "ls"
$V ls

step "a create that can't fit cleans up after itself"
$V create toobig --nodes 1 --cpus 1 --memory 64 && bad "create toobig should have failed" || ok "create toobig failed as expected"
check "no machines, disks or network left from toobig" '! (vx machine list; vx disk list; vx network list) 2>/dev/null | grep -q toobig'

step "destroy vtf, vt"
$V destroy vtf; $V destroy vt
check "nothing left from vt/vtf" '! (vx machine list; vx disk list; vx network list) 2>/dev/null | grep -qE " vtf?-| vk-vtf?( |$)"'

echo; echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
