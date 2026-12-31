import type { IncomingMessage } from "node:http";
import type { Duplex as NodeDuplex } from "node:stream";
import transport from "spdy-transport";
import { id, type Client, type MachineId } from "virtax";

/**
 * `kubectl exec` and `kubectl attach`-style streams for pod VMs.
 *
 * The API server upgrades its request to the kubelet's /exec path to SPDY/3.1 and opens one
 * stream per channel (error, stdin, stdout, stderr, resize), as Kubernetes' remotecommand
 * protocol v4 says. vkubelet answers each, runs the command in the pod's VM through the
 * Virtax API (`machine.spawn`), pipes the channels, and reports the exit code on the error
 * stream as a Kubernetes Status.
 */

// Kubernetes' SPDY client (spdystream) opens streams with only its own headers, while
// spdy-transport insists on HTTP's `:method` and `:path`. Give streams without them defaults.
{
  const spdy = transport.protocol.spdy;
  const proto = Object.getPrototypeOf(spdy.parser.create({ isServer: true }));
  const parseKVs = proto.parseKVs;
  if (!proto.__vkubePatched) {
    proto.parseKVs = function (this: unknown, buffer: unknown, callback: (err: unknown, h?: Record<string, string>) => void) {
      parseKVs.call(this, buffer, (err: unknown, headers?: Record<string, string>) => {
        if (!err && headers && !headers[":status"]) {
          headers[":method"] ??= "POST";
          headers[":path"] ??= "/";
        }
        callback(err, headers);
      });
    };
    proto.__vkubePatched = true;
  }
}

const PROTOCOL = "v4.channel.k8s.io";

interface Channels {
  error?: any;
  stdin?: any;
  stdout?: any;
  stderr?: any;
  resize?: any;
}

function status(exit: { code: number } | { signal: string } | { taken: true }): string {
  if ("code" in exit && exit.code === 0) return JSON.stringify({ metadata: {}, status: "Success" });
  const code = "code" in exit ? exit.code : 137;
  return JSON.stringify({
    metadata: {},
    status: "Failure",
    message: `command terminated with non-zero exit code: ${code}`,
    reason: "NonZeroExitCode",
    details: { causes: [{ reason: "ExitCode", message: String(code) }] },
  });
}

/**
 * Handles an upgrade request for /exec/{namespace}/{pod}/{container}. `machineOf` finds the
 * pod's VM. Answers 4xx without upgrading when the request can't be served.
 */
export async function handleExec(
  client: Client,
  req: IncomingMessage,
  socket: NodeDuplex,
  head: Buffer,
  machineOf: (namespace: string, pod: string) => Promise<MachineId | undefined>,
  log: (line: string) => void,
): Promise<void> {
  const fail = (code: number, message: string) => {
    socket.end(`HTTP/1.1 ${code} ${message}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`);
  };
  const url = new URL(req.url ?? "/", "https://virtax");
  const m = /^\/(exec|attach)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!m) return fail(404, `vkubelet does not serve ${url.pathname}`);
  if (m[1] === "attach") return fail(501, "kubectl attach is not supported for pod VMs; use kubectl exec or kubectl logs -f");
  const offered = String(req.headers["x-stream-protocol-version"] ?? "").split(",").map((s) => s.trim());
  if (!offered.includes(PROTOCOL)) return fail(400, `vkubelet speaks ${PROTOCOL}; offered: ${offered.join(", ") || "none"}`);
  if (String(req.headers["upgrade"] ?? "").toLowerCase() !== "spdy/3.1") return fail(400, "expected an upgrade to SPDY/3.1");

  const [, , namespace, podName] = m.map(decodeURIComponent) as [string, string, string, string];
  const command = url.searchParams.getAll("command");
  if (command.length === 0) return fail(400, "no command");
  const want = {
    stdin: url.searchParams.get("input") === "1" || url.searchParams.get("stdin") === "1",
    stdout: url.searchParams.get("output") === "1" || url.searchParams.get("stdout") === "1",
    stderr: url.searchParams.get("error") === "1" || url.searchParams.get("stderr") === "1",
    tty: url.searchParams.get("tty") === "1",
  };
  const machine = await machineOf(namespace, podName);
  if (!machine) return fail(404, `pod ${namespace}/${podName} has no VM`);

  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: SPDY/3.1\r\nX-Stream-Protocol-Version: ${PROTOCOL}\r\n\r\n`,
  );
  if (head.length > 0) socket.unshift(head);
  const conn = transport.connection.create(socket, { protocol: "spdy", isServer: true });
  conn.start(3.1);

  const channels: Channels = {};
  const expected = (["error", "stdin", "stdout", "stderr", "resize"] as const).filter((c) =>
    c === "error" ? true : c === "resize" ? want.tty : c === "stderr" ? want.stderr && !want.tty : want[c],
  );
  const ready = new Promise<void>((done) => {
    const timer = setTimeout(done, 5_000);
    conn.on("stream", (stream: any) => {
      stream.respond(200, {});
      const type = String(stream.headers?.["streamtype"] ?? "") as keyof Channels;
      if (type) channels[type] = stream;
      if (expected.every((c) => channels[c])) {
        clearTimeout(timer);
        done();
      }
    });
  });
  conn.on("error", () => undefined);
  await ready;

  const closeAll = () => {
    for (const s of Object.values(channels)) {
      try {
        s.end();
      } catch {
        // Already closed.
      }
    }
    setTimeout(() => {
      try {
        conn.end();
      } catch {
        // Already gone.
      }
      socket.destroy();
    }, 200);
  };

  let proc: Awaited<ReturnType<Client["machine"]["spawn"]>>;
  try {
    proc = await client.machine.spawn(id.machine(machine), command, want.tty ? { terminal: { columns: 80, rows: 24 } } : {});
  } catch (error) {
    channels.error?.write(
      JSON.stringify({ metadata: {}, status: "Failure", message: error instanceof Error ? error.message : String(error), reason: "InternalError" }),
    );
    closeAll();
    return;
  }
  log(`exec ${namespace}/${podName}: ${command.join(" ")}${want.tty ? " (tty)" : ""}`);

  channels.stdin?.on("data", (b: Buffer) => void proc.write(new Uint8Array(b)).catch(() => undefined));
  channels.stdin?.on("end", () => void proc.end().catch(() => undefined));
  let pending = "";
  channels.resize?.on("data", (b: Buffer) => {
    pending += b.toString();
    for (;;) {
      const end = pending.indexOf("}");
      if (end < 0) break;
      try {
        const size = JSON.parse(pending.slice(0, end + 1)) as { Width: number; Height: number };
        void proc.resize({ columns: size.Width, rows: size.Height }).catch(() => undefined);
      } catch {
        // Not a size; skip it.
      }
      pending = pending.slice(end + 1);
    }
  });

  const pump = async (from: AsyncIterable<Uint8Array>, to: any) => {
    try {
      for await (const chunk of from) to?.write(Buffer.from(chunk));
    } catch {
      // The command or the connection ended.
    }
  };
  const outputs = Promise.all([pump(proc.output, channels.stdout), pump(proc.errors, channels.stderr ?? channels.stdout)]);
  const exit = await proc.exit;
  await Promise.race([outputs, new Promise((r) => setTimeout(r, 1000))]);
  channels.error?.write(status(exit));
  closeAll();
}
