import { connect, type Client } from "virtax";

export interface VirtaxConnection {
  readonly endpoint: string;
  readonly client: Client;
  readonly close: () => Promise<void>;
}

export const DEFAULT_VIRTAX_API = "172.31.255.251";

/**
 * Connects to a live Virtax cluster (`VIRTAX_API` + `VIRTAX_API_KEY`, explicit flags,
 * or default single-node control address `172.31.255.251`, API port `7400`).
 */
export async function openVirtax(options: {
  endpoint?: string;
  apiKey?: string;
} = {}): Promise<VirtaxConnection> {
  const endpoint = options.endpoint ?? process.env["VIRTAX_API"] ?? DEFAULT_VIRTAX_API;
  const apiKey = options.apiKey ?? process.env["VIRTAX_API_KEY"];
  const client = await connect({
    endpoint,
    ...(apiKey ? { apiKey } : {}),
  });
  return {
    endpoint,
    client,
    close: () => client.close(),
  };
}
