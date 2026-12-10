import { createServer as createPlainServer, type IncomingHttpHeaders } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { networkInterfaces } from "node:os";
import { assertPrivateAddress } from "../src/config.js";
import { PSK_CIPHER, PSK_IDENTITY, derivePsk } from "../src/phoneTransport.js";

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** What the TLS handshake negotiated. */
  tls: { protocol: string | null; cipher: string };
}

export interface FakeReply {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/** May return a promise to hold the HTTP answer back (a request the app keeps pending, like a delete's countdown). */
export type FakeHandler = (request: RecordedRequest) => FakeReply | Promise<FakeReply>;

/**
 * A stand-in for the iPhone app's listener: HTTP over TLS 1.2 + PSK (derived from `key`, like the app), records every
 * request and answers with `handler`.
 */
export class FakeApp {
  readonly requests: RecordedRequest[] = [];
  handler: FakeHandler = () => ({ status: 500, body: "no handler" });
  private server: Server | undefined;

  constructor(readonly key: string) {}

  async start(host = "127.0.0.1"): Promise<string> {
    this.server = createServer(
      {
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers: PSK_CIPHER,
        pskCallback: (_socket, identity) => (identity === PSK_IDENTITY ? derivePsk(this.key) : null),
      },
      (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", async () => {
        const url = new URL(req.url ?? "/", "http://fake");
        const recorded: RecordedRequest = {
          method: req.method ?? "",
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body: Buffer.concat(chunks),
          tls: { protocol: (req.socket as TLSSocket).getProtocol(), cipher: (req.socket as TLSSocket).getCipher().name },
        };
        this.requests.push(recorded);
        const reply = await this.handler(recorded);
        res.writeHead(reply.status, reply.headers ?? {});
        res.end(reply.body ?? "");
      });
      },
    );
    await new Promise<void>((resolve) => this.server!.listen(0, host, resolve));
    const { port } = this.server.address() as AddressInfo;
    return `http://${host}:${port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}

/**
 * This machine's own address on a private network, or undefined. `connect` refuses loopback, so a test that goes
 * through the real CLI needs the fake app on an address the bridge accepts.
 */
export function privateLanIPv4(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      try {
        assertPrivateAddress(entry.address);
        return entry.address;
      } catch {
        // not a private address
      }
    }
  }
  return undefined;
}

export const json = (status: number, value: unknown, headers: Record<string, string> = {}): FakeReply => ({
  status,
  headers: { "Content-Type": "application/json", ...headers },
  body: typeof value === "string" ? value : JSON.stringify(value),
});

/** An address nothing listens on. */
export async function closedPortUrl(): Promise<string> {
  const server = createPlainServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
