import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { WorkerRequestSchema, encodeFrame, type WorkerRequest } from "./protocol.js";

const workspace = resolve(process.env.AGENT_WORKSPACE ?? process.cwd());
const maxFileBytes = Number(process.env.AGENT_MAX_FILE_BYTES ?? 5 * 1024 * 1024);
const browserState = { url: "about:blank", fields: {} as Record<string, string>, downloads: [] as string[] };

async function execute(request: WorkerRequest): Promise<unknown> {
  switch (request.operation) {
    case "echo": return request.input;
    case "sleep": {
      const ms = Number(request.input.ms ?? 0);
      if (!Number.isInteger(ms) || ms < 0 || ms > 60_000) throw new Error("Sleep duration is outside the allowed range.");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
      return { sleptMs: ms };
    }
    case "crash": process.exit(1);
    case "filesystem.read": { const data = await readFile(safePath(String(request.input.path ?? ""))); if (data.byteLength > maxFileBytes) throw new Error("File exceeds the worker size limit."); return data.toString("utf8"); }
    case "filesystem.write": {
      const path = safePath(String(request.input.path ?? ""));
      const content = String(request.input.content ?? "");
      if (Buffer.byteLength(content) > maxFileBytes) throw new Error("File exceeds the worker size limit.");
      await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
      await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
      return { path: String(request.input.path), bytes: Buffer.byteLength(content) };
    }
    case "filesystem.list": {
      const path = safePath(String(request.input.path ?? "."));
      return readdir(path, { withFileTypes: true }).then((entries) => entries.map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" })));
    }
    case "browser.navigate": browserState.url = String(request.input.url ?? ""); return { url: browserState.url, title: browserState.url };
    case "browser.inspect": return { url: browserState.url, title: browserState.url, fields: { ...browserState.fields } };
    case "browser.screenshot": return { format: "placeholder", url: browserState.url, capturedAt: new Date().toISOString() };
    case "browser.form": {
      const fields = request.input.fields;
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Form fields must be an object.");
      browserState.fields = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)]));
      return { submitted: false, fields: { ...browserState.fields }, note: "Form values staged in the isolated browser session." };
    }
    case "browser.download": {
      const url = String(request.input.url ?? "");
      browserState.downloads.push(url);
      return { url, downloaded: false, note: "Network download is disabled in the reference worker." };
    }
  }
}

function safePath(input: string): string {
  if (!input || input.includes("\0")) throw new Error("Invalid worker path.");
  const candidate = resolve(workspace, input);
  if (candidate !== workspace && !candidate.startsWith(`${workspace}/`)) throw new Error("Worker path escapes its workspace.");
  return candidate;
}

const lines = createInterface({ input: process.stdin });
process.stdout.write(encodeFrame({ type: "ready", workerId: randomUUID() }));
lines.on("line", async (line) => {
  try {
    const request = WorkerRequestSchema.parse(JSON.parse(line));
    const output = await execute(request);
    process.stdout.write(encodeFrame({ type: "result", id: request.id, output }));
  } catch (error) {
    const id = (() => { try { return WorkerRequestSchema.parse(JSON.parse(line)).id; } catch { return "00000000-0000-0000-0000-000000000000"; } })();
    process.stdout.write(encodeFrame({ type: "error", id, code: "WORKER_OPERATION_FAILED", message: error instanceof Error ? error.message.slice(0, 2_000) : "Worker operation failed." }));
  }
});
