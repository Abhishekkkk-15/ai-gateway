# Design Spec: Multi-Key Round Robin & Cross-Provider Model Failover

**Date:** 2026-11-26  
**Status:** Draft (Pending Approval)  
**Author:** Antigravity  

---

## 1. Intent & Why

Currently, the AI Gateway maps each model alias/ID to a single `(provider, model)` route and stores a single API key per provider. Under real workloads, a single upstream API key hits `429 Too Many Requests` rate limits quickly, and an outage or throttling on one provider (e.g., Groq) blocks requests even when another configured provider (e.g., NVIDIA NIM or Together) serves the exact same model.

This feature adds:
1. **Multi-Key Round Robin on Rate Limit:** Multiple API keys per provider rotated in round-robin order, with automatic per-key cooldown when upstream returns `429` and immediate retry using the next healthy key.
2. **Same Model, Different Provider Failover:** Multiple providers serving the same logical model or shared `custom_alias` ordered by `priority`, failing over automatically when all keys on the primary provider are rate-limited or returning `5xx`.
3. **Web Settings Controls:** Dedicated toggles in a new **Settings** page (`/settings`) allowing administrators to turn both features on or off independently and adjust the default `429` cooldown duration.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Support multiple encrypted API keys per provider (`provider_keys` table) while staying 100% backward-compatible with `providers.encrypted_api_key`.
- Rotate keys within a provider using an in-memory round-robin cursor, skipping keys in `429` cooldown (respecting `Retry-After` headers when present).
- Allow multiple models across different providers to share a `custom_alias` (or match by `modelId`/short name) and order them by `priority` (lower number = higher priority).
- Centralize key rotation and provider failover in a single `executeWithFailover` helper used across `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/images/generations`, `/v1/moderations`, and `/v1/audio/*`.
- Provide a `/settings` page in the web dashboard backed by `gateway_settings` in Postgres to toggle **Key Rotation** and **Provider Failover** on/off at runtime.

### Non-Goals
- Mid-stream failover after SSE chunks have already begun streaming to the client.
- Cross-instance distributed rate-limit state (Redis). In-memory per-instance `RoutingCache` state is sufficient for the single-instance deployment target.

### Anti-Goals
- Do **not** fail over on `400`, `404`, or `422` client payload errors (retrying malformed prompts across providers wastes latency and masks user errors).
- Do **not** expose raw decrypted API keys in any admin API response or UI component.

---

## 3. Constraints

