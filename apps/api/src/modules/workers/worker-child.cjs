const { randomUUID } = require("node:crypto");
const { lookup } = require("node:dns/promises");
const { isIP } = require("node:net");
const { chromium } = require("playwright-core");
const { createInterface } = require("node:readline");
const { constants } = require("node:fs");
const { open, realpath, readdir, mkdir } = require("node:fs/promises");
const { resolve, sep, posix } = require("node:path");
const configuredWorkspace = process.env.AGENT_WORKSPACE || "";
const maxFileBytes = Number(process.env.AGENT_MAX_FILE_BYTES || 5242880);
let browser;
let browserContext;
let browserPage;

const frame = (value) => `${JSON.stringify(value)}\n`;
const noFollow = constants.O_NOFOLLOW || 0;
const directoryFlags = constants.O_RDONLY | (constants.O_DIRECTORY || 0) | noFollow;
const inside = (base, candidate) => candidate === base || candidate.startsWith(`${base}${sep}`);
function parts(input) { if (!input || input.includes("\0") || posix.isAbsolute(input)) throw new Error("Invalid worker path."); const values = input.split("/").filter(Boolean); if (values.some((part) => part === "." || part === "..")) throw new Error("Worker path escapes its workspace."); return values; }
async function rootHandle() { if (!configuredWorkspace || !configuredWorkspace.startsWith(sep)) throw new Error("Filesystem worker has no server-assigned workspace."); const canonical = resolve(configuredWorkspace); if (await realpath(canonical) !== canonical) throw new Error("Assigned workspace path is not canonical."); const handle = await open(canonical, directoryFlags); if (!(await handle.stat()).isDirectory()) { await handle.close(); throw new Error("Assigned workspace is not a directory."); } return handle; }
async function openParent(input, createParents = false) { const names = parts(input); const root = await rootHandle(); const handles = [root]; let current = root; try { for (const name of names.slice(0, -1)) { const target = `/proc/self/fd/${current.fd}/${name}`; if (createParents) await mkdir(target, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error; }); const next = await open(target, directoryFlags); if (!(await next.stat()).isDirectory()) { await next.close(); throw new Error("Workspace path component is not a directory."); } handles.push(next); current = next; } return { names, handles, parent: current }; } catch (error) { await closeAll(handles); throw error; } }
async function closeAll(handles) { for (const handle of handles.reverse()) await handle.close().catch(() => undefined); }
async function readFileSafe(input) { const { names, handles, parent } = await openParent(input); if (!names.length) { await closeAll(handles); throw new Error("A regular file path is required."); } const file = await open(`/proc/self/fd/${parent.fd}/${names.at(-1)}`, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK || 0)); handles.push(file); try { const info = await file.stat(); if (!info.isFile()) throw new Error("Only regular files may be read."); if (info.size > maxFileBytes) throw new Error("File exceeds the worker size limit."); const buffer = Buffer.alloc(maxFileBytes + 1); let bytesRead = 0; while (bytesRead < buffer.length) { const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead); if (result.bytesRead === 0) break; bytesRead += result.bytesRead; } if (bytesRead > maxFileBytes) throw new Error("File exceeds the worker size limit."); return buffer.subarray(0, bytesRead).toString("utf8"); } finally { await closeAll(handles); } }
async function writeFileSafe(input, content) { const { names, handles, parent } = await openParent(input, true); if (!names.length) { await closeAll(handles); throw new Error("A regular file path is required."); } const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8"); if (data.byteLength > maxFileBytes) { await closeAll(handles); throw new Error("File exceeds the workspace size limit."); } const file = await open(`/proc/self/fd/${parent.fd}/${names.at(-1)}`, constants.O_WRONLY | constants.O_CREAT | noFollow | (constants.O_NONBLOCK || 0), 0o600); handles.push(file); try { const info = await file.stat(); if (!info.isFile()) throw new Error("Only regular files may be written."); await file.truncate(0); await file.writeFile(data); return { path: input, bytes: data.byteLength }; } finally { await closeAll(handles); } }
async function listSafe(input) { const names = input === "." || input === "" ? [] : parts(input); const root = await rootHandle(); const handles = [root]; let current = root; try { for (const name of names) { const next = await open(`/proc/self/fd/${current.fd}/${name}`, directoryFlags); if (!(await next.stat()).isDirectory()) { await next.close(); throw new Error("Only workspace directories may be listed."); } handles.push(next); current = next; } return (await readdir(`/proc/self/fd/${current.fd}`, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" })); } finally { await closeAll(handles); } }

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const p = address.split(".").map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && (p[1] === 0 || p[1] === 168)) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19 || p[1] === 51)) ||
      (p[0] === 203 && p[1] === 0 && p[2] === 113);
  }
  if (isIP(address) === 6) {
    const value = address.toLowerCase();
    return value === "::" || value === "::1" || value.startsWith("fc") ||
      value.startsWith("fd") || value.startsWith("fe8") || value.startsWith("fe9") ||
      value.startsWith("fea") || value.startsWith("feb") || value.startsWith("ff") ||
      value.startsWith("::ffff:") || value.startsWith("2001:db8:");
  }
  return true;
}
async function checkedUrl(raw) {
  if (raw === "about:blank") return raw;
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Browser navigation only permits credential-free HTTP(S) URLs.");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new Error("Private and local network destinations are blocked.");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error("Private and reserved network destinations are blocked.");
  } else {
    const addresses = await lookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some((item) => isPrivateAddress(item.address))) throw new Error("Browser destination resolves to a private or reserved address.");
  }
  return url.href;
}
async function ensureBrowserPage() {
  if (browserPage && !browserPage.isClosed()) return browserPage;
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ["--disable-dev-shm-usage"] });
  browserContext = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
  await browserContext.routeWebSocket("**/*", (socket) => socket.close({ code: 1008, reason: "WebSocket access is disabled by worker policy." }));
  await browserContext.route("**/*", async (route) => {
    try {
      const request = route.request();
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) throw new Error("State-changing browser requests are blocked; use an explicitly approved tool.");
      await checkedUrl(request.url());
      await route.continue();
    } catch { await route.abort("blockedbyclient"); }
  });
  browserPage = await browserContext.newPage();
  return browserPage;
}
async function browserNavigate(raw) {
  const target = await checkedUrl(raw);
  const page = await ensureBrowserPage();
  const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 15000 });
  return { url: page.url(), title: await page.title(), status: response?.status() ?? null };
}
async function browserInspect() {
  const page = await ensureBrowserPage();
  const title = await page.title();
  const bodyText = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
  const controls = await page.locator("input,textarea,select,button").evaluateAll((nodes) => nodes.slice(0, 100).map((node) => ({
    tag: node.tagName.toLowerCase(), type: node.getAttribute("type"), name: node.getAttribute("name"),
    placeholder: node.getAttribute("placeholder"), ariaLabel: node.getAttribute("aria-label"),
    required: node.hasAttribute("required"), text: (node.innerText || "").slice(0, 160)
  })));
  return { url: page.url(), title, text: bodyText.slice(0, 12000), controls };
}
async function browserScreenshot() {
  const page = await ensureBrowserPage();
  const data = await page.screenshot({ type: "jpeg", quality: 45, animations: "disabled" });
  if (data.byteLength > 600000) throw new Error("Screenshot exceeds the safe response size limit.");
  return { format: "jpeg", mimeType: "image/jpeg", data: data.toString("base64"), bytes: data.byteLength, url: page.url() };
}
async function browserFill(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Form fields must be an object.");
  const page = await ensureBrowserPage();
  const filled = [];
  for (const [label, value] of Object.entries(fields)) {
    const text = String(value);
    let locator = page.getByLabel(label, { exact: true }).first();
    if (await locator.count() === 0) locator = page.getByPlaceholder(label, { exact: true }).first();
    if (await locator.count() === 0) throw new Error("No form control matched the requested label or placeholder: " + label);
    await locator.fill(text, { timeout: 3000 });
    filled.push(label);
  }
  return { submitted: false, filled, note: "Fields were filled; no submit action was performed." };
}
async function browserDownload(raw) {
  let target = await checkedUrl(raw);
  let response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    response = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(15000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || redirects === 5) throw new Error("Download redirect limit exceeded or Location header missing.");
    target = await checkedUrl(new URL(location, target).href);
  }
  if (!response || !response.ok) throw new Error("Download request failed with HTTP status " + (response?.status ?? 0) + ".");
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxFileBytes) { await response.body?.cancel(); throw new Error("Download exceeds the workspace size limit."); }
  const chunks = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxFileBytes) {
          await reader.cancel();
          throw new Error("Download exceeds the workspace size limit.");
        }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
  }
  const data = Buffer.concat(chunks, total);
  const disposition = response.headers.get("content-disposition") || "";
  const match = disposition.match(/filename\\*?=(?:UTF-8''|")?([^";]+)/i);
  const urlName = new URL(target).pathname.split("/").filter(Boolean).at(-1);
  let name = match?.[1] || urlName || "download.bin";
  try { name = decodeURIComponent(name.replace(/"/g, "")); } catch { name = "download.bin"; }
  name = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "download.bin";
  const saved = await writeFileSafe("downloads/" + name, data);
  return { downloaded: true, path: saved.path, bytes: saved.bytes, url: target };
}
async function closeBrowser() {
  const current = browser;
  browser = undefined; browserContext = undefined; browserPage = undefined;
  if (current) await current.close().catch(() => undefined);
}

async function execute(request) {
  switch (request.operation) {
    case "echo": return request.input;
    case "sleep": { const ms = Number(request.input.ms || 0); if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw new Error("Sleep duration is outside the allowed range."); await new Promise((r) => setTimeout(r, ms)); return { sleptMs: ms }; }
    case "crash": process.exit(1);
    case "filesystem.read": return readFileSafe(String(request.input.path || ""));
    case "filesystem.write": return writeFileSafe(String(request.input.path || ""), String(request.input.content || ""));
    case "filesystem.list": return listSafe(String(request.input.path || "."));
    case "browser.navigate": return browserNavigate(String(request.input.url || ""));
    case "browser.inspect": return browserInspect();
    case "browser.screenshot": return browserScreenshot();
    case "browser.form": return browserFill(request.input.fields);
    case "browser.download": return browserDownload(String(request.input.url || ""));
  }
}
const lines = createInterface({ input: process.stdin });
process.stdout.write(frame({ type: "ready", workerId: randomUUID() }));
process.on("SIGTERM", async () => { await closeBrowser(); process.exit(0); });
process.on("SIGINT", async () => { await closeBrowser(); process.exit(0); });
lines.on("close", () => { void closeBrowser(); });
lines.on("line", async (line) => { let request; let requestId = "00000000-0000-0000-0000-000000000000"; try { request = JSON.parse(line); if (typeof request.id === "string") requestId = request.id; const output = await execute(request); process.stdout.write(frame({ type: "result", id: requestId, output })); } catch (error) { process.stdout.write(frame({ type: "error", id: requestId, code: "WORKER_OPERATION_FAILED", message: error instanceof Error ? error.message.slice(0, 2000) : "Worker operation failed." })); } });
