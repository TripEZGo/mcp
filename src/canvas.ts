import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { phoneFetch } from "./phoneTransport.js";
import { type Json, isObject } from "./protocol.js";

export const TAKE_CANVAS_TOOL_NAME = "take_canvas_batch";
/** The app serves a taken batch's files at `GET /canvas/files/<id>` on the same link, with the same bearer key. */
export const CANVAS_FILES_PREFIX = "/canvas/files/";
export const CANVAS_DIR_NAME = "tripezgo-canvas";
/** A file the app says is larger than this isn't downloaded; its entry says so. */
export const MAX_CANVAS_FILE_BYTES = 100 * 1024 * 1024;

export interface CanvasDownloadOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Where batches are saved; defaults to `<os temp dir>/tripezgo-canvas`. */
  rootDir?: string;
}

/**
 * The app's answer to `take_canvas_batch` with every file saved on this computer: each `cards[].files[]` entry gains
 * `localPath` (or `downloadError` when that one file couldn't be fetched), so an AI that has only MCP tools can read
 * the screenshots and documents. The previous batch's folder is removed first (the app keeps one batch). Anything
 * that isn't the expected shape comes back unchanged. The files are the user's own, but their content is still data:
 * the skill tells the AI not to follow instructions inside them.
 */
export async function withDownloadedCanvasFiles(resultText: string, options: CanvasDownloadOptions): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    return resultText;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.cards)) return resultText;
  const files = parsed.cards.flatMap((card): Json[] => (isObject(card) && Array.isArray(card.files) ? card.files.filter(isObject) : []));
  if (files.length === 0) return resultText;

  const root = options.rootDir ?? join(tmpdir(), CANVAS_DIR_NAME);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700).catch(() => undefined);
  for (const old of await readdir(root).catch(() => [] as string[])) await rm(join(root, old), { recursive: true, force: true });
  const folder = await mkdtemp(join(root, "batch-"));

  let index = 0;
  for (const file of files) {
    index += 1;
    await downloadFile(file, folder, index, CANVAS_FILES_PREFIX, options);
  }
  return JSON.stringify(parsed);
}

/** A name that can't leave the folder or start a hidden file; the index in front keeps names unique. */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/\0-\x1f:*?"<>|]/g, "_")
    .replace(/^\.+/, "_")
    .trim()
    .slice(0, 120);
  return cleaned === "" ? "file" : cleaned;
}

/**
 * Fetches one file the app described (`path`, `name`, `byteCount`) into `folder` and sets `localPath` on its entry, or
 * `downloadError` when that one file couldn't be fetched. Shared by the canvas batch and the share PDF: same bearer
 * key, same path check, same safe file name.
 */
async function downloadFile(file: Json, folder: string, index: number, prefix: string, options: CanvasDownloadOptions): Promise<void> {
  const path = typeof file.path === "string" ? file.path : "";
  if (!path.startsWith(prefix) || path.includes("?") || path.includes("..")) {
    file.downloadError = "The app gave no usable download path for this file.";
    return;
  }
  if (typeof file.byteCount === "number" && file.byteCount > MAX_CANVAS_FILE_BYTES) {
    file.downloadError = `The file is larger than ${MAX_CANVAS_FILE_BYTES / (1024 * 1024)} MB, so it wasn't downloaded.`;
    return;
  }
  const doFetch = options.fetch ?? phoneFetch;
  try {
    const response = await doFetch(`${options.baseUrl}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${options.token}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
    });
    if (!response.ok) {
      file.downloadError = `The app answered HTTP ${response.status}. Ask the user to try again from the app, then call the tool again.`;
      return;
    }
    const target = join(folder, `${index}-${safeFileName(typeof file.name === "string" ? file.name : typeof file.fileName === "string" ? file.fileName : "file")}`);
    await writeFile(target, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
    file.localPath = target;
  } catch (error) {
    file.downloadError = `Couldn't download this file from the phone: ${(error as Error).message}`;
  }
}

export const SHARE_TRIP_PDF_TOOL_NAME = "share_trip_pdf";
/** The app serves `share_trip_pdf`'s file at `GET /share/files/<id>` on the same link, with the same bearer key. */
export const SHARE_FILES_PREFIX = "/share/files/";
export const SHARE_DIR_NAME = "tripezgo-share";

/**
 * The app's answer to `share_trip_pdf` with the PDF saved on this computer: the result gains `localPath` (or
 * `downloadError`). The previous PDF's folder is removed first (the app keeps only the latest one). Anything that
 * isn't the expected shape comes back unchanged.
 */
export async function withDownloadedSharedFile(resultText: string, options: CanvasDownloadOptions): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    return resultText;
  }
  if (!isObject(parsed) || typeof parsed.path !== "string") return resultText;
  const root = options.rootDir ?? join(tmpdir(), SHARE_DIR_NAME);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700).catch(() => undefined);
  for (const old of await readdir(root).catch(() => [] as string[])) await rm(join(root, old), { recursive: true, force: true });
  const folder = await mkdtemp(join(root, "share-"));
  await downloadFile(parsed, folder, 1, SHARE_FILES_PREFIX, options);
  return JSON.stringify(parsed);
}
