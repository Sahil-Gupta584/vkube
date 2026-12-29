#!/usr/bin/env bash
# Installs k3s server or agent inside a Virtax VM and optionally deploys a tiny demo workload.
# Usage:
#   k3s-setup.sh server <token> <node-ip> <cluster-name> [k3s-version]
#   k3s-setup.sh worker <token> <server-ip> <node-ip> [k3s-version]
set -euo pipefail

ROLE="${1:?role required: server|worker}"
TOKEN="${2:?cluster token required}"

if [[ "$ROLE" == "server" ]]; then
  NODE_IP="${3:?node-ip required}"
  CLUSTER_NAME="${4:-staging}"
  K3S_VERSION="${5:-v1.31.4+k3s1}"

  export INSTALL_K3S_VERSION="$K3S_VERSION"
  export K3S_TOKEN="$TOKEN"
  curl -sfL https://get.k3s.io | sh -s - server \
    --node-ip="$NODE_IP" \
    --advertise-address="$NODE_IP" \
    --tls-san="$NODE_IP" \
    --tls-san="127.0.0.1" \
    --tls-san="${CLUSTER_NAME}.vkube.local" \
    --write-kubeconfig-mode=0644

  echo "Waiting for k3s API to respond..."
  for _ in $(seq 1 60); do
    if kubectl get nodes >/dev/null 2>&1; then
      break
    fi
    sleep 2
  done

  # Deploy a lightweight HTTP echo workload so forks prove live running pod state.
  kubectl apply -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: vkube-demo
  namespace: default
spec:
  replicas: 2
  selector:
    matchLabels:
      app: vkube-demo
  template:
    metadata:
      labels:
        app: vkube-demo
    spec:
      containers:
        - name: app
          image: hashicorp/http-echo:1.0.0
          args: ["-listen=:8080", "-text=vkube-ok"]
          ports:
            - containerPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: vkube-demo
  namespace: default
spec:
  type: NodePort
  selector:
    app: vkube-demo
  ports:
    - port: 8080
      targetPort: 8080
      nodePort: 30080
EOF
  echo "k3s server ready on $NODE_IP"
else
  SERVER_IP="${3:?server-ip required}"
  NODE_IP="${4:?node-ip required}"
  K3S_VERSION="${5:-v1.31.4+k3s1}"

  export INSTALL_K3S_VERSION="$K3S_VERSION"
  export K3S_URL="https://${SERVER_IP}:6443"
  export K3S_TOKEN="$TOKEN"
  curl -sfL https://get.k3s.io | sh -s - agent --node-ip="$NODE_IP"
  echo "k3s worker joined $SERVER_IP as $NODE_IP"
fi
