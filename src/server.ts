import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import type { VKubeEngine } from "./cluster.js";
import type { StateSnapshot } from "./types.js";

/** Never expose raw k3s cluster join tokens over HTTP/SSE. */
function publicState(state: StateSnapshot): StateSnapshot {
  return {
    ...state,
    clusters: state.clusters.map((c) => ({ ...c, k3sToken: "" })),
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export async function startServer(options: {
  engine: VKubeEngine;
  port: number;
  host?: string;
  staticDir: string;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const { engine, port, staticDir } = options;
  const host = options.host ?? "127.0.0.1";
  const resolvedStatic = resolve(staticDir);
  const sseClients = new Set<ServerResponse>();

  const broadcast = async (): Promise<void> => {
    if (sseClients.size === 0) return;
    try {
      const payload = `data: ${JSON.stringify(publicState(await engine.getState()))}\n\n`;
      for (const client of sseClients) {
        client.write(payload);
      }
    } catch {
      // Keep stream alive across transient errors.
    }
  };

  const ticker = setInterval(() => void broadcast(), 2500);
  ticker.unref();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${port}`}`);
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (path === "/api/stream" && method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        sseClients.add(res);
        res.write(`data: ${JSON.stringify(publicState(await engine.getState()))}\n\n`);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (path === "/api/state" && method === "GET") {
        sendJson(res, 200, publicState(await engine.getState()));
        return;
      }

      if (path === "/api/clusters" && method === "POST") {
        const body = await readJson(req);
        const name = asString(body["name"]);
        if (!name) return sendJson(res, 400, { error: "name is required" });
        const created = await engine.createCluster({
          name,
          ...(asNumber(body["nodes"]) !== undefined ? { nodes: asNumber(body["nodes"]) } : {}),
          ...(asNumber(body["cpus"]) !== undefined ? { cpus: asNumber(body["cpus"]) } : {}),
          ...(asNumber(body["memoryGiB"]) !== undefined
            ? { memoryGiB: asNumber(body["memoryGiB"]) }
            : {}),
          ...(asString(body["image"]) ? { image: asString(body["image"]) } : {}),
        });
        void broadcast();
        sendJson(res, 201, created);
        return;
      }

      const match = path.match(/^\/api\/clusters\/([a-z0-9-]+)\/(save|fork|rollback|sleep|wake|break|destroy)$/);
      if (match && method === "POST") {
        const clusterName = match[1]!;
        const action = match[2]!;
        const body = await readJson(req);

        let result: unknown = { ok: true };
        if (action === "save") {
          const snapName = asString(body["name"]);
          if (!snapName) return sendJson(res, 400, { error: "snapshot name is required" });
          result = await engine.saveCluster({
            cluster: clusterName,
            name: snapName,
            ...(asString(body["note"]) ? { note: asString(body["note"]) } : {}),
            pin: Boolean(body["pin"]),
          });
        } else if (action === "fork") {
          const forkName = asString(body["name"]);
          if (!forkName) return sendJson(res, 400, { error: "fork name is required" });
          result = await engine.forkCluster({
            source: clusterName,
            name: forkName,
            ...(asString(body["from"]) ? { fromSnapshot: asString(body["from"]) } : {}),
          });
        } else if (action === "rollback") {
          const to = asString(body["to"]);
          if (!to) return sendJson(res, 400, { error: "target snapshot 'to' is required" });
          result = await engine.rollbackCluster({ cluster: clusterName, toSnapshot: to });
        } else if (action === "sleep") {
          result = await engine.sleepCluster(clusterName);
        } else if (action === "wake") {
          result = await engine.wakeCluster(clusterName);
        } else if (action === "break") {
          result = await engine.breakCluster(clusterName);
        } else if (action === "destroy") {
          await engine.destroyCluster(clusterName);
          result = { destroyed: clusterName };
        }

        void broadcast();
        sendJson(res, 200, result);
        return;
      }

      // Static file serving for built vxtop dashboard.
      const safePath = normalize(path === "/" ? "/index.html" : path).replace(/^(\.\.[/\\])+/, "");
      let filePath = join(resolvedStatic, safePath);
      try {
        const info = await stat(filePath);
        if (info.isDirectory()) filePath = join(filePath, "index.html");
      } catch {
        filePath = join(resolvedStatic, "index.html");
      }

      try {
        const data = await readFile(filePath);
        res.writeHead(200, {
          "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
        });
        res.end(data);
      } catch {
        sendJson(res, 404, {
          error: "vxtop UI not built yet. Run `npm run build` first.",
        });
      }
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  await new Promise<void>((ok) => server.listen(port, host, ok));
  const url = `http://${host}:${port}`;

  return {
    url,
    close: () =>
      new Promise<void>((ok, fail) => {
        clearInterval(ticker);
        for (const c of sseClients) c.end();
        sseClients.clear();
        server.close((err) => (err ? fail(err) : ok()));
      }),
  };
}
