import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeFileName } from "../src/canvas.js";
import { SessionBridge } from "../src/session.js";
import { FakeApp, json, type RecordedRequest } from "./fakeApp.js";

const TOKEN = "tok-canvas";
const GUIDE = { topics: [], full: () => "", topic: () => undefined };
const SHOT = "11111111-1111-1111-1111-111111111111";
const DOC = "22222222-2222-2222-2222-222222222222";

const BATCH = {
  tripId: "T-1",
  cards: [
    {
      cardId: "C-1",
      kind: "screenshot",
      note: null,
      files: [{ name: "booking.png", mimeType: "image/png", byteCount: 3, path: `/canvas/files/${SHOT}` }],
    },
    {
      cardId: "C-2",
      kind: "file",
      note: "hotel",
      files: [{ name: "../../.ssh/evil.pdf", mimeType: "application/pdf", byteCount: 2, path: `/canvas/files/${DOC}` }],
    },
  ],
  alreadyStamped: [],
};

function call(name: string) {
  return JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {} } });
}

function appHandler(takeText: string, files: Record<string, Buffer | number>) {
  return (req: RecordedRequest) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return { status: 401 };
    if (req.method === "GET" && req.path.startsWith("/canvas/files/")) {
      const file = files[req.path.slice("/canvas/files/".length)];
      if (typeof file === "number") return { status: file };
      return file ? { status: 200, headers: { "Content-Type": "application/octet-stream" }, body: file.toString("latin1") } : { status: 404 };
    }
    const msg = JSON.parse(req.body.toString());
    if (!("id" in msg)) return { status: 202 };
    if (msg.method === "tools/call") {
      return json(200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: takeText }] } });
    }
    return json(200, { jsonrpc: "2.0", id: msg.id, result: msg.method === "initialize" ? { protocolVersion: "2025-06-18", serverInfo: { version: "1.11.0" } } : {} });
  };
}

describe("take_canvas_batch through the bridge", () => {
  let app: FakeApp;
  let canvasDir: string;
  let bridge: SessionBridge;
  let baseUrl: string;

  async function connect(takeText: string, files: Record<string, Buffer | number>) {
    app.handler = appHandler(takeText, files);
    await bridge.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "gemini", version: "1" } } }));
    await bridge.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "connect", arguments: { address: baseUrl, token: TOKEN } } }));
  }

  async function take() {
    const lines = await bridge.handle(call("take_canvas_batch"));
    expect(lines).toHaveLength(1);
    const reply = JSON.parse(lines[0]);
    return { reply, batch: JSON.parse(reply.result.content[0].text) };
  }

  beforeEach(async () => {
    app = new FakeApp(TOKEN);
    baseUrl = await app.start();
    canvasDir = await mkdtemp(join(tmpdir(), "tripezgo-canvas-test-"));
    bridge = new SessionBridge({ appTools: [], guide: GUIDE, version: "0.5.0", allowLoopback: true, canvasDir });
  });

  afterEach(async () => {
    await app.stop();
    await rm(canvasDir, { recursive: true, force: true });
  });

  it("downloads each file with the connection's bearer key and adds its localPath", async () => {
    await connect(JSON.stringify(BATCH), { [SHOT]: Buffer.from([1, 2, 3]), [DOC]: Buffer.from([9, 8]) });

    const { batch } = await take();

    const shot = batch.cards[0].files[0];
    expect(shot.localPath.startsWith(canvasDir)).toBe(true);
    expect([...(await readFile(shot.localPath))]).toEqual([1, 2, 3]);
    expect(shot.path).toBe(`/canvas/files/${SHOT}`);
    const downloads = app.requests.filter((r) => r.method === "GET");
    expect(downloads.map((r) => r.path)).toEqual([`/canvas/files/${SHOT}`, `/canvas/files/${DOC}`]);
    expect(downloads.every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect((await stat(dirname(shot.localPath))).mode & 0o077).toBe(0);
  });

  it("keeps a file name from leaving its folder or starting a hidden file", async () => {
    await connect(JSON.stringify(BATCH), { [SHOT]: Buffer.from([1]), [DOC]: Buffer.from([2]) });

    const { batch } = await take();

    const evil = batch.cards[1].files[0].localPath as string;
    expect(dirname(evil)).toBe(dirname(batch.cards[0].files[0].localPath));
    expect(basename(evil).startsWith(".")).toBe(false);
    expect(basename(evil)).not.toContain("/");
    expect(safeFileName("...")).toBe("_");
    expect(safeFileName("")).toBe("file");
  });

  it("says why one file wasn't downloaded and still delivers the others", async () => {
    await connect(JSON.stringify(BATCH), { [SHOT]: Buffer.from([1]), [DOC]: 404 });

    const { batch } = await take();

    expect(batch.cards[0].files[0].localPath).toBeTypeOf("string");
    expect(batch.cards[1].files[0].localPath).toBeUndefined();
    expect(batch.cards[1].files[0].downloadError).toMatch(/HTTP 404/);
  });

  it("refuses a download path outside /canvas/files/ without calling the phone", async () => {
    const bad = { ...BATCH, cards: [{ cardId: "C", kind: "file", files: [{ name: "x", path: "/upload?x=1", byteCount: 1 }] }] };
    await connect(JSON.stringify(bad), {});

    const { batch } = await take();

    expect(batch.cards[0].files[0].downloadError).toBeTypeOf("string");
    expect(app.requests.filter((r) => r.method === "GET")).toEqual([]);
  });

  it("replaces the previous batch's files when the next one is taken", async () => {
    await connect(JSON.stringify(BATCH), { [SHOT]: Buffer.from([1]), [DOC]: Buffer.from([2]) });
    const first = (await take()).batch.cards[0].files[0].localPath as string;
    const second = (await take()).batch.cards[0].files[0].localPath as string;

    expect(first).not.toBe(second);
    await expect(stat(first)).rejects.toThrow();
    expect((await readdir(canvasDir)).length).toBe(1);
  });

  it("passes an error answer, or one that isn't a batch, through unchanged", async () => {
    await connect("No batch is waiting: it was already taken.", {});

    const { reply } = { reply: JSON.parse((await bridge.handle(call("take_canvas_batch")))[0]) };

    expect(reply.result.content[0].text).toBe("No batch is waiting: it was already taken.");
    expect(await readdir(canvasDir)).toEqual([]);
  });
});

