# Model provider setup (free-first)

The dashboard reads the API's configured provider list. It does not collect, store, or transmit API keys from the browser.

## Security rules

- Keep the API bound to `127.0.0.1`. The current task/model routes do not have user authentication; do not expose them on a LAN or public interface.
- Put credentials only in the API host's local, untracked `.env` file. Never commit `.env`, paste a key into an issue, or enter a key in the dashboard.
- Paid model routing and paid benchmarking are disabled unless the operator explicitly changes the server configuration. Keep `MODEL_GATEWAY_ALLOW_PAID=false`.
- Free-tier eligibility and quotas can change. Verify the provider's current terms and model pricing before configuring it. A provider-reported non-zero model price is classified as paid by discovery.
- Do not bypass provider rate limits or account restrictions.

## Configure an OpenAI-compatible provider

This is an example configuration shape, not a claim that a specific model is currently free. Check the provider's live catalog and pricing first.

1. Copy `.env.example` to `.env` in the repository root.
2. Obtain a provider API key through its official account flow, if the selected free route requires one.
3. Set the secret variable in the local `.env`, e.g. `OPENROUTER_API_KEY=...`.
4. Add the same provider ID, HTTPS base URL, credential variable and tier to both lists below. Replace the model placeholder with an exact model ID returned by that provider's `GET /models` endpoint.

Gateway configuration:

```dotenv
MODEL_PROVIDERS_JSON=[{"id":"openrouter","baseUrl":"https://openrouter.ai/api/v1","model":"EXACT_MODEL_ID_FROM_CATALOG","apiKeyEnv":"OPENROUTER_API_KEY","tier":"free","enabled":true,"priority":10}]
```

Discovery configuration:

```dotenv
MODEL_DISCOVERY_PROVIDERS_JSON=[{"id":"openrouter","baseUrl":"https://openrouter.ai/api/v1","apiKeyEnv":"OPENROUTER_API_KEY","tier":"free","enabled":true,"priority":10}]
```

5. Restart the API process. Do not add credentials to Vite variables; Vite variables are browser-visible.
6. Open the dashboard, select **Discover models**, verify the discovered model's pricing tier, and run a benchmark only against a model classified free.

## Endpoints used by the dashboard

- `GET /models/providers` — configured provider metadata and process-local health.
- `GET /models/catalog` — cached discovered model catalog.
- `POST /models/discover` — refresh provider catalogs.
- `GET /models/benchmarks` — persisted benchmark profiles.
- `POST /models/benchmark` — execute the fixed baseline suite against a discovered model.

The benchmark is a deterministic smoke baseline, not a comprehensive intelligence evaluation. A score must only be treated as a result after the endpoint has completed successfully against the live provider. CI tests use mocks and are not live model benchmarks.
