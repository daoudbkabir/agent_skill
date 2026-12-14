import { z } from "zod";

export const AgentSpecSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  instruction: z.string().trim().min(1).max(8_000)
}).strict();

export const CreateTaskSchema = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  agents: z.array(AgentSpecSchema).min(1).max(16),
  maxParallelAgents: z.number().int().min(1).max(8).default(3),
  initialContext: z.record(z.string(), z.string().max(20_000)).default({})
}).strict().superRefine((value, context) => {
  const ids = value.agents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Agent IDs must be unique.", path: ["agents"] });
  }
});

export type AgentSpec = z.infer<typeof AgentSpecSchema>;
export type CreateTaskInput = z.infer<typeof CreateTaskSchema>;
export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type AgentStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface AgentState {
  id: string;
  instruction: string;
  status: AgentStatus;
  output: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskEvent {
  id: string;
  type: string;
  at: string;
  agentId?: string;
  message: string;
}

export interface TaskRecord {
  id: string;
  prompt: string;
  status: TaskStatus;
  maxParallelAgents: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  agents: AgentState[];
  sharedContext: Record<string, string>;
  events: TaskEvent[];
}

export interface AgentExecutionInput {
  taskId: string;
  prompt: string;
  agent: AgentSpec;
  sharedContext: Readonly<Record<string, string>>;
  signal: AbortSignal;
}

export interface AgentExecutionResult {
  output: string;
  contextUpdates?: Record<string, string>;
}

export type AgentHandler = (input: AgentExecutionInput) => Promise<AgentExecutionResult>;
