/**
 * The kubelet-port relay that runs inside the control-plane VM.
 *
 * Kubernetes' API server reaches a node's kubelet on port 10250 for `kubectl logs` and `exec`.
 * vkubelet runs on the Virtax host, and a Virtax VM can't open connections to its host, so the
 * API server can't reach it. Instead vkubelet keeps a few tunnels open INTO the control VM
 * (host → VM, through the Virtax API), to 127.0.0.1:10251. The relay listens on 10250 for the
 * API server and hands each connection to one of those tunnels, passing bytes through unchanged
 * (TLS stays end to end between the API server and vkubelet).
 *
 * Handshake: when the relay picks a tunnel it sends 0x01 and waits for 0x02, so a tunnel whose
 * other end is gone (e.g. one copied into a fork) is dropped instead of used.
 */
export const RELAY_KUBELET_PORT = 10250;
export const RELAY_TUNNEL_PORT = 10251;
export const RELAY_PATH = "/usr/local/bin/vkube-relay.py";

export const RELAY_PY = String.raw`#!/usr/bin/env python3
import socket, threading, time

KUBELET_PORT = ${RELAY_KUBELET_PORT}
TUNNEL_PORT = ${RELAY_TUNNEL_PORT}
idle = []
cond = threading.Condition()

def listener(host, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((host, port))
    s.listen(128)
    return s

def accept_tunnels():
    s = listener("127.0.0.1", TUNNEL_PORT)
    while True:
        c, _ = s.accept()
        with cond:
            idle.append(c)
            cond.notify()

def take_tunnel(timeout=15.0):
    deadline = time.time() + timeout
    while True:
        with cond:
            while not idle:
                left = deadline - time.time()
                if left <= 0:
                    return None
                cond.wait(left)
            t = idle.pop(0)
        try:
            t.settimeout(3)
            t.sendall(b"\x01")
            if t.recv(1) == b"\x02":
                t.settimeout(None)
                return t
        except OSError:
            pass
        try:
            t.close()
        except OSError:
            pass

def pump(src, dst):
    try:
        while True:
            b = src.recv(65536)
            if not b:
                break
            dst.sendall(b)
    except OSError:
        pass
    for s, how in ((dst, socket.SHUT_WR), (src, socket.SHUT_RD)):
        try:
            s.shutdown(how)
        except OSError:
            pass

def serve(client):
    t = take_tunnel()
    if t is None:
        client.close()
        return
    a = threading.Thread(target=pump, args=(client, t), daemon=True)
    b = threading.Thread(target=pump, args=(t, client), daemon=True)
    a.start(); b.start(); a.join(); b.join()
    client.close(); t.close()

def main():
    threading.Thread(target=accept_tunnels, daemon=True).start()
    s = listener("0.0.0.0", KUBELET_PORT)
    while True:
        c, _ = s.accept()
        threading.Thread(target=serve, args=(c,), daemon=True).start()

main()
`;

/** Shell that (re)starts the relay in the control VM. */
export const START_RELAY = [
  // Anchored: the shell running this script has "vkube-relay.py" in its own command line.
  `pkill -f '^python3 ${RELAY_PATH}' 2>/dev/null || true`,
  `sleep 0.5`,
  `command -v python3 >/dev/null || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-minimal >/dev/null; }`,
  `setsid python3 ${RELAY_PATH} >/var/log/vkube-relay.log 2>&1 </dev/null &`,
  `for i in $(seq 1 20); do (echo > /dev/tcp/127.0.0.1/${RELAY_TUNNEL_PORT}) 2>/dev/null && exit 0; sleep 0.25; done`,
  `cat /var/log/vkube-relay.log >&2; exit 1`,
].join("\n");

/**
 * Shell that makes vkubelet's serving certificate, signed by k3s's server CA (which the API
 * server checks kubelets against) for the control VM's address, and prints it with its key and
 * the client CA (which signs the API server's kubelet-client certificate).
 */
export function makeServingCert(ip: string): string {
  const tls = "/var/lib/rancher/k3s/server/tls";
  return [
    `set -eu`,
    `d=$(mktemp -d)`,
    `openssl ecparam -name prime256v1 -genkey -noout -out $d/key.pem 2>/dev/null`,
    `openssl req -new -key $d/key.pem -subj "/CN=system:node:virtax/O=system:nodes" -out $d/csr.pem`,
    `printf 'subjectAltName=IP:${ip},DNS:virtax\\nextendedKeyUsage=serverAuth\\nkeyUsage=digitalSignature,keyEncipherment\\n' > $d/ext`,
    `openssl x509 -req -in $d/csr.pem -CA ${tls}/server-ca.crt -CAkey ${tls}/server-ca.key -CAcreateserial -days 3650 -extfile $d/ext -out $d/cert.pem 2>/dev/null`,
    `echo '---CERT---'; cat $d/cert.pem; echo '---KEY---'; cat $d/key.pem; echo '---CLIENTCA---'; cat ${tls}/client-ca.crt`,
    `rm -rf $d`,
  ].join("\n");
}
