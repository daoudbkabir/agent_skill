import { z } from "zod";
import { ModelGatewayConfigSchema, type ModelGatewayConfig } from "./types.js";

const EnvironmentSchema = z.object({
  MODEL_PROVIDERS_JSON: z.string().default("[]"),
  MODEL_GATEWAY_ALLOW_PAID: z.enum(["true", "false"]).default("false"),
  MODEL_GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  MODEL_GATEWAY_MAX_RETRIES: z.coerce.number().int().min(0).max(2).default(1),
  MODEL_GATEWAY_CIRCUIT_FAILURES: z.coerce.number().int().min(1).max(10).default(3),
  MODEL_GATEWAY_CIRCUIT_COOLDOWN_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000)
});

export function loadModelGatewayConfig(environment: NodeJS.ProcessEnv = process.env): ModelGatewayConfig {
  const env = EnvironmentSchema.parse(environment);
  let providers: unknown;
  try {
    providers = JSON.parse(env.MODEL_PROVIDERS_JSON);
  } catch {
    throw new Error("MODEL_PROVIDERS_JSON must contain valid JSON.");
  }
  return ModelGatewayConfigSchema.parse({
    providers,
    allowPaidProviders: env.MODEL_GATEWAY_ALLOW_PAID === "true",
    timeoutMs: env.MODEL_GATEWAY_TIMEOUT_MS,
    maxRetriesPerProvider: env.MODEL_GATEWAY_MAX_RETRIES,
    circuitFailureThreshold: env.MODEL_GATEWAY_CIRCUIT_FAILURES,
    circuitCooldownMs: env.MODEL_GATEWAY_CIRCUIT_COOLDOWN_MS
  });
}
