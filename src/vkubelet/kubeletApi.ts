import { createServer, type Server } from "node:https";
import { connect, type AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CoreV1Api } from "@kubernetes/client-node";
import { failed, id, type Client, type MachineId } from "virtax";
import { execShell } from "../k3s.js";
import { handleExec } from "./exec.js";
import { RELAY_PATH, RELAY_PY, RELAY_TUNNEL_PORT, START_RELAY, makeServingCert } from "./relay.js";

const POOL_SIZE = 4;

export interface KubeletApiOptions {
  readonly clusterName: string;
  readonly controlMachineId: MachineId;
  readonly controlIp: string;
  readonly core: CoreV1Api;
  readonly log: (line: string) => void;
}

/**
 * The kubelet API that `kubectl logs` reaches: an HTTPS server on this host, fed through tunnels
 * into the control VM's relay (see relay.ts). Only clients with a certificate of the cluster's
 * client CA (the API server's kubelet-client certificate) get an answer.
 */
export class KubeletApi {
  private server: Server | undefined;
  private port = 0;
  private idle = 0;
  private stopped = false;

  constructor(
    private readonly client: Client,
    private readonly opts: KubeletApiOptions,
  ) {}

  async start(): Promise<void> {
    const pki = await this.servingCert();
    this.server = createServer(
      { cert: pki.cert, key: pki.key, ca: pki.clientCa, requestCert: true, rejectUnauthorized: true },
      (req, res) => void this.handle(req, res),
    );
    await new Promise<void>((ok) => this.server!.listen(0, "127.0.0.1", ok));
    this.port = (this.server.address() as AddressInfo).port;
    // kubectl exec: the API server upgrades /exec requests to SPDY.
    this.server.on("upgrade", (req, socket, head) => {
      void handleExec(this.client, req, socket, head, (ns, pod) => this.machineOf(ns, pod), this.opts.log).catch((error) => {
        this.opts.log(`exec: ${error instanceof Error ? error.message : String(error)}`);
        socket.destroy();
      });
    });

    await this.client.machine.fs.write(this.opts.controlMachineId, RELAY_PATH, RELAY_PY, { mode: 0o755 });
    const r = await execShell(this.client, this.opts.controlMachineId, START_RELAY);
    if (r.code !== 0) throw new Error(`Could not start the kubelet relay: ${r.stderr || r.stdout}`);
    for (let i = 0; i < POOL_SIZE; i++) void this.keepTunnel();
    this.opts.log(`kubelet API (logs) reachable through the relay at ${this.opts.controlIp}:10250`);
  }

  stop(): void {
    this.stopped = true;
    this.server?.close();
  }

  private async servingCert(): Promise<{ cert: string; key: string; clientCa: string }> {
    const r = await execShell(this.client, this.opts.controlMachineId, makeServingCert(this.opts.controlIp));
    const out = r.stdout;
    const part = (a: string, b?: string) => {
      const from = out.indexOf(a) + a.length;
      return (b ? out.slice(from, out.indexOf(b)) : out.slice(from)).trim() + "\n";
    };
    if (r.code !== 0 || !out.includes("---CLIENTCA---")) {
      throw new Error(`Could not make vkubelet's serving certificate: ${r.stderr || out}`);
    }
    return { cert: part("---CERT---", "---KEY---"), key: part("---KEY---", "---CLIENTCA---"), clientCa: part("---CLIENTCA---") };
  }

  /** Keeps one tunnel waiting in the relay; when the relay hands it a connection, pipes it here. */
  private async keepTunnel(): Promise<void> {
    let backoff = 1000;
    while (!this.stopped) {
      try {
        const tunnel = await this.client.machine.tunnel(this.opts.controlMachineId, RELAY_TUNNEL_PORT);
        this.idle++;
        const reader = tunnel.output[Symbol.asyncIterator]();
        const first = await reader.next();
        this.idle--;
        if (first.done || !first.value || first.value[0] !== 0x01) {
          await tunnel.close().catch(() => undefined);
          continue;
        }
        await tunnel.write(new Uint8Array([0x02]));
        backoff = 1000;
        // Paired: from here on, the bytes are a TLS connection from the API server.
        void this.pipe(tunnel, reader, first.value.subarray(1));
      } catch (error) {
        if (this.stopped) return;
        this.opts.log(`relay tunnel: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 15_000);
      }
    }
  }

  private async pipe(
    tunnel: Awaited<ReturnType<Client["machine"]["tunnel"]>>,
    reader: AsyncIterator<Uint8Array>,
    rest: Uint8Array,
  ): Promise<void> {
    const local = connect(this.port, "127.0.0.1");
    local.on("data", (b: Buffer) => void tunnel.write(new Uint8Array(b)).catch(() => local.destroy()));
    local.on("close", () => void tunnel.end().catch(() => undefined));
    local.on("error", () => undefined);
    try {
      if (rest.length > 0) local.write(rest);
      for (;;) {
        const next = await reader.next();
        if (next.done) break;
        local.write(next.value);
      }
    } catch {
      // The tunnel broke; the API server will retry.
    } finally {
      local.end();
    }
  }

  /** The VM of a pod, found by the pod's uid. */
  private async machineOf(namespace: string, podName: string): Promise<MachineId | undefined> {
    const pod = await this.opts.core.readNamespacedPod({ name: podName, namespace });
    const machines = await this.client.machine.list({
      labels: { "vkube.cluster": this.opts.clusterName, "vkube.pod.uid": pod.metadata?.uid ?? "-" },
    });
    return machines[0]?.id;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "https://virtax");
      const m = /^\/containerLogs\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (url.pathname === "/healthz") {
        res.writeHead(200).end("ok");
        return;
      }
      if (!m || req.method !== "GET") {
        res.writeHead(404, { "content-type": "text/plain" }).end(`vkubelet does not serve ${url.pathname} yet\n`);
        return;
      }
      const [, namespace, podName] = m.map(decodeURIComponent) as [string, string, string, string];
      const pod = await this.opts.core.readNamespacedPod({ name: podName, namespace });
      const uid = pod.metadata?.uid;
      const machines = await this.client.machine.list({
        labels: { "vkube.cluster": this.opts.clusterName, "vkube.pod.uid": uid ?? "-" },
      });
      const machine = machines[0];
      if (!machine) {
        res.writeHead(404, { "content-type": "text/plain" }).end(`pod ${namespace}/${podName} has no VM\n`);
        return;
      }
      const follow = url.searchParams.get("follow") === "true";
      const tailLines = url.searchParams.get("tailLines");
      const timestamps = url.searchParams.get("timestamps") === "true";
      const abort = new AbortController();
      req.on("close", () => abort.abort());
      res.writeHead(200, { "content-type": "text/plain" });
      for await (const line of this.client.machine.logs(id.machine(machine.id), {
        follow,
        ...(tailLines ? { tail: Number(tailLines) } : {}),
        signal: abort.signal,
      })) {
        res.write(`${timestamps ? `${line.at.toISOString()} ` : ""}${line.line}\n`);
      }
      res.end();
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (failed(error, "conflict")) {
        // Virtax serves a machine's logs only while it runs; a finished pod's VM has stopped.
        res.writeHead(400, { "content-type": "text/plain" }).end(
          "the pod's VM has stopped, and Virtax keeps a VM's logs only while it runs\n",
        );
        return;
      }
      const code = (error as { code?: number }).code === 404 ? 404 : 500;
      res.writeHead(code, { "content-type": "text/plain" }).end(`${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
