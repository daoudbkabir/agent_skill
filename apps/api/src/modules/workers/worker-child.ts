// The production worker entry point is worker-child.cjs. It is intentionally CommonJS
// because WorkerManager launches it directly with child_process.fork() in both source
// and compiled deployments. Keep this TypeScript marker free of a second, stale runtime
// implementation; the .cjs file is the single source of truth for the worker protocol.
export {};
