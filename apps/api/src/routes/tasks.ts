import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CreateTaskSchema } from "../modules/tasks/types.js";
import { TaskConflictError, TaskNotFoundError } from "../modules/tasks/repository.js";
import { TaskOrchestrator } from "../modules/tasks/orchestrator.js";

const TaskIdParamsSchema = z.object({ taskId: z.string().uuid() }).strict();
const ListQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).strict();

export async function registerTaskRoutes(app: FastifyInstance, orchestrator: TaskOrchestrator): Promise<void> {
  app.post("/tasks", async (request, reply) => {
    const parsed = CreateTaskSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_TASK", details: parsed.error.flatten() });
    const task = await orchestrator.create(parsed.data);
    return reply.code(201).send(task);
  });

  app.get("/tasks", async (request, reply) => {
    const parsed = ListQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "INVALID_QUERY" });
    return { tasks: await orchestrator.list(parsed.data.limit) };
  });

  app.get("/tasks/:taskId", async (request, reply) => {
    const params = TaskIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "INVALID_TASK_ID" });
    try { return await orchestrator.get(params.data.taskId); }
    catch (error) {
      if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      throw error;
    }
  });

  app.get("/tasks/:taskId/audit", async (request, reply) => {
    const params = TaskIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "INVALID_TASK_ID" });
    try {
      const task = await orchestrator.get(params.data.taskId);
      return { taskId: task.id, events: task.events };
    } catch (error) {
      if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      throw error;
    }
  });

  app.post("/tasks/:taskId/run", async (request, reply) => {
    const params = TaskIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "INVALID_TASK_ID" });
    try {
      const task = await orchestrator.get(params.data.taskId);
      if (task.status !== "queued") return reply.code(409).send({ error: "TASK_NOT_QUEUED", status: task.status });
      void orchestrator.execute(task.id).catch((error: unknown) => {
        request.log.error({ err: error, taskId: task.id }, "Background task execution failed");
      });
      return reply.code(202).send({ accepted: true, taskId: task.id });
    } catch (error) {
      if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      if (error instanceof TaskConflictError) return reply.code(409).send({ error: "TASK_CONFLICT" });
      throw error;
    }
  });

  app.post("/tasks/:taskId/retry", async (request, reply) => {
    const params = TaskIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "INVALID_TASK_ID" });
    try {
      const task = await orchestrator.retry(params.data.taskId);
      void orchestrator.execute(task.id).catch((error: unknown) => {
        request.log.error({ err: error, taskId: task.id }, "Background task retry failed");
      });
      return reply.code(202).send({ accepted: true, taskId: task.id, retry: true });
    } catch (error) {
      if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      if (error instanceof TaskConflictError) return reply.code(409).send({ error: "TASK_NOT_RETRYABLE", message: error.message });
      throw error;
    }
  });

  app.post("/tasks/:taskId/cancel", async (request, reply) => {
    const params = TaskIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "INVALID_TASK_ID" });
    try { return await orchestrator.cancel(params.data.taskId); }
    catch (error) {
      if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      if (error instanceof TaskConflictError) return reply.code(409).send({ error: "TASK_CONFLICT", message: error.message });
      throw error;
    }
  });
}
