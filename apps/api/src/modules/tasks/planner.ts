import { z } from "zod";
import type { ModelGateway } from "../models/gateway.js";
import type { ChatRequest } from "../models/types.js";

export const TaskPlanSchema = z.object({
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(2_000),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
  agents: z.array(z.object({
    id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
    instruction: z.string().trim().min(1).max(8_000)
  }).strict()).min(1).max(6)
}).strict().superRefine((plan, context) => {
  const ids = plan.agents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Planner returned duplicate agent IDs.", path: ["agents"] });
  }
});

export type TaskPlan = z.infer<typeof TaskPlanSchema>;

function parseJsonObject(content: string): unknown {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^\`\`\`(?:json)?\s*([\s\S]*?)\s*\`\`\`$/i);
  return JSON.parse(fenced?.[1] ?? trimmed);
}

/**
 * Produces a bounded, schema-validated plan. Planning never executes agents;
 * the caller must explicitly approve/run the resulting queued task.
 */
export class TaskPlanner {
  constructor(private readonly gateway: Pick<ModelGateway, "chat">) {}

  async plan(prompt: string, context: Record<string, string> = {}): Promise<TaskPlan> {
    const request: ChatRequest = {
      messages: [
        {
          role: "system",
          content: [
            "You are a task planner for a resource-constrained autonomous agent system.",
            "Return only one valid JSON object. Do not use markdown fences.",
            "Schema: { title: string, summary: string, acceptanceCriteria: string[], agents: [{ id: string, instruction: string }] }.",
            "Create 1 to 6 specialist agents. Give each agent a distinct, bounded responsibility.",
            "Do not claim any work has been performed. Define verifiable acceptance criteria.",
            "Do not create dependencies or tools that were not requested or provided.",
            "Prefer sequentially understandable tasks; execution concurrency is controlled by the runtime."
          ].join("\n")
        },
        {
          role: "user",
          content: JSON.stringify({ task: prompt, context })
        }
      ],
      maxTokens: 4_000,
      temperature: 0.1
    };
    const result = await this.gateway.chat(request);
    let payload: unknown;
    try {
      payload = parseJsonObject(result.content);
    } catch {
      throw new Error("The selected model did not return valid planner JSON.");
    }
    const parsed = TaskPlanSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error("The selected model returned a task plan that failed schema validation.");
    }
    return parsed.data;
  }
}