describe("share_trip_pdf through the bridge", () => {
  const PDF = "33333333-3333-3333-3333-333333333333";
  const RESULT = { fileName: "Tokyo.pdf", mimeType: "application/pdf", byteCount: 4, path: `/share/files/${PDF}`, message: "Use Share for images." };
  let app: FakeApp;
  let shareDir: string;
  let bridge: SessionBridge;

  async function connect(resultText: string, files: Record<string, Buffer | number>) {
    app = new FakeApp(TOKEN);
    const baseUrl = await app.start();
    app.handler = (req: RecordedRequest) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return { status: 401 };
      if (req.method === "GET" && req.path.startsWith("/share/files/")) {
        const file = files[req.path.slice("/share/files/".length)];
        if (typeof file === "number") return { status: file };
        return file ? { status: 200, headers: { "Content-Type": "application/pdf" }, body: file.toString("latin1") } : { status: 404 };
      }
      const msg = JSON.parse(req.body.toString());
      if (!("id" in msg)) return { status: 202 };
      if (msg.method === "tools/call") return json(200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: resultText }] } });
      return json(200, { jsonrpc: "2.0", id: msg.id, result: msg.method === "initialize" ? { protocolVersion: "2025-06-18", serverInfo: { version: "1.11.0" } } : {} });
    };
    await bridge.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "gemini", version: "1" } } }));
    await bridge.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "connect", arguments: { address: baseUrl, token: TOKEN } } }));
  }

  async function share() {
    const reply = JSON.parse((await bridge.handle(call("share_trip_pdf")))[0]);
    return JSON.parse(reply.result.content[0].text);
  }

  beforeEach(async () => {
    shareDir = await mkdtemp(join(tmpdir(), "tripezgo-share-test-"));
    bridge = new SessionBridge({ appTools: [], guide: GUIDE, version: "0.5.0", allowLoopback: true, shareDir });
  });

  afterEach(async () => {
    await app.stop();
    await rm(shareDir, { recursive: true, force: true });
  });

  it("downloads the PDF with the bearer key and adds its localPath", async () => {
    await connect(JSON.stringify(RESULT), { [PDF]: Buffer.from([37, 80, 68, 70]) });

    const result = await share();

    expect(result.localPath.startsWith(shareDir)).toBe(true);
    expect(basename(result.localPath)).toBe("1-Tokyo.pdf");
    expect([...(await readFile(result.localPath))]).toEqual([37, 80, 68, 70]);
    expect(result.message).toBe(RESULT.message);
    const downloads = app.requests.filter((r) => r.method === "GET");
    expect(downloads.map((r) => r.path)).toEqual([`/share/files/${PDF}`]);
    expect(downloads[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect((await stat(dirname(result.localPath))).mode & 0o077).toBe(0);
  });

  it("replaces the previous PDF and says why a failed download failed", async () => {
    await connect(JSON.stringify(RESULT), { [PDF]: Buffer.from([1]) });
    const first = (await share()).localPath as string;
    const second = (await share()).localPath as string;
    expect(first).not.toBe(second);
    await expect(stat(first)).rejects.toThrow();

    await app.stop();
    await connect(JSON.stringify(RESULT), { [PDF]: 404 });
    const failed = await share();
    expect(failed.localPath).toBeUndefined();
    expect(failed.downloadError).toMatch(/HTTP 404/);
  });

  it("refuses a path outside /share/files/ without calling the phone, and passes plain text through", async () => {
    await connect(JSON.stringify({ ...RESULT, path: "/canvas/files/x" }), {});
    expect((await share()).downloadError).toBeTypeOf("string");
    expect(app.requests.filter((r) => r.method === "GET")).toEqual([]);

    await app.stop();
    await connect("The phone could not make the PDF.", {});
    const reply = JSON.parse((await bridge.handle(call("share_trip_pdf")))[0]);
    expect(reply.result.content[0].text).toBe("The phone could not make the PDF.");
  });
});
