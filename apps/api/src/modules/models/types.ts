import { z } from "zod";

export const ModelProviderSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  baseUrl: z.string().url(),
  model: z.string().min(1).max(200),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  tier: z.enum(["free", "paid"]),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(10_000).default(100)
}).strict().superRefine((provider, context) => {
  const url = new URL(provider.baseUrl);
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Provider URLs must use HTTPS (HTTP is allowed only for localhost).", path: ["baseUrl"] });
  }
  if (url.username || url.password) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Credentials must not be embedded in provider URLs.", path: ["baseUrl"] });
  }
});

export const ModelGatewayConfigSchema = z.object({
  providers: z.array(ModelProviderSchema).max(20).default([]),
  allowPaidProviders: z.boolean().default(false),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
  maxRetriesPerProvider: z.number().int().min(0).max(2).default(1),
  circuitFailureThreshold: z.number().int().min(1).max(10).default(3),
  circuitCooldownMs: z.number().int().min(1_000).max(300_000).default(30_000)
}).strict().superRefine((config, context) => {
  const ids = config.providers.map((provider) => provider.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Provider IDs must be unique.", path: ["providers"] });
  }
});

export const ChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().min(1).max(100_000)
}).strict();

export const ChatRequestSchema = z.object({
  messages: z.array(ChatMessageSchema).min(1).max(100),
  providerId: z.string().min(1).max(64).optional(),
  maxTokens: z.number().int().min(1).max(32_000).optional(),
  temperature: z.number().min(0).max(2).optional()
}).strict();

export type ModelProvider = z.infer<typeof ModelProviderSchema>;
export type ModelGatewayConfig = z.infer<typeof ModelGatewayConfigSchema>;
export type ChatRequest = z.infer<typeof ChatRequestSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export interface ChatResult {
  content: string;
  providerId: string;
  model: string;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  attemptedProviders?: string[];
  fallbackCount?: number;
}

export interface ProviderHealth {
  providerId: string;
  consecutiveFailures: number;
  circuitOpenUntil: number | null;
  lastError: string | null;
}
