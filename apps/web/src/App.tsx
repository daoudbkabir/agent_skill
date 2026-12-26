import { useCallback, useEffect, useState } from "react";
import "./styles.css";

type Provider = { id: string; model: string; tier: "free" | "paid"; enabled: boolean; priority: number };
type ProviderHealth = { providerId: string; consecutiveFailures: number; circuitOpenUntil: number | null; lastError: string | null };
type RoutingHealth = { providerId: string; consecutiveFailures: number; circuitOpenUntil: string | null; lastError: string | null };
type Model = { providerId: string; modelId: string; tier: "free" | "paid"; providerPriority: number; contextLength?: number; capabilities: string[]; metadataConfidence: string };
type Profile = { providerId: string; modelId: string; taskType: string; score: number; benchmarkVersion: string; evaluatedAt: string };
type DiscoveryResult = { providerId: string; status: "ok" | "error" | "disabled"; models: Model[]; discoveredAt: string; error?: string };
type TaskAgent = { id: string; status: string; output: string | null; error: string | null; startedAt: string | null; finishedAt: string | null };
type TaskEventMetadata = { attemptId?: string; providerId?: string; model?: string; latencyMs?: number; promptTokens?: number; completionTokens?: number; totalTokens?: number; attemptedProviders?: string[]; fallbackCount?: number };
type TaskEvent = { id: string; type: string; at: string; agentId?: string; message: string; metadata?: TaskEventMetadata };
type TaskRecord = { id: string; prompt: string; status: string; version: number; createdAt: string; updatedAt: string; agents: TaskAgent[]; events: TaskEvent[] };
type TaskPlan = { title: string; summary: string; acceptanceCriteria: string[] };
type Snapshot = { providers: Provider[]; health: ProviderHealth[]; models: Model[]; profiles: Profile[]; refreshedAt: string | null };

