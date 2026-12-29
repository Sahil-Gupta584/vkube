/**
 * Native Virtax host service for vkube.
 * Runs once on every worker and answers at a link-local address (e.g. 169.254.169.254).
 *
 * Register in `cluster.toml`:
 *
 *   [[cluster.host_services]]
 *   name = "vkube-host"
 *   at = "169.254.169.254"
 *   image = "ghcr.io/<you>/vkube-host:latest"
 *
 * Why it exists:
 * CoW RAM clones wake up with the parent's old `mch_...` ID in RAM.
 * Calling `GET /whois` lets a forked node discover its real identity on `after-start-from-point`.
 */
import { createServer } from "node:http";
import { hostServiceRuntime } from "virtax";

const runtime = await hostServiceRuntime();

const server = createServer(async (req, res) => {
  const caller = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  try {
    if (req.url === "/whois") {
      const machine = await runtime.whoIs(caller);
      if (!machine) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no machine at ${caller}` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: machine.id,
          name: machine.name,
          labels: machine.labels,
          ip: caller,
          phase: machine.phase,
        }),
      );
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ service: "vkube-host", ok: true }));
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
});

server.listen(80, runtime.listen, () => {
  console.log(`[vkube-host] listening on ${runtime.listen}:80`);
});
