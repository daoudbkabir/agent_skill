import { createHash } from "node:crypto";
import type { ToolAction } from "./types.js";

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(",")}}`;
}

export function digestToolAction(action: ToolAction): string {
  const canonical = canonicalize({
    taskId: action.taskId,
    agentId: action.agentId,
    toolId: action.toolId,
    capability: action.capability,
    arguments: action.arguments
  });
  return createHash("sha256").update(canonical).digest("hex");
}
