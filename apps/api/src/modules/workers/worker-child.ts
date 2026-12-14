// @ts-nocheck
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const { constants } = require("node:fs");
const { open, realpath, readdir } = require("node:fs/promises");
const { resolve, sep, posix } = require("node:path");
const configuredWorkspace = process.env.AGENT_WORKSPACE || "";
const maxFileBytes = Number(process.env.AGENT_MAX_FILE_BYTES || 5242880);
const browserState = { url: "about:blank", fields: {}, downloads: [] };
const frame = (value) => `${JSON.stringify(value)}\n`;
const noFollow = constants.O_NOFOLLOW || 0;
const directoryFlags = constants.O_RDONLY | (constants.O_DIRECTORY || 0) | noFollow;
const inside = (base, candidate) => candidate === base || candidate.startsWith(`${base}${sep}`);
function parts(input) { if (!input || input.includes("\0") || posix.isAbsolute(input)) throw new Error("Invalid worker path."); const values = input.split("/").filter(Boolean); if (values.some((part) => part === "." || part === "..")) throw new Error("Worker path escapes its workspace."); return values; }
async function rootHandle() { if (!configuredWorkspace || !configuredWorkspace.startsWith(sep)) throw new Error("Filesystem worker has no server-assigned workspace."); const canonical = resolve(configuredWorkspace); if (await realpath(canonical) !== canonical) throw new Error("Assigned workspace path is not canonical."); const handle = await open(canonical, directoryFlags); if (!(await handle.stat()).isDirectory()) { await handle.close(); throw new Error("Assigned workspace is not a directory."); } return handle; }
async function openParent(input) { const names = parts(input); const root = await rootHandle(); const handles = [root]; let current = root; for (const name of names.slice(0, -1)) { const next = await open(`/proc/self/fd/${current.fd}/${name}`, directoryFlags); if (!(await next.stat()).isDirectory()) { await next.close(); throw new Error("Workspace path component is not a directory."); } handles.push(next); current = next; } return { names, handles, parent: current }; }
async function closeAll(handles) { for (const handle of handles.reverse()) await handle.close().catch(() => undefined); }
async function readFileSafe(input) { const { names, handles, parent } = await openParent(input); if (!names.length) { await closeAll(handles); throw new Error("A regular file path is required."); } const file = await open(`/proc/self/fd/${parent.fd}/${names.at(-1)}`, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK || 0)); handles.push(file); try { const info = await file.stat(); if (!info.isFile()) throw new Error("Only regular files may be read."); if (info.size > maxFileBytes) throw new Error("File exceeds the worker size limit."); const buffer = Buffer.alloc(maxFileBytes + 1); let bytesRead = 0; while (bytesRead < buffer.length) { const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead); if (result.bytesRead === 0) break; bytesRead += result.bytesRead; } if (bytesRead > maxFileBytes) throw new Error("File exceeds the worker size limit."); return buffer.subarray(0, bytesRead).toString("utf8"); } finally { await closeAll(handles); } }
async function writeFileSafe(input, content) { const { names, handles, parent } = await openParent(input); if (!names.length) { await closeAll(handles); throw new Error("A regular file path is required."); } if (Buffer.byteLength(content) > maxFileBytes) { await closeAll(handles); throw new Error("File exceeds the worker size limit."); } const file = await open(`/proc/self/fd/${parent.fd}/${names.at(-1)}`, constants.O_WRONLY | constants.O_CREAT | noFollow | (constants.O_NONBLOCK || 0), 0o600); handles.push(file); try { const info = await file.stat(); if (!info.isFile()) throw new Error("Only regular files may be written."); await file.truncate(0); await file.writeFile(content, "utf8"); return { path: input, bytes: Buffer.byteLength(content) }; } finally { await closeAll(handles); } }
async function listSafe(input) { const names = input === "." || input === "" ? [] : parts(input); const root = await rootHandle(); const handles = [root]; let current = root; try { for (const name of names) { const next = await open(`/proc/self/fd/${current.fd}/${name}`, directoryFlags); if (!(await next.stat()).isDirectory()) { await next.close(); throw new Error("Only workspace directories may be listed."); } handles.push(next); current = next; } return (await readdir(`/proc/self/fd/${current.fd}`, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" })); } finally { await closeAll(handles); } }
async function execute(request) {
  switch (request.operation) {
    case "echo": return request.input;
    case "sleep": { const ms = Number(request.input.ms || 0); if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw new Error("Sleep duration is outside the allowed range."); await new Promise((r) => setTimeout(r, ms)); return { sleptMs: ms }; }
    case "crash": process.exit(1);
    case "filesystem.read": return readFileSafe(String(request.input.path || ""));
    case "filesystem.write": return writeFileSafe(String(request.input.path || ""), String(request.input.content || ""));
    case "filesystem.list": return listSafe(String(request.input.path || "."));
    case "browser.navigate": browserState.url = String(request.input.url || ""); return { url: browserState.url, title: browserState.url };
    case "browser.inspect": return { url: browserState.url, title: browserState.url, fields: { ...browserState.fields } };
    case "browser.screenshot": return { format: "placeholder", url: browserState.url, capturedAt: new Date().toISOString() };
    case "browser.form": { const fields = request.input.fields; if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Form fields must be an object."); browserState.fields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])); return { submitted: false, fields: { ...browserState.fields }, note: "Form values staged in the isolated browser session." }; }
    case "browser.download": { const url = String(request.input.url || ""); browserState.downloads.push(url); return { url, downloaded: false, note: "Network download is disabled in the reference worker." }; }
  }
}
const lines = createInterface({ input: process.stdin });
process.stdout.write(frame({ type: "ready", workerId: randomUUID() }));
lines.on("line", async (line) => { let request; let requestId = "00000000-0000-0000-0000-000000000000"; try { request = JSON.parse(line); if (typeof request.id === "string") requestId = request.id; const output = await execute(request); process.stdout.write(frame({ type: "result", id: requestId, output })); } catch (error) { process.stdout.write(frame({ type: "error", id: requestId, code: "WORKER_OPERATION_FAILED", message: error instanceof Error ? error.message.slice(0, 2000) : "Worker operation failed." })); } });
