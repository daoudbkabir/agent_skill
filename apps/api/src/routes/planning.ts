import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TaskPlanner } from "../modules/tasks/planner.js";
import { TaskOrchestrator } from "../modules/tasks/orchestrator.js";

const PlanRequestSchema = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  context: z.record(z.string(), z.string().max(20_000)).default({})
}).strict();

export async function registerPlanningRoutes(
  app: FastifyInstance,
  planner: TaskPlanner,
  orchestrator: TaskOrchestrator
): Promise<void> {
  app.post("/tasks/plan", async (request, reply) => {
    const parsed = PlanRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_PLAN_REQUEST", details: parsed.error.flatten() });
    try {
      const plan = await planner.plan(parsed.data.prompt, parsed.data.context);
      return { plan, executionStarted: false };
    } catch (error) {
      request.log.warn({ err: error }, "Task planning failed");
      return reply.code(502).send({ error: "PLANNING_FAILED", message: error instanceof Error ? error.message : "Unable to create a valid plan." });
    }
  });

  app.post("/tasks/from-prompt", async (request, reply) => {
    const parsed = PlanRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_PLAN_REQUEST", details: parsed.error.flatten() });
    try {
      const plan = await planner.plan(parsed.data.prompt, parsed.data.context);
      const task = await orchestrator.create({
        prompt: parsed.data.prompt,
        agents: plan.agents,
        maxParallelAgents: 1,
        initialContext: {
          ...parsed.data.context,
          "plan.title": plan.title,
          "plan.summary": plan.summary,
          "plan.acceptanceCriteria": JSON.stringify(plan.acceptanceCriteria)
        }
      });
      return reply.code(201).send({ task, plan, executionStarted: false });
    } catch (error) {
      request.log.warn({ err: error }, "Task planning or creation failed");
      return reply.code(502).send({ error: "TASK_CREATION_FAILED", message: error instanceof Error ? error.message : "Unable to create a task." });
    }
  });
}