const empty: Snapshot = { providers: [], health: [], models: [], profiles: [], refreshedAt: null };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers }
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { message?: string; error?: string };
    throw new Error(payload.message ?? payload.error ?? `API request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}

function time(value: string | null): string {
  if (!value) return "Not refreshed yet";
  return new Date(value).toLocaleString();
}

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>(empty);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [discoveryResults, setDiscoveryResults] = useState<DiscoveryResult[]>([]);
  const [routingHealth, setRoutingHealth] = useState<RoutingHealth[]>([]);
  const [taskRecords, setTaskRecords] = useState<TaskRecord[]>([]);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [taskBusy, setTaskBusy] = useState(false);
  const [lastPlan, setLastPlan] = useState<TaskPlan | null>(null);

  const load = useCallback(async () => {
    setError("");
    try {
      const [providerData, catalogData, benchmarkData, taskData, routingData] = await Promise.all([
        api<{ providers: Provider[]; health: ProviderHealth[] }>("/models/providers"),
        api<{ models: Model[]; refreshedAt: string | null }>("/models/catalog"),
        api<{ profiles: Profile[] }>("/models/benchmarks"),
        api<{ tasks: TaskRecord[] }>("/tasks?limit=20"),
        api<{ providers: RoutingHealth[] }>("/models/routing/health")
      ]);
      setSnapshot({
        providers: providerData.providers,
        health: providerData.health,
        models: catalogData.models,
        profiles: benchmarkData.profiles,
        refreshedAt: catalogData.refreshedAt
      });
      setTaskRecords(taskData.tasks);
      setRoutingHealth(routingData.providers);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect to the local API.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Poll only task state while work is active; avoid repeatedly refreshing model catalogs.
  useEffect(() => {
    if (!taskRecords.some((task) => task.status === "running")) return;
    const timer = window.setInterval(() => {
      void api<{ tasks: TaskRecord[] }>("/tasks?limit=20")
        .then((data) => setTaskRecords(data.tasks))
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Task refresh failed."));
    }, 2500);
    return () => window.clearInterval(timer);
  }, [taskRecords]);

  async function discover() {
    setRefreshing(true);
    setNotice("");
    setError("");
    try {
      const result = await api<{ results: DiscoveryResult[] }>("/models/discover", { method: "POST", body: "{}" });
      setDiscoveryResults(result.results);
      await load();
      const failed = result.results.filter((item) => item.status === "error").length;
      setNotice(failed === 0 ? "Provider discovery completed." : "Discovery finished with " + failed + " provider error(s). Review the results below.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Discovery failed.");
    } finally {
      setRefreshing(false);
    }
  }

  async function createTask() {
    const prompt = taskPrompt.trim();
    if (!prompt) return;
    setTaskBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api<{ task: TaskRecord; plan: TaskPlan; executionStarted: boolean }>("/tasks/from-prompt", { method: "POST", body: JSON.stringify({ prompt }) });
      setLastPlan(result.plan);
      setTaskPrompt("");
      await load();
      setNotice("Task planned and saved as queued. Review the plan, then choose Run task to start execution.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Task planning failed. Configure a model provider before planning.");
    } finally {
      setTaskBusy(false);
    }
  }

  async function runTask(taskId: string) {
    setTaskBusy(true);
    setError("");
    try {
      await api("/tasks/" + taskId + "/run", { method: "POST", body: "{}" });
      await load();
      setNotice("Task execution accepted. Refresh the task list to see progress.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Task could not be started.");
    } finally {
      setTaskBusy(false);
    }
  }

  async function retryTask(taskId: string) {
    setTaskBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/tasks/" + taskId + "/retry", { method: "POST", body: "{}" });
      await load();
      setNotice("Retry accepted. Previously completed agents are preserved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Task retry could not be started.");
    } finally {
      setTaskBusy(false);
    }
  }

  async function cancelTask(taskId: string) {
    setTaskBusy(true);
    setError("");
    try {
      await api("/tasks/" + taskId + "/cancel", { method: "POST", body: "{}" });
      await load();
      setNotice("Cancellation requested.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Task could not be cancelled.");
    } finally {
      setTaskBusy(false);
    }
  }
  async function benchmark(model: Model) {
    const key = `${model.providerId}/${model.modelId}`;
    setRunning(key);
    setNotice("");
    setError("");
    try {
      const result = await api<{ profiles: Profile[] }>("/models/benchmark", {
        method: "POST",
        body: JSON.stringify({ providerId: model.providerId, modelId: model.modelId })
      });
      await load();
      setNotice(`Benchmark finished for ${key}. ${result.profiles.length} task profiles saved.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Benchmark failed.");
    } finally {
      setRunning(null);
    }
  }

  const freeModels = snapshot.models.filter((model) => model.tier === "free");
  const freeProviders = snapshot.providers.filter((provider) => provider.enabled && provider.tier === "free");
  const bestScore = snapshot.profiles.length ? Math.max(...snapshot.profiles.map((profile) => profile.score)) : null;

  return (
    <main className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">A</span><span>AGENT<span className="brand-light"> OS</span></span></div>
        <div className="nav-label">WORKSPACE</div>
        <a className="nav-item active" href="#overview"><span>◫</span> Overview</a>
        <a className="nav-item" href="#providers"><span>⌘</span> Model providers</a>
        <a className="nav-item" href="#catalog"><span>▦</span> Model catalog</a>
        <a className="nav-item" href="#benchmarks"><span>⌁</span> Benchmarks</a>
        <a className="nav-item" href="#tasks"><span>▤</span> Task workspace</a>
        <div className="sidebar-bottom"><span className="pulse" /> LOCAL CONTROL PLANE <small>Loopback-only · No cloud bill</small></div>
      </aside>

      <section className="main">
        <header className="topbar"><div><span className="eyebrow">AUTONOMOUS AGENT OS / CONTROL CENTER</span><h1>Model intelligence</h1><p>Discover, evaluate and route models from explicitly configured providers.</p></div><button className="button secondary" onClick={() => void load()} disabled={loading || refreshing}>↻ Refresh view</button></header>

        {error && <div className="alert error" role="alert"><strong>Connection or operation error</strong><span>{error}</span><small>Start the API locally and check its terminal output. The dashboard never substitutes sample data for live results.</small></div>}
        {notice && <div className="alert success" role="status">{notice}</div>}

        <section id="overview" className="metrics">
          <article className="metric"><span>CONFIGURED PROVIDERS</span><strong>{snapshot.providers.length}</strong><small>{freeProviders.length} enabled free route(s)</small></article>
          <article className="metric"><span>DISCOVERED MODELS</span><strong>{snapshot.models.length}</strong><small>{freeModels.length} currently classified free</small></article>
          <article className="metric"><span>SAVED BENCHMARK PROFILES</span><strong>{snapshot.profiles.length}</strong><small>Versioned task-specific results</small></article>
          <article className="metric"><span>BEST RECORDED SCORE</span><strong>{bestScore === null ? "—" : bestScore.toFixed(1)}</strong><small>{bestScore === null ? "No real benchmark recorded" : "Out of 100 · baseline-v1"}</small></article>
        </section>

        <section id="providers" className="panel">
          <div className="section-head"><div><span className="eyebrow">01 / CONNECTIVITY</span><h2>Provider health</h2><p>Only providers configured on the API server appear here.</p></div><button className="button primary" onClick={() => void discover()} disabled={refreshing}>{refreshing ? "Discovering…" : "↻ Discover models"}</button></div>
          {loading ? <div className="empty">Loading provider state…</div> : snapshot.providers.length === 0 ? <div className="empty"><strong>No provider configured</strong><span>Add a provider to the API environment. API keys must remain in server-side environment variables.</span><a href="#setup">View setup instructions ↓</a></div> : <div className="table-wrap"><table><thead><tr><th>PROVIDER</th><th>DEFAULT MODEL</th><th>TIER</th><th>STATUS</th><th>FAILURES</th></tr></thead><tbody>{snapshot.providers.map((provider) => {
            const health = snapshot.health.find((item) => item.providerId === provider.id);
            return <tr key={provider.id}><td className="strong">{provider.id}</td><td className="mono">{provider.model}</td><td><span className={`tag ${provider.tier}`}>{provider.tier}</span></td><td><span className={`status ${provider.enabled ? "online" : "off"}`}>{provider.enabled ? "Enabled" : "Disabled"}</span></td><td>{health?.consecutiveFailures ?? 0}</td></tr>;
          })}</tbody></table></div>}
        </section>

        <section className="panel">
          <div className="section-head"><div><span className="eyebrow">01 / RESILIENCE</span><h2>Model routing health</h2><p>Provider circuit breakers and recent sanitized failures. State resets when the API process restarts.</p></div><span className="subtle-count">{routingHealth.filter((item) => item.circuitOpenUntil !== null && new Date(item.circuitOpenUntil).getTime() > Date.now()).length} circuit(s) open</span></div>
          {routingHealth.length === 0 ? <div className="empty">No discovery providers configured.</div> : <div className="table-wrap"><table><thead><tr><th>PROVIDER</th><th>FAILURES</th><th>CIRCUIT</th><th>LAST ERROR</th></tr></thead><tbody>{routingHealth.map((item) => {
            const open = item.circuitOpenUntil !== null && new Date(item.circuitOpenUntil).getTime() > Date.now();
            return <tr key={item.providerId}><td className="strong">{item.providerId}</td><td>{item.consecutiveFailures}</td><td><span className={"status " + (open ? "off" : "online")}>{open ? "Open until " + time(item.circuitOpenUntil) : "Closed"}</span></td><td className="discovery-detail">{item.lastError ?? "No recent failure"}</td></tr>;
          })}</tbody></table></div>}
        </section>

        {discoveryResults.length > 0 && <section className="panel" aria-live="polite">
          <div className="section-head"><div><h2>Latest discovery results</h2><p>Live response from each configured model catalog.</p></div><span className="subtle-count">{discoveryResults.filter((item) => item.status === "ok").length} / {discoveryResults.length} healthy</span></div>
          <div className="table-wrap"><table><thead><tr><th>PROVIDER</th><th>RESULT</th><th>MODELS</th><th>DETAIL</th></tr></thead><tbody>{discoveryResults.map((item) => <tr key={item.providerId}><td className="strong">{item.providerId}</td><td><span className={"status " + (item.status === "ok" ? "online" : "off")}>{item.status}</span></td><td>{item.models.length}</td><td className="discovery-detail">{item.error ?? (item.status === "ok" ? "Catalog retrieved" : "Provider is disabled")}</td></tr>)}</tbody></table></div>
        </section>}

        <section id="catalog" className="panel">
          <div className="section-head"><div><span className="eyebrow">02 / MODEL REGISTRY</span><h2>Discovered models</h2><p>Catalog timestamp: {time(snapshot.refreshedAt)} · Cached for five minutes.</p></div><span className="subtle-count">{snapshot.models.length} models</span></div>
          {snapshot.models.length === 0 ? <div className="empty">No discovered models yet. Configure a provider, then run discovery.</div> : <div className="model-grid">{snapshot.models.map((model) => {
            const key = `${model.providerId}/${model.modelId}`;
            const profiles = snapshot.profiles.filter((profile) => profile.providerId === model.providerId && profile.modelId === model.modelId);
            return <article className="model-card" key={key}><div className="model-top"><span className="tag neutral">{model.providerId}</span><span className={`tag ${model.tier}`}>{model.tier}</span></div><h3>{model.modelId}</h3><div className="model-meta"><span>{model.contextLength ? `${model.contextLength.toLocaleString()} context` : "Context unknown"}</span><span>{profiles.length} profiles</span></div><div className="model-footer"><span className="confidence">{model.metadataConfidence} metadata</span><button className="button small" disabled={running !== null || model.tier === "paid"} onClick={() => void benchmark(model)}>{running === key ? "Running…" : "Run benchmark"}</button></div>{model.tier === "paid" && <small className="paid-note">Paid model · benchmark disabled by default</small>}</article>;
          })}</div>}
        </section>

        <section id="benchmarks" className="panel">
          <div className="section-head"><div><span className="eyebrow">03 / QUALITY SIGNAL</span><h2>Benchmark history</h2><p>Deterministic baseline checks; not a universal intelligence ranking.</p></div><span className="subtle-count">{snapshot.profiles.length} profiles</span></div>
          {snapshot.profiles.length === 0 ? <div className="empty">No benchmark profiles saved. Run a benchmark against a discovered free model to create the first real result.</div> : <div className="table-wrap"><table><thead><tr><th>MODEL</th><th>TASK</th><th>SCORE</th><th>VERSION</th><th>EVALUATED</th></tr></thead><tbody>{[...snapshot.profiles].sort((a, b) => b.evaluatedAt.localeCompare(a.evaluatedAt)).map((profile, index) => <tr key={`${profile.providerId}/${profile.modelId}/${profile.taskType}/${profile.evaluatedAt}/${index}`}><td><span className="strong">{profile.modelId}</span><small className="table-sub">{profile.providerId}</small></td><td>{profile.taskType}</td><td><strong className="score">{profile.score.toFixed(1)}</strong></td><td className="mono">{profile.benchmarkVersion}</td><td>{new Date(profile.evaluatedAt).toLocaleString()}</td></tr>)}</tbody></table></div>}
        </section>

        <section id="tasks" className="panel">
          <div className="section-head"><div><h2>Task workspace</h2><p>Live task state, agent-level execution, outputs and durable event history.</p></div><span className="subtle-count">{taskRecords.length} recent tasks · {taskRecords.filter((task) => task.status === "running").length} active</span></div>
          <label className="task-label" htmlFor="task-prompt">What should the agent team work on?</label>
          <textarea id="task-prompt" className="task-prompt" value={taskPrompt} onChange={(event) => setTaskPrompt(event.target.value)} maxLength={20000} placeholder="Describe a research, coding, analysis or writing task..." />
          <div className="task-actions"><button className="button primary" onClick={() => void createTask()} disabled={taskBusy || taskPrompt.trim().length === 0}>{taskBusy ? "Working…" : "Plan task"}</button><button className="button" onClick={() => void load()} disabled={taskBusy}>Refresh tasks</button></div>
          {lastPlan && <div className="plan-preview"><strong>{lastPlan.title}</strong><p>{lastPlan.summary}</p><span>Acceptance criteria</span><ul>{lastPlan.acceptanceCriteria.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
          <div className="task-list">{taskRecords.length === 0 ? <div className="empty">No tasks yet. Plan a task above after configuring a model provider.</div> : taskRecords.map((task) => <article className="task-card" key={task.id}>
            <div className="task-card-head"><div><strong>{task.prompt}</strong><small>{task.id} · v{task.version} · Updated {time(task.updatedAt)}</small></div><span className={"task-status " + task.status}>{task.status}</span></div>
            <div className="task-progress" aria-label={`Completed ${task.agents.filter((agent) => agent.status === "completed").length} of ${task.agents.length} agents`}>
              <div className="task-progress-copy"><span>AGENT PROGRESS</span><strong>{task.agents.filter((agent) => agent.status === "completed").length} / {task.agents.length} completed</strong></div>
              <div className="task-progress-track"><span style={{ width: `${task.agents.length ? (task.agents.filter((agent) => agent.status === "completed").length / task.agents.length) * 100 : 0}%` }} /></div>
            </div>
            <div className="agent-list">{task.agents.map((agent) => <div className="agent-row" key={agent.id}><span className="agent-name">{agent.id}</span><span className={"task-status " + agent.status}>{agent.status}</span><small className="agent-timing">{agent.startedAt ? `Started ${time(agent.startedAt)}` : "Not started"}{agent.finishedAt ? ` · Finished ${time(agent.finishedAt)}` : ""}</small>{agent.error && <small className="agent-output">{agent.error}</small>}{agent.output && <details><summary>View output</summary><pre>{agent.output}</pre></details>}</div>)}</div>
            {task.events.length > 0 && <details className="task-events"><summary>Execution timeline · {task.events.length} events</summary><ol>{task.events.slice(-12).reverse().map((event) => <li key={event.id}><time>{time(event.at)}</time><span className="event-type">{event.type}</span><p>{event.message}</p>{event.metadata && <small className="agent-timing">{[
              event.metadata.attemptId && `Attempt ${event.metadata.attemptId}`,
              event.metadata.providerId && `Provider ${event.metadata.providerId}`,
              event.metadata.model && `Model ${event.metadata.model}`,
              event.metadata.attemptedProviders && `Tried ${event.metadata.attemptedProviders.join(" → ")}`,
              event.metadata.fallbackCount !== undefined && `${event.metadata.fallbackCount} fallback(s)`,
              event.metadata.latencyMs !== undefined && `${event.metadata.latencyMs} ms`,
              event.metadata.totalTokens !== undefined && `${event.metadata.totalTokens} tokens`
            ].filter(Boolean).join(" · ")}</small>}</li>)}</ol></details>}
            <div className="task-actions">{task.status === "queued" && <button className="button small primary" disabled={taskBusy} onClick={() => void runTask(task.id)}>Run task</button>}{task.status === "failed" && <button className="button small primary" disabled={taskBusy} onClick={() => void retryTask(task.id)}>Retry failed agents</button>}{task.status === "running" && <button className="button small" disabled={taskBusy} onClick={() => void cancelTask(task.id)}>Cancel</button>}</div>
          </article>)}</div>
        </section>
        <section id="setup" className="panel setup-panel">
          <div className="eyebrow">04 / FIRST-TIME CONFIGURATION</div><h2>Connect a free model provider</h2>
          <p className="setup-intro">Provider credentials are configured on the API host, never in this browser. Choose a provider that currently offers a free tier and confirm its quota and terms before use.</p>
          <ol className="steps"><li><strong>Copy the environment template</strong><span>Start from the repository’s <code>.env.example</code>.</span></li><li><strong>Set your secret locally</strong><span>For example, define <code>OPENROUTER_API_KEY</code> in your untracked local <code>.env</code>. Never commit it or paste it into this dashboard.</span></li><li><strong>Configure both model lists</strong><span>Use the same provider ID, URL and secret variable in <code>MODEL_PROVIDERS_JSON</code> and <code>MODEL_DISCOVERY_PROVIDERS_JSON</code>. See the documented example.</span></li><li><strong>Restart the API, then discover</strong><span>Run discovery and benchmark a discovered model. Provider-reported pricing can reclassify a model as paid.</span></li></ol>
          <a className="doc-link" href="https://github.com/daoudbkabir/agent_skill/blob/feat/model-dashboard/docs/MODEL_PROVIDER_SETUP.md" target="_blank" rel="noreferrer">Open provider setup guide ↗</a>
        </section>
        <footer>AGENT OS · PRIVATE LOCAL CONTROL PLANE <span>Paid routing disabled by default · No credentials stored in browser</span></footer>
      </section>
    </main>
  );
}
