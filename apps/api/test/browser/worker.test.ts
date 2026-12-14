import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_TOOL_IDS, registerBrowserTools } from "../../src/modules/browser/index.js";
import { WorkerError, WorkerManager } from "../../src/modules/workers/index.js";
import { ApprovalRequiredError, ApprovalService, CapabilityPolicy, InMemoryApprovalRepository, InMemoryAuditLog, SecureToolExecutor, SecurityError } from "../../src/modules/security/index.js";

const managers: WorkerManager[] = [];
afterEach(async () => { for (const manager of managers.splice(0)) await manager.shutdown(); });
function setup() {
  const manager = new WorkerManager(); managers.push(manager);
  const capabilities = new CapabilityPolicy();
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.navigate", grantedBy: "server-policy" });
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.inspect", grantedBy: "server-policy" });
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.screenshot", grantedBy: "server-policy" });
  const audit = new InMemoryAuditLog();
  const executor = new SecureToolExecutor(capabilities, new ApprovalService(new InMemoryApprovalRepository()), audit);
  registerBrowserTools(executor, manager);
  return { executor, capabilities, audit };
}

test("browser actions execute in a worker and are audit logged", async () => {
  const { executor, audit } = setup();
  const navigate = { taskId: "browser-task", agentId: "agent", toolId: BROWSER_TOOL_IDS.navigate, capability: "browser.navigate", arguments: { url: "about:blank" } };
  const result = await executor.execute({ action: navigate, actorId: "agent" });
  assert.deepEqual(result, { url: "about:blank", title: "", status: null });
  const inspect = await executor.execute({ action: { ...navigate, toolId: BROWSER_TOOL_IDS.inspect, capability: "browser.inspect", arguments: {} }, actorId: "agent" });
  assert.equal((inspect as { url: string }).url, "about:blank");
  const screenshot = await executor.execute({ action: { ...navigate, toolId: BROWSER_TOOL_IDS.screenshot, capability: "browser.screenshot", arguments: {} }, actorId: "agent" });
  assert.equal((screenshot as { mimeType: string }).mimeType, "image/jpeg");
  assert.equal(typeof (screenshot as { data: string }).data, "string");
  assert.equal((await audit.list({ taskId: "browser-task" })).at(-1)?.outcome, "executed");
});

test("consequential browser actions require exact single-use approval", async () => {
  const { executor, capabilities } = setup();
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.submit", grantedBy: "server-policy" });
  const action = { taskId: "browser-task", agentId: "agent", toolId: BROWSER_TOOL_IDS.form, capability: "browser.submit", arguments: { fields: {} } };
  let approvalId = "";
  await assert.rejects(() => executor.execute({ action, actorId: "agent" }), (error: unknown) => { if (!(error instanceof ApprovalRequiredError)) return false; approvalId = error.approval.id; return true; });
  await executor.approve(approvalId, "human-owner");
  const result = await executor.execute({ action, actorId: "agent", approvalId });
  assert.equal((result as { submitted: boolean }).submitted, false);
  assert.deepEqual((result as { filled: string[] }).filled, []);
  await assert.rejects(() => executor.execute({ action, actorId: "agent", approvalId }), (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_ALREADY_USED");
});

test("browser blocks loopback and private network destinations", async () => {
  const manager = new WorkerManager(); managers.push(manager);
  await assert.rejects(
    () => manager.run({ taskId: "private-network-task", operation: "browser.navigate", input: { url: "http://127.0.0.1:8080/admin" } }),
    /Private and reserved network destinations are blocked/
  );
});

test("browser downloads require a server-assigned task workspace", async () => {
  const manager = new WorkerManager(); managers.push(manager);
  await assert.rejects(
    () => manager.run({ taskId: "download-without-workspace", operation: "browser.download", input: { url: "https://example.com/file.pdf" } }),
    (error: unknown) => error instanceof WorkerError && error.code === "WORKSPACE_NOT_ASSIGNED"
  );
});
