# Model Gateway (Milestone 3)

The API now contains an internal, provider-neutral model gateway. It speaks the OpenAI-compatible Chat Completions protocol and does not require a provider SDK.

## Safety defaults

- Only providers explicitly listed in `MODEL_PROVIDERS_JSON` can be used.
- Providers marked `free` are preferred before any `paid` provider.
- Paid providers are excluded unless `MODEL_GATEWAY_ALLOW_PAID=true` is explicitly set by the operator.
- A requested provider must be enabled and eligible; asking for a paid provider while paid routing is disabled is rejected.
- API credentials are read from named environment variables. Credentials are never returned by provider listing or health inspection.
- Remote provider URLs must use HTTPS. Plain HTTP is accepted only for localhost development.
- Provider calls have a timeout, bounded retry count, fallback routing, and an in-memory circuit breaker.
- The gateway is not exposed as an unauthenticated HTTP endpoint. It remains an internal service until authentication, authorization, quotas, and approval enforcement are implemented.

## Configuration

Set `MODEL_PROVIDERS_JSON` to a JSON array. Example (placeholder only; replace with a provider you have explicitly chosen):

```json
[
  {
    "id": "local-openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "model": "your-local-model",
    "tier": "free",
    "enabled": true,
    "priority": 10
  },
  {
    "id": "example-hosted-free",
    "baseUrl": "https://provider.example/v1",
    "model": "provider-model-id",
    "apiKeyEnv": "EXAMPLE_PROVIDER_API_KEY",
    "tier": "free",
    "enabled": true,
    "priority": 20
  }
]
```

Do not copy placeholder domains or model IDs into production. Put actual credentials only in the process environment or deployment secret store, never in this JSON or source control.

| Environment variable | Default | Purpose |
|---|---:|---|
| `MODEL_PROVIDERS_JSON` | `[]` | Explicit provider registry |
| `MODEL_GATEWAY_ALLOW_PAID` | `false` | Operator opt-in for paid routes |
| `MODEL_GATEWAY_TIMEOUT_MS` | `30000` | Per-request timeout |
| `MODEL_GATEWAY_MAX_RETRIES` | `1` | Retries per provider for transient failures |
| `MODEL_GATEWAY_CIRCUIT_FAILURES` | `3` | Consecutive failures before opening a circuit |
| `MODEL_GATEWAY_CIRCUIT_COOLDOWN_MS` | `30000` | Circuit-open cooldown |

## Current limitations

- Provider health and circuit state are process-local and reset on restart.
- Only OpenAI-compatible `POST /chat/completions` is implemented.
- Streaming, tool/function calling, embeddings, provider-specific adapters, token/cost accounting, and persistent provider health are not implemented.
- No public model endpoint is registered yet. Do not expose this service until authentication, per-user authorization, rate limits, audit logging, and approval policy are ready.

## Verification

Run from the repository root:

```bash
npm run typecheck
npm test
npm run build
```
