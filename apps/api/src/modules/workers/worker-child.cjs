const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const { constants } = require("node:fs");
const { open, readFile, realpath, readdir, stat } = require("node:fs/promises");
const { resolve, sep } = require("node:path");
const configuredWorkspace = process.env.AGENT_WORKSPACE || "";
const maxFileBytes = Number(process.env.AGENT_MAX_FILE_BYTES || 5242880);
const browserState = { url: "about:blank", fields: {}, downloads: [] };
const frame = (value) => `${JSON.stringify(value)}\n`;
const inside = (base, candidate) => candidate === base || candidate.startsWith(`${base}${sep}`);
async function workspaceRoot() {
  if (!configuredWorkspace || !configuredWorkspace.startsWith(sep)) throw new Error("Filesystem worker has no server-assigned workspace.");
  const root = await realpath(configuredWorkspace);
  if (root !== resolve(configuredWorkspace)) throw new Error("Assigned workspace path is not canonical.");
  return root;
}
async function safeExisting(input) {
  const root = await workspaceRoot();
  if (!input || input.includes("\0")) throw new Error("Invalid worker path.");
  const candidate = resolve(root, input);
  if (!inside(root, candidate)) throw new Error("Worker path escapes its workspace.");
  const actual = await realpath(candidate);
  if (!inside(root, actual)) throw new Error("Worker path resolves outside its workspace.");
  return { root, actual };
}
async function safeWrite(input, content) {
  const root = await workspaceRoot();
  if (!input || input.includes("\0")) throw new Error("Invalid worker path.");
  const candidate = resolve(root, input);
  if (!inside(root, candidate)) throw new Error("Worker path escapes its workspace.");
  const parent = resolve(candidate, "..");
  const parentReal = await realpath(parent);
  if (!inside(root, parentReal)) throw new Error("Worker parent resolves outside its workspace.");
  if (Buffer.byteLength(content) > maxFileBytes) throw new Error("File exceeds the worker size limit.");
  const handle = await open(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0), 0o600);
  try { await handle.writeFile(content, "utf8"); } finally { await handle.close(); }
  return { path: input, bytes: Buffer.byteLength(content) };
}
async function execute(request) {
  switch (request.operation) {
    case "echo": return request.input;
    case "sleep": { const ms = Number(request.input.ms || 0); if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw new Error("Sleep duration is outside the allowed range."); await new Promise((r) => setTimeout(r, ms)); return { sleptMs: ms }; }
    case "crash": process.exit(1);
    case "filesystem.read": { const { actual } = await safeExisting(String(request.input.path || "")); const data = await readFile(actual); if (data.byteLength > maxFileBytes) throw new Error("File exceeds the worker size limit."); const info = await stat(actual); if (!info.isFile()) throw new Error("Only regular files may be read."); return data.toString("utf8"); }
    case "filesystem.write": return safeWrite(String(request.input.path || ""), String(request.input.content || ""));
    case "filesystem.list": { const { actual } = await safeExisting(String(request.input.path || ".")); return (await readdir(actual, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" })); }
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
