import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.js";
import { runStdio } from "../src/stdio.js";
import { FakeApp, json } from "./fakeApp.js";

describe("runStdio", () => {
  let app: FakeApp;
  let baseUrl: string;

  beforeEach(async () => {
    app = new FakeApp("t");
    baseUrl = await app.start();
  });

  afterEach(async () => {
    await app.stop();
  });

  it("answers each stdin line on its own stdout line, in order, and skips notifications", async () => {
    app.handler = (req) => {
      const msg = JSON.parse(req.body.toString());
      if (!("id" in msg)) return { status: 202 };
      return json(200, { jsonrpc: "2.0", id: msg.id, result: { echo: msg.method } });
    };
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer) => (written += chunk.toString()));

    const done = runStdio(input, output, new Bridge({ baseUrl, token: "t" }));
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write("\n");
    input.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    input.end();
    await done;

    const lines = written.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: 1, result: { echo: "initialize" } },
      { jsonrpc: "2.0", id: 2, result: { echo: "ping" } },
    ]);
    expect(app.requests.map((r) => JSON.parse(r.body.toString()).method)).toEqual([
      "initialize",
      "notifications/initialized",
      "ping",
    ]);
  });

  it("answers a later request while an earlier one is still pending at the app", async () => {
    let releaseSlow!: () => void;
    const slowHeld = new Promise<void>((resolve) => (releaseSlow = resolve));
    app.handler = async (req) => {
      const msg = JSON.parse(req.body.toString());
      if (!("id" in msg)) return { status: 202 };
      if (msg.id === 2) await slowHeld;
      return json(200, { jsonrpc: "2.0", id: msg.id, result: { echo: msg.id } });
    };
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer) => (written += chunk.toString()));
    const ids = () => written.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).id);

    const done = runStdio(input, output, new Bridge({ baseUrl, token: "t" }));
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
    input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"delete_event","arguments":{}}}\n');
    input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"delete_event","arguments":{}}}\n');
    input.end();

    // 3 must be answered while 2 is still held back by the app.
    const deadline = Date.now() + 3000;
    while (!ids().includes(3) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(ids()).toEqual([1, 3]);

    releaseSlow();
    await done;
    expect(ids()).toEqual([1, 3, 2]);
  });

  it("finishes initialize, session id included, before it sends anything after it", async () => {
    app.handler = async (req) => {
      const msg = JSON.parse(req.body.toString());
      if (!("id" in msg)) return { status: 202 };
      if (msg.method === "initialize") {
        await new Promise((r) => setTimeout(r, 100));
        return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }, { "Mcp-Session-Id": "s-1" });
      }
      return json(200, { jsonrpc: "2.0", id: msg.id, result: {} });
    };
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();

    const done = runStdio(input, output, new Bridge({ baseUrl, token: "t" }));
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    input.end();
    await done;

    expect(app.requests.map((r) => JSON.parse(r.body.toString()).method)).toEqual(["initialize", "notifications/initialized", "ping"]);
    expect(app.requests[0].headers["mcp-session-id"]).toBeUndefined();
    expect(app.requests[1].headers["mcp-session-id"]).toBe("s-1");
    expect(app.requests[2].headers["mcp-session-id"]).toBe("s-1");
    expect(app.requests[2].headers["mcp-protocol-version"]).toBe("2025-06-18");
  });
});
