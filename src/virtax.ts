import { connect, type Client } from "virtax";

export interface VirtaxConnection {
  readonly endpoint: string;
  readonly client: Client;
  readonly close: () => Promise<void>;
}

/**
 * Connects to a live Virtax cluster (`VIRTAX_API` + `VIRTAX_API_KEY` or explicit flags).
 */
export async function openVirtax(options: {
  endpoint?: string;
  apiKey?: string;
}): Promise<VirtaxConnection> {
  const endpoint = options.endpoint ?? process.env["VIRTAX_API"];
  if (!endpoint) {
    throw new Error(
      "Missing Virtax API endpoint. Set VIRTAX_API (e.g. https://api.example.com) or pass --api.",
    );
  }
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