- **Idempotent Neon Postgres Migrations:** `packages/db/src/migrate.ts` uses `CREATE TABLE IF NOT EXISTS` at startup. Adding `provider_keys`, `gateway_settings`, `models.priority`, and dropping the `UNIQUE` constraint on `models.custom_alias` must be idempotent (`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `ALTER TABLE ... DROP CONSTRAINT IF EXISTS`).
- **Pre-Stream Inspection:** Streaming routes (`/v1/chat/completions`, `/v1/responses`) must inspect `upstreamResponse.status` *before* handing the stream to Fastify's `reply.send(...)` so `429`/`5xx` responses can be retried cleanly.

---

## 4. Approaches Considered

### Approach A: Normalized `provider_keys` Pool + Shared `custom_alias` & `priority` on `models` *(Selected)*
- **How:** Add `provider_keys` and `gateway_settings` tables, drop `UNIQUE` on `models.custom_alias`, and add `models.priority`. `RoutingCache` resolves an ordered `ResolvedRoute[]` and rotates healthy keys per provider.
- **Pros:** Reuses existing `ProvidersPage` and `ModelsPage` workflows with minimal friction; individual keys can be labeled, toggled, and revoked cleanly; zero extra "group" entities required.
- **Cons:** Sharing a `custom_alias` requires users to type the same alias string on two models (mitigated by clear UI helper text and alias suggestions).

### Approach B: `JSONB` Key Array on `providers` + Dedicated `model_groups` Tables *(Rejected)*
- **How:** Store keys in a `JSONB` array on `providers` and introduce `model_groups` + `model_group_targets` tables.
- **Pros:** Keeps `models.custom_alias` unique.
- **Cons:** Extra CRUD endpoints and a separate management UI for groups; managing individual key labels and enabled states inside a `JSONB` array is awkward.

---

## 5. Architecture & Design

### 5.1 Database Schema (`packages/db`)
1. **`provider_keys` table**:
   - `id` (`TEXT PRIMARY KEY`), `provider_id` (`TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE`), `label` (`TEXT NOT NULL`), `encrypted_api_key` (`TEXT NOT NULL`), `is_enabled` (`BOOLEAN NOT NULL DEFAULT TRUE`), `created_at`, `updated_at`.
2. **`models` table updates**:
   - Drop `UNIQUE` constraint on `custom_alias` (`DROP CONSTRAINT IF EXISTS models_custom_alias_key`).
   - Add `priority` (`INTEGER NOT NULL DEFAULT 100`).
3. **`gateway_settings` table**:
   - `id` (`TEXT PRIMARY KEY`, singleton row `'default'`), `enable_key_rotation` (`BOOLEAN NOT NULL DEFAULT TRUE`), `enable_provider_failover` (`BOOLEAN NOT NULL DEFAULT TRUE`), `key_cooldown_seconds` (`INTEGER NOT NULL DEFAULT 60`), `updated_at`.

### 5.2 RoutingCache & Key Pool (`apps/gateway/src/cache/routing-cache.ts`)
- **Settings State:** Holds `settings = { enableKeyRotation, enableProviderFailover, keyCooldownSeconds }` hydrated from `gateway_settings` (defaults to `true`, `true`, `60` when DB is absent).
- **Key Pool State:** Each enabled provider builds a `ProviderKeyEntry[]` from enabled `provider_keys` rows, falling back to (or prepending if distinct) `providers.encrypted_api_key` if no `provider_keys` exist. Each entry tracks `cooldownUntil: number` in memory.
- **Multi-Route Resolution (`resolveRoutes(slugOrAlias): ResolvedRoute[]`):**
  - Exact `slug` match -> `[route]` (specific provider explicitly requested by slug, e.g. `groq/llama-3.3-70b-versatile`).
  - `custom_alias`, `modelId`, or short name match -> collects all enabled matching routes sorted by `model.priority ASC`, then `model.slug ASC`.
  - If `settings.enableProviderFailover` is `false`, returns only `[routes[0]]`.
- **Key Selection (`acquireProviderKey(providerId, triedKeyIds)`):**
  - If `settings.enableKeyRotation` is `false`, returns only the first enabled key (unless already tried).
  - If `true`, advances the provider's round-robin cursor and selects the next enabled key not in `triedKeyIds` and with `cooldownUntil <= now`.
- **Cooldown Recording (`markKeyCooldown(providerId, keyId, retryAfterHeader)`):**
  - Parses `Retry-After` (seconds or HTTP date) if provided; otherwise uses `settings.keyCooldownSeconds * 1000`.

### 5.3 Centralized Failover Executor (`apps/gateway/src/services/failover.ts`)
- `executeWithFailover({ routingCache, routes, execute, isRetryableStatus })`:
  1. Iterates through `routes` (1 route if failover is off, multiple if on).
  2. For each route, attempts up to `maxKeysForProvider` healthy keys via `acquireProviderKey`.
  3. On `429`: calls `markKeyCooldown(...)` and immediately retries the next key on the same provider; if no healthy keys remain, moves to the next route/provider.
  4. On `502`/`503`/`504` or fetch network error (excluding `AbortError` from client disconnect): retries next key/provider.
  5. On `401`/`403`: if another key exists on the provider, tries it; otherwise moves to the next provider.
  6. On `2xx` or `400`/`404`/`422`: returns immediately without further retries.

### 5.4 Admin API (`apps/gateway/src/routes/admin/`)
- `GET /api/admin/settings` & `PUT /api/admin/settings`: Read/update `gateway_settings` and refresh `routingCache` settings immediately.
- `GET /api/admin/providers/:id/keys`, `POST /api/admin/providers/:id/keys`, `PATCH /api/admin/providers/:id/keys/:keyId`, `DELETE /api/admin/providers/:id/keys/:keyId`: Manage a provider's key pool (returning only masked prefixes like `gsk_...1234`, never plaintext keys) and re-hydrate `routingCache`.
- `POST /api/admin/models` & `PATCH /api/admin/models/*`: Accept `priority` (`number`) and allow non-unique `customAlias`.

### 5.5 Web Dashboard (`apps/web`)
- **Settings Page (`/settings`):** Added to `AppSidebar` (`NAV_ITEMS`) and `App.tsx`. Contains switches for:
  - *Multi-Key Round Robin & 429 Cooldown* (`enableKeyRotation`)
  - *Cross-Provider Model Failover* (`enableProviderFailover`)
  - *Default 429 Cooldown (seconds)* (`keyCooldownSeconds`)
- **Providers Page (`ProvidersPage.tsx`):** Adds an inline/collapsible **API Key Pool** list per provider showing key label, masked prefix, enabled switch, active/cooldown status, "Add Key", and "Remove".
- **Models Page (`ModelsPage.tsx`):** Adds `Priority` input to Add/Edit dialogs and clarifies that multiple providers' models can share the same `customAlias` for failover.

---

## 6. Verification Plan
- Unit tests for `RoutingCache`: multi-route resolution ordering by `priority`, round-robin key cursor, `429` cooldown skipping, and feature toggles (`enableKeyRotation = false`, `enableProviderFailover = false`).
- Integration tests for `executeWithFailover` / `/v1/chat/completions`: `429` on Key 1 -> succeeds on Key 2; all keys `429` on Provider A -> succeeds on Provider B; both toggles disabled -> no retry/failover; `400` -> no failover.
- Admin API tests for `/api/admin/settings` and `/api/admin/providers/:id/keys`.
- Web UI tests for `SettingsPage` and updated `ProvidersPage` / `ModelsPage`.
