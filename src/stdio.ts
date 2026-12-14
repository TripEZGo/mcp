import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Bridge } from "./bridge.js";

/**
 * Newline-delimited JSON-RPC on `input` → bridge → `output`, one message per line.
 *
 * An `initialize` line is finished before any line after it is handed to the bridge, so the session id and protocol
 * version it brings are in place for them. Every other line is handled on its own, without waiting for the ones
 * before it: a request the app keeps pending (a delete waiting out its countdown) must not hold back the next one,
 * or the app never sees the requests it merges into one batch. Replies are written whole as each finishes, so their
 * order can differ from the requests' (JSON-RPC pairs them by id). Resolves once `input` ends and every line has
 * been answered.
 */
export async function runStdio(input: Readable, output: Writable, bridge: Pick<Bridge, "handle">): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  /** Settles when the latest `initialize` has been answered; every later line starts after it. */
  let ready: Promise<void> = Promise.resolve();
  const tasks: Promise<void>[] = [];
  let failure: { error: unknown } | undefined;

  const answer = async (line: string): Promise<void> => {
    try {
      const replies = await bridge.handle(line);
      for (const reply of replies) output.write(`${reply}\n`);
    } catch (error) {
      failure ??= { error };
    }
  };

  for await (const line of lines) {
    // `answer` never rejects, so a failed line cannot stop the ones after it.
    const task = ready.then(() => answer(line));
    if (isInitialize(line)) ready = task;
    tasks.push(task);
  }
  await Promise.all(tasks);
  if (failure) throw failure.error;
}

function isInitialize(line: string): boolean {
  if (!line.includes('"initialize"')) return false;
  try {
    const message: unknown = JSON.parse(line);
    return typeof message === "object" && message !== null && (message as { method?: unknown }).method === "initialize";
  } catch {
    return false;
  }
}
