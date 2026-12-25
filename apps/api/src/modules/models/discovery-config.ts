import { z } from "zod";
import { ModelDiscoveryConfigSchema, type ModelDiscoveryConfig } from "./discovery.js";

const EnvironmentSchema = z.object({
  MODEL_DISCOVERY_PROVIDERS_JSON: z.string().default("[]"),
  MODEL_DISCOVERY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000)
});

export function loadModelDiscoveryConfig(environment: NodeJS.ProcessEnv = process.env): ModelDiscoveryConfig {
  const env = EnvironmentSchema.parse(environment);
  let providers: unknown;
  try {
    providers = JSON.parse(env.MODEL_DISCOVERY_PROVIDERS_JSON);
  } catch {
    throw new Error("MODEL_DISCOVERY_PROVIDERS_JSON must contain valid JSON.");
  }
  return ModelDiscoveryConfigSchema.parse({
    providers,
    timeoutMs: env.MODEL_DISCOVERY_TIMEOUT_MS
  });
}
