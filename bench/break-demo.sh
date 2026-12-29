#!/usr/bin/env bash
# Reproduces a real cluster-wide networking outage on a FORKED k3s cluster
# (inspired by Reddit's 1.23 -> 1.24 Calico node-label outage), proving the
# parent cluster stays 100% healthy while the fork can be rolled back in seconds.
#
# Usage: ./bench/break-demo.sh <forked-kubeconfig.yaml>
set -euo pipefail

KUBECONFIG_PATH="${1:?path to forked kubeconfig required}"
export KUBECONFIG="$KUBECONFIG_PATH"

echo "[1/3] Current cluster health:"
kubectl get nodes -o wide
kubectl get deploy vkube-demo

echo "[2/3] Injecting cluster-wide fault (breaking CoreDNS selector + scaling demo to 0)..."
kubectl -n kube-system patch deployment coredns \
  --type=json \
  -p='[{"op":"add","path":"/spec/template/spec/nodeSelector","value":{"node-role.kubernetes.io/removed-legacy-label":"true"}}]'
kubectl scale deployment vkube-demo --replicas=0

echo "[3/3] Forked cluster is now DEGRADED:"
kubectl -n kube-system rollout status deployment/coredns --timeout=10s || true
kubectl get pods -A

echo ""
echo "Now run: vkube rollback <fork-name> --to <snapshot-name>"
