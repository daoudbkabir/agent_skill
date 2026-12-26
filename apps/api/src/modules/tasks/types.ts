import { z } from "zod";

export const AgentSpecSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  instruction: z.string().trim().min(1).max(8_000)
}).strict();

export const CreateTaskSchema = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  agents: z.array(AgentSpecSchema).min(1).max(16),
  maxParallelAgents: z.number().int().min(1).max(8).default(1),
  initialContext: z.record(z.string(), z.string().max(20_000)).default({})
}).strict().superRefine((value, context) => {
  const ids = value.agents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Agent IDs must be unique.", path: ["agents"] });
  }
});

export const AgentStateSchema = z.object({
  id: z.string(),
  instruction: z.string(),
  status: z.enum(["pending", "running", "completed", "failed", "cancelled"]),
  output: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  // Optional to keep existing durable journal snapshots backward-compatible.
  attemptId: z.string().uuid().optional()
}).strict();

export const TaskEventMetadataSchema = z.object({
  attemptId: z.string().uuid().optional(),
  providerId: z.string().max(128).optional(),
  model: z.string().max(256).optional(),
  latencyMs: z.number().finite().nonnegative().optional(),
  promptTokens: z.number().int().nonnegative().optional(),
  completionTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  attemptedProviders: z.array(z.string().max(128)).max(20).optional(),
  fallbackCount: z.number().int().nonnegative().max(20).optional()
}).strict();

export const TaskEventSchema = z.object({
  id: z.string(),
  type: z.string(),
  at: z.string(),
  agentId: z.string().optional(),
  message: z.string(),
  metadata: TaskEventMetadataSchema.optional()
}).strict();

export const TaskRecordSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  maxParallelAgents: z.number().int().min(1).max(8),
  version: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  agents: z.array(AgentStateSchema),
  sharedContext: z.record(z.string(), z.string()),
  events: z.array(TaskEventSchema)
}).strict();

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
  // Stable across process recovery; replaced only for an explicit new attempt.
  attemptId?: string | undefined;
}

export interface TaskEventMetadata {
  attemptId?: string;
  providerId?: string;
  model?: string;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  attemptedProviders?: string[];
  fallbackCount?: number;
}

export interface TaskEvent {
  id: string;
  type: string;
  at: string;
  // Zod's optional() accepts an explicitly undefined value under strict optional typing.
  agentId?: string | undefined;
  message: string;
  metadata?: TaskEventMetadata | undefined;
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
  /** Stable idempotency key for this agent attempt, including restart recovery. */
  idempotencyKey: string;
}

export interface AgentExecutionResult {
  output: string;
  contextUpdates?: Record<string, string>;
  metadata?: Omit<TaskEventMetadata, "attemptId" | "latencyMs">;
}

export type AgentHandler = (input: AgentExecutionInput) => Promise<AgentExecutionResult>;
