import test from "node:test";
import assert from "node:assert/strict";
import { TaskPlanner } from "../src/modules/tasks/planner.js";

test("planner parses a valid structured plan without executing it", async () => {
  const planner = new TaskPlanner({
    chat: async () => ({
      providerId: "fake",
      model: "test-model",
      content: JSON.stringify({
        title: "Research report",
        summary: "Prepare an evidence-based report.",
        acceptanceCriteria: ["Claims have sources."],
        agents: [{ id: "research", instruction: "Find primary sources." }]
      })
    })
  });
  const plan = await planner.plan("Prepare a research report.");
  assert.equal(plan.agents.length, 1);
  assert.equal(plan.title, "Research report");
});

test("planner rejects duplicate agent IDs", async () => {
  const planner = new TaskPlanner({
    chat: async () => ({
      providerId: "fake",
      model: "test-model",
      content: JSON.stringify({
        title: "Invalid plan",
        summary: "Duplicate agents.",
        acceptanceCriteria: ["One criterion."],
        agents: [
          { id: "research", instruction: "Research." },
          { id: "research", instruction: "Review." }
        ]
      })
    })
  });
  await assert.rejects(() => planner.plan("Do work"), /failed schema validation/);
});

test("planner rejects non-JSON model output", async () => {
  const planner = new TaskPlanner({
    chat: async () => ({ providerId: "fake", model: "test-model", content: "I will do the task now." })
  });
  await assert.rejects(() => planner.plan("Do work"), /valid planner JSON/);
});
