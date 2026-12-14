const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const { readFile, writeFile, mkdir, readdir } = require("node:fs/promises");
const { resolve } = require("node:path");
const workspace = resolve(process.env.AGENT_WORKSPACE || process.cwd());
const maxFileBytes = Number(process.env.AGENT_MAX_FILE_BYTES || 5242880);
const browserState = { url: "about:blank", fields: {}, downloads: [] };
const frame = (value) => `${JSON.stringify(value)}\n`;
const safePath = (input) => { if (!input || input.includes("\0")) throw new Error("Invalid worker path."); const candidate = resolve(workspace, input); if (candidate !== workspace && !candidate.startsWith(`${workspace}/`)) throw new Error("Worker path escapes its workspace."); return candidate; };
async function execute(request) {
  switch (request.operation) {
    case "echo": return request.input;
    case "sleep": { const ms = Number(request.input.ms || 0); if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw new Error("Sleep duration is outside the allowed range."); await new Promise((r) => setTimeout(r, ms)); return { sleptMs: ms }; }
    case "crash": process.exit(1);
    case "filesystem.read": { const data = await readFile(safePath(String(request.input.path || ""))); if (data.byteLength > maxFileBytes) throw new Error("File exceeds the worker size limit."); return data.toString("utf8"); }
    case "filesystem.write": { const path = safePath(String(request.input.path || "")); const content = String(request.input.content || ""); if (Buffer.byteLength(content) > maxFileBytes) throw new Error("File exceeds the worker size limit."); await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 }); await writeFile(path, content, { encoding: "utf8", mode: 0o600 }); return { path: String(request.input.path), bytes: Buffer.byteLength(content) }; }
    case "filesystem.list": return (await readdir(safePath(String(request.input.path || ".")), { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" }));
    case "browser.navigate": browserState.url = String(request.input.url || ""); return { url: browserState.url, title: browserState.url };
    case "browser.inspect": return { url: browserState.url, title: browserState.url, fields: { ...browserState.fields } };
    case "browser.screenshot": return { format: "placeholder", url: browserState.url, capturedAt: new Date().toISOString() };
    case "browser.form": { const fields = request.input.fields; if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Form fields must be an object."); browserState.fields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])); return { submitted: false, fields: { ...browserState.fields }, note: "Form values staged in the isolated browser session." }; }
    case "browser.download": { const url = String(request.input.url || ""); browserState.downloads.push(url); return { url, downloaded: false, note: "Network download is disabled in the reference worker." }; }
  }
}
const lines = createInterface({ input: process.stdin });
process.stdout.write(frame({ type: "ready", workerId: randomUUID() }));
lines.on("line", async (line) => { let request; try { request = JSON.parse(line); const output = await execute(request); process.stdout.write(frame({ type: "result", id: request.id, output })); } catch (error) { process.stdout.write(frame({ type: "error", id: request?.id || "00000000-0000-0000-0000-000000000000", code: "WORKER_OPERATION_FAILED", message: error instanceof Error ? error.message.slice(0, 2000) : "Worker operation failed." })); } });
