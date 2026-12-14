import { z } from "zod";

export const WorkerOperationSchema = z.enum([
  "echo",
  "sleep",
  "crash",
  "filesystem.read",
  "filesystem.write",
  "filesystem.list",
  "browser.navigate",
  "browser.inspect",
  "browser.screenshot",
  "browser.form",
  "browser.download"
]);

export const WorkerRequestSchema = z.object({
  type: z.literal("execute"),
  id: z.string().uuid(),
  taskId: z.string().min(1).max(128),
  operation: WorkerOperationSchema,
  input: z.record(z.string(), z.unknown()).default({})
}).strict();

export const WorkerResponseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("result"), id: z.string().uuid(), output: z.unknown() }).strict(),
  z.object({ type: z.literal("error"), id: z.string().uuid(), code: z.string(), message: z.string().max(2_000) }).strict(),
  z.object({ type: z.literal("ready"), workerId: z.string().min(1) }).strict()
]);

export type WorkerOperation = z.infer<typeof WorkerOperationSchema>;
export type WorkerRequest = z.infer<typeof WorkerRequestSchema>;
export type WorkerResponse = z.infer<typeof WorkerResponseSchema>;

export const encodeFrame = (message: WorkerRequest | WorkerResponse): string => `${JSON.stringify(message)}\n`;

export function parseFrames(buffer: string): { messages: WorkerResponse[]; remainder: string } {
  const messages: WorkerResponse[] = [];
  let remainder = buffer;
  while (true) {
    const newline = remainder.indexOf("\n");
    if (newline < 0) break;
    const line = remainder.slice(0, newline);
    remainder = remainder.slice(newline + 1);
    if (!line.trim()) continue;
    const parsed = WorkerResponseSchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error("Worker sent an invalid protocol frame.");
    messages.push(parsed.data);
  }
  return { messages, remainder };
}
