import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_TOOL_IDS, registerBrowserTools } from "../../src/modules/browser/index.js";
import { WorkerManager } from "../../src/modules/workers/index.js";
import { ApprovalRequiredError, ApprovalService, CapabilityPolicy, InMemoryApprovalRepository, InMemoryAuditLog, SecureToolExecutor, SecurityError } from "../../src/modules/security/index.js";

const managers: WorkerManager[] = [];
afterEach(async () => { for (const manager of managers.splice(0)) await manager.shutdown(); });
function setup() {
  const manager = new WorkerManager(); managers.push(manager);
  const capabilities = new CapabilityPolicy();
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.navigate", grantedBy: "server-policy" });
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.inspect", grantedBy: "server-policy" });
  const audit = new InMemoryAuditLog();
  const executor = new SecureToolExecutor(capabilities, new ApprovalService(new InMemoryApprovalRepository()), audit);
  registerBrowserTools(executor, manager);
  return { executor, capabilities, audit };
}

test("browser actions execute in a worker and are audit logged", async () => {
  const { executor, audit } = setup();
  const navigate = { taskId: "browser-task", agentId: "agent", toolId: BROWSER_TOOL_IDS.navigate, capability: "browser.navigate", arguments: { url: "https://example.test" } };
  const result = await executor.execute({ action: navigate, actorId: "agent" });
  assert.deepEqual(result, { url: "https://example.test", title: "https://example.test" });
  assert.equal((await audit.list({ taskId: "browser-task" })).at(-1)?.outcome, "executed");
});

test("consequential browser actions require exact single-use approval", async () => {
  const { executor, capabilities } = setup();
  capabilities.grant({ taskId: "browser-task", agentId: "agent", capability: "browser.submit", grantedBy: "server-policy" });
  const action = { taskId: "browser-task", agentId: "agent", toolId: BROWSER_TOOL_IDS.form, capability: "browser.submit", arguments: { fields: { email: "user@example.test" } } };
  let approvalId = "";
  await assert.rejects(() => executor.execute({ action, actorId: "agent" }), (error: unknown) => { if (!(error instanceof ApprovalRequiredError)) return false; approvalId = error.approval.id; return true; });
  await executor.approve(approvalId, "human-owner");
  const result = await executor.execute({ action, actorId: "agent", approvalId });
  assert.equal((result as { submitted: boolean }).submitted, false);
  await assert.rejects(() => executor.execute({ action, actorId: "agent", approvalId }), (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_ALREADY_USED");
});
