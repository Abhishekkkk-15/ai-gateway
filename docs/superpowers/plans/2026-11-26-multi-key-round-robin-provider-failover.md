# Multi-Key Round Robin & Cross-Provider Model Failover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable multi-API-key round-robin rotation on `429` rate limits and automatic cross-provider failover for models sharing an alias or model ID, with runtime on/off toggles in a new Web Settings page.

**Architecture:** Extend Neon Postgres with `provider_keys` and `gateway_settings` tables plus `models.priority` (and drop the unique constraint on `models.custom_alias`). `RoutingCache` maintains per-provider round-robin cursors, in-memory `429` cooldowns, and ordered multi-route resolution (`resolveRoutes`). A centralized `executeWithFailover` helper wraps all `/v1/*` upstream calls, while `/api/admin/settings` and `/settings` let admins toggle both features at runtime.

**Tech Stack:** TypeScript, Fastify, Drizzle ORM (`@neondatabase/serverless`), React, TanStack Query, Vitest.

**Spec:** [2026-11-26-multi-key-round-robin-provider-failover-design.md](file:///D:/js/ai-gateway/docs/superpowers/specs/2026-11-26-multi-key-round-robin-provider-failover-design.md)

## Global Constraints
- Preserve backward compatibility with `providers.encrypted_api_key` when `provider_keys` has no rows for a provider.
- All schema changes in `packages/db/src/migrate.ts` must be idempotent (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`).
- Never fail over on `400`, `404`, or `422` client payload errors.
- Streaming routes must inspect `upstreamResponse.status` before piping the stream to `reply.send(...)`.
- Never return plaintext decrypted provider API keys from any admin endpoint.
- Git commit author: `Abhishek Jangid <mrabhi748@gmail.com>`.

## Review Focus
1. **Explicit slug vs shared alias/modelId:** Requesting `groq/llama-3.3-70b-versatile` (exact slug) must pin to Groq and NOT fail over to NVIDIA; requesting `llama-3.3-70b` (shared alias) or `llama-3.3-70b-versatile` (short name) fails over across providers when enabled. *(Pinned in Task 2 tests)*
2. **All keys in `429` cooldown when provider failover is disabled:** Must immediately return the upstream `429` error without looping infinitely. *(Pinned in Task 3 tests)*
3. **Malformed `400`/`404`/`422` client request:** Must not retry other keys or other providers. *(Pinned in Task 3 tests)*
4. **Legacy single-key provider (`providers.encrypted_api_key` only):** Must still resolve and authenticate when `provider_keys` is empty. *(Pinned in Task 2 tests)*
5. **`Retry-After` header parsing:** Numeric seconds (`"5"`) sets 5s cooldown; missing/invalid header falls back to `settings.keyCooldownSeconds`. *(Pinned in Task 2 tests)*

---

### Task 1: Core Types & Database Schema (`packages/core`, `packages/db`)

**Files:**
- Modify: `packages/core/src/types.ts`
- Modify: `packages/db/src/schema.ts`
- Modify: `packages/db/src/migrate.ts`
- Test: `packages/db/tests/schema.test.ts`

**Interfaces:**
- Produces:
  - `UnifiedModel.priority?: number`
  - `GatewaySettings` (`{ enableKeyRotation: boolean; enableProviderFailover: boolean; keyCooldownSeconds: number }`)
  - `ProviderKeyEntry` (`{ id: string; providerId: string; label: string; apiKey: string; isEnabled: boolean; cooldownUntil: number }`)
  - `providerKeysTable`, `gatewaySettingsTable`, `modelsTable.priority` in `@ai-gateway/db`

- [ ] **Step 1: Write failing schema assertions in `packages/db/tests/schema.test.ts`**
  Add assertions verifying `providerKeysTable`, `gatewaySettingsTable`, and `modelsTable.priority` are exported from `@ai-gateway/db` and that `modelsTable.customAlias` is not unique.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm vitest run packages/db/tests/schema.test.ts`
  Expected: FAIL (`providerKeysTable` / `gatewaySettingsTable` / `priority` undefined).
- [ ] **Step 3: Update `packages/core/src/types.ts`, `packages/db/src/schema.ts`, and `packages/db/src/migrate.ts`**
  - In `packages/core/src/types.ts`: add `priority?: number` to `UnifiedModel`; export `GatewaySettings` and `ProviderKeyEntry`.
  - In `packages/db/src/schema.ts`: add `priority: integer('priority').notNull().default(100)` to `modelsTable` and remove `.unique()` from `customAlias`; add `providerKeysTable` and `gatewaySettingsTable` with `Row`/`InsertRow` types.
  - In `packages/db/src/migrate.ts`: add `CREATE TABLE IF NOT EXISTS provider_keys (...)`, `CREATE TABLE IF NOT EXISTS gateway_settings (...)`, `ALTER TABLE models ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 100`, and `ALTER TABLE models DROP CONSTRAINT IF EXISTS models_custom_alias_key`.
- [ ] **Step 4: Run schema test and typecheck**
  Run: `pnpm vitest run packages/db/tests/schema.test.ts && pnpm --filter @ai-gateway/core typecheck && pnpm --filter @ai-gateway/db typecheck`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(db,core): add provider_keys, gateway_settings, and model priority schema"`

---

### Task 2: RoutingCache Multi-Route Resolution, Key Pool, Cooldowns & Settings

**Files:**
- Modify: `apps/gateway/src/cache/routing-cache.ts`
- Test: `apps/gateway/tests/routing-cache.test.ts`

**Interfaces:**
- Consumes: `UnifiedModel.priority`, `GatewaySettings`, `ProviderKeyEntry`, `providerKeysTable`, `gatewaySettingsTable`
- Produces:
  - `RoutingCache.resolveRoutes(slugOrAlias: string): ResolvedRoute[]`
  - `RoutingCache.resolveModel(slugOrAlias: string): ResolvedRoute | null` (returns `resolveRoutes(slugOrAlias)[0] ?? null`)
  - `RoutingCache.acquireProviderKey(providerId: string, excludeKeyIds?: Set<string>): { keyId: string; apiKey: string } | null`
  - `RoutingCache.markKeyCooldown(providerId: string, keyId: string, retryAfterHeader?: string | null): void`
  - `RoutingCache.getSettings(): GatewaySettings`
  - `RoutingCache.updateSettingsInMemory(settings: GatewaySettings): void`
  - `RoutingCache.getProviderKeyStatuses(providerId: string): Array<{ id: string; label: string; isEnabled: boolean; cooldownUntil: number }>`
  - `RoutingCache.setSettingsForTesting(settings: Partial<GatewaySettings>): void`
  - `RoutingCache.setProviderKeysForTesting(providerId: string, keys: Array<{ id: string; label: string; apiKey: string; isEnabled?: boolean }>): void`

- [ ] **Step 1: Write failing tests in `apps/gateway/tests/routing-cache.test.ts`**
  Add tests for:
  1. Multiple providers sharing `customAlias` (and short name) sorted by `model.priority ASC`.
  2. Exact slug match (`groq/llama-3.3-70b-versatile`) returns only 1 route even when `enableProviderFailover` is `true`.
  3. `enableProviderFailover = false` limits `resolveRoutes` to 1 route.
  4. Round-robin key rotation across multiple keys for a provider, and `enableKeyRotation = false` always returning the first key.
  5. `markKeyCooldown` with `Retry-After: "5"` vs `null` (defaults to `keyCooldownSeconds`), skipping cooled-down keys until expiry.
  6. Legacy `providers.encryptedApiKey` still works when `providerKeysTable` has 0 rows.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm vitest run apps/gateway/tests/routing-cache.test.ts`
  Expected: FAIL (`resolveRoutes` / `acquireProviderKey` not defined).
- [ ] **Step 3: Implement multi-route resolution, key pool, cooldowns, and settings in `apps/gateway/src/cache/routing-cache.ts`**
  - Hydrate `providerKeysTable` (safely catching if mock DB doesn't implement it) and `gatewaySettingsTable` (row `'default'`).
  - Store `aliasesMap`, `modelIdMap`, `shortNameMap` as `Map<string, string[]>` (arrays of slugs).
  - Implement `resolveRoutes`, `acquireProviderKey`, `markKeyCooldown`, `getSettings`, `updateSettingsInMemory`, `getProviderKeyStatuses`, and testing hooks.
- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm vitest run apps/gateway/tests/routing-cache.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(gateway): add multi-route failover, key round-robin, and cooldowns to RoutingCache"`

---

### Task 3: Centralized Failover Executor (`apps/gateway/src/services/failover.ts`)

**Files:**
- Create: `apps/gateway/src/services/failover.ts`
- Test: `apps/gateway/tests/failover.test.ts`

**Interfaces:**
- Consumes: `RoutingCache.acquireProviderKey`, `RoutingCache.markKeyCooldown`, `RoutingCache.getSettings`, `ResolvedRoute`
- Produces:
  - `executeWithFailover(params: { routingCache: RoutingCache; routes: ResolvedRoute[]; execute: (route: ResolvedRoute, provider: ProviderConfig) => Promise<Response>; signal?: AbortSignal }): Promise<{ response: Response; route: ResolvedRoute }>`

- [ ] **Step 1: Write failing unit tests in `apps/gateway/tests/failover.test.ts`**
  Test cases:
  1. Key 1 returns `429` (`Retry-After: 10`), Key 2 returns `200` -> marks Key 1 cooldown and returns Key 2's `200` response.
  2. All keys on Provider A return `429`, Provider B returns `200` -> fails over to Provider B.
  3. Provider A returns `503`, Provider B returns `200` -> fails over to Provider B.
  4. All keys on Provider A return `429` and `enableProviderFailover` is `false` -> returns the `429` response cleanly without infinite loop.
  5. Client payload error `400` -> returns `400` immediately without retrying next key or provider.
  6. Client `AbortError` -> rethrows immediately without failover.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm vitest run apps/gateway/tests/failover.test.ts`
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement `executeWithFailover` in `apps/gateway/src/services/failover.ts`**
  Iterate `routes`, acquire keys via `acquireProviderKey`, handle `429`/`401`/`403`/`502`/`503`/`504`/network errors, and short-circuit on `2xx` or `400`/`404`/`422` or `AbortError`.
- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm vitest run apps/gateway/tests/failover.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(gateway): add executeWithFailover service for key rotation and provider failover"`

---

### Task 4: Wire `executeWithFailover` into `/v1/*` Routes

**Files:**
- Modify: `apps/gateway/src/routes/v1/chat.ts`
- Modify: `apps/gateway/src/routes/v1/embeddings.ts`
- Modify: `apps/gateway/src/routes/v1/images.ts`
- Modify: `apps/gateway/src/routes/v1/moderations.ts`
- Modify: `apps/gateway/src/routes/v1/audio.ts`
- Modify: `apps/gateway/src/routes/v1/responses.ts`
- Modify: `apps/gateway/src/services/responses-engine.ts`
- Test: `apps/gateway/tests/v1-failover.test.ts`

**Interfaces:**
- Consumes: `RoutingCache.resolveRoutes`, `executeWithFailover`
- Produces: End-to-end `/v1/*` key rotation and cross-provider failover with accurate telemetry attribution (`route.model.slug`, `route.provider.id`).

- [ ] **Step 1: Write failing integration tests in `apps/gateway/tests/v1-failover.test.ts`**
  Using `buildServer({ skipDbHydration: true })` and mocked `fetch` / adapter:
  1. `POST /v1/chat/completions` with shared alias `'llama-3.3-70b'`: Groq Key 1 returns `429`, Groq Key 2 returns `200` -> returns `200` and second call used Key 2's Authorization header.
  2. `POST /v1/chat/completions` with shared alias `'llama-3.3-70b'`: Groq returns `429`, NVIDIA returns `200` -> returns `200` from NVIDIA.
  3. `POST /v1/chat/completions` with `enableKeyRotation = false` and `enableProviderFailover = false`: Groq Key 1 returns `429` -> returns `429` directly.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm vitest run apps/gateway/tests/v1-failover.test.ts`
  Expected: FAIL (`429` returned instead of retrying/failing over).
- [ ] **Step 3: Update `/v1/*` routes and `responses-engine.ts` to use `resolveRoutes` + `executeWithFailover`**
  Ensure `upstreamPayload.model` is set per-attempt to `attemptRoute.model.id` (critical when two providers have different `modelId`s for the same `customAlias`) and telemetry logs the winning `route.model.slug` and `route.provider.id`.
- [ ] **Step 4: Run all gateway tests**
  Run: `pnpm vitest run apps/gateway/tests/`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(gateway): wire key rotation and provider failover into all /v1 routes"`

---

### Task 5: Admin API Routes for Settings, Provider Keys, and Model Priority

**Files:**
- Create: `apps/gateway/src/routes/admin/settings.ts`
- Modify: `apps/gateway/src/server.ts`
- Modify: `apps/gateway/src/routes/admin/providers.ts`
- Modify: `apps/gateway/src/routes/admin/models.ts`
- Test: `apps/gateway/tests/admin-failover.test.ts`

**Interfaces:**
- Consumes: `gatewaySettingsTable`, `providerKeysTable`, `modelsTable.priority`, `RoutingCache`
- Produces:
  - `GET /api/admin/settings` -> `{ settings: GatewaySettings }`
  - `PUT /api/admin/settings` -> `{ message: string; settings: GatewaySettings }`
  - `GET /api/admin/providers/:id/keys` -> `{ keys: Array<{ id, providerId, label, prefix, isEnabled, cooldownUntil, createdAt }> }`
  - `POST /api/admin/providers/:id/keys` (`{ label, apiKey, isEnabled? }`) -> `201`
  - `PATCH /api/admin/providers/:id/keys/:keyId` (`{ label?, isEnabled? }`)
  - `DELETE /api/admin/providers/:id/keys/:keyId`
  - `POST /api/admin/models` & `PATCH /api/admin/models/*` accept `priority` (`number`) and allow duplicate `customAlias`

- [ ] **Step 1: Write failing tests in `apps/gateway/tests/admin-failover.test.ts`**
  Test `GET/PUT /api/admin/settings` updating `RoutingCache` settings in memory and `GET /api/admin/providers/:id/keys` returning masked prefixes without plaintext keys.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm vitest run apps/gateway/tests/admin-failover.test.ts`
  Expected: FAIL (404 Not Found).
- [ ] **Step 3: Implement `settings.ts`, register it in `server.ts`, add key-pool endpoints in `providers.ts`, and update `models.ts`**
- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm vitest run apps/gateway/tests/admin-failover.test.ts apps/gateway/tests/admin-api.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(gateway): add admin endpoints for gateway settings, provider key pools, and model priority"`

---

### Task 6: Web Settings Page, API Client & Navigation (`apps/web`)

**Files:**
- Modify: `apps/web/src/lib/api.ts`
- Create: `apps/web/src/pages/SettingsPage.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/components/layout/AppSidebar.tsx`
- Test: `apps/web/tests/settings-page.test.tsx`

**Interfaces:**
- Consumes: `GET/PUT /api/admin/settings`, `GET/POST/PATCH/DELETE /api/admin/providers/:id/keys`, `priority` on `ModelView`
- Produces: `/settings` route with toggles for `enableKeyRotation`, `enableProviderFailover`, and `keyCooldownSeconds`.

- [ ] **Step 1: Write failing test in `apps/web/tests/settings-page.test.tsx`**
  Render `SettingsPage` with mocked `api.getSettings` and `api.updateSettings`, verify both switches and cooldown input render and toggling calls `api.updateSettings`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm vitest run apps/web/tests/settings-page.test.tsx`
  Expected: FAIL (`SettingsPage` not found).
- [ ] **Step 3: Update `api.ts`, create `SettingsPage.tsx`, and wire `/settings` in `App.tsx` and `AppSidebar.tsx`**
- [ ] **Step 4: Run test & web typecheck**
  Run: `pnpm vitest run apps/web/tests/settings-page.test.tsx && pnpm --filter @ai-gateway/web typecheck`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(web): add Settings page with key rotation and provider failover toggles"`

---

### Task 7: Web Providers Key Pool UI & Models Priority UI (`apps/web`)

**Files:**
- Modify: `apps/web/src/pages/ProvidersPage.tsx`
- Modify: `apps/web/src/pages/ModelsPage.tsx`
- Modify: `apps/web/src/components/models/AddModelDialog.tsx`
- Modify: `apps/web/tests/pages.test.tsx`

**Interfaces:**
- Consumes: `api.getProviderKeys`, `api.addProviderKey`, `api.updateProviderKey`, `api.deleteProviderKey`, `ModelView.priority`
- Produces: Multi-key pool management UI in `ProvidersPage` and priority + shared-alias UI in `ModelsPage` / `AddModelDialog`.

- [ ] **Step 1: Update `apps/web/tests/pages.test.tsx` with mocks/assertions for `priority` on `ModelsPage` and key pool rendering**
- [ ] **Step 2: Update `ProvidersPage.tsx`, `ModelsPage.tsx`, and `AddModelDialog.tsx`**
  - `ProvidersPage`: Show an inline/collapsible **API Key Pool** section per provider with masked key prefixes, labels, active/cooldown badges, enable/disable switches, "Add Key" form, and "Delete".
  - `ModelsPage` & `AddModelDialog`: Add `Priority` numeric input (default `100`, lower = higher priority) and helper note explaining that sharing the same `Custom Alias` across providers enables automatic failover.
- [ ] **Step 3: Run full monorepo tests, typecheck, and web build**
  Run: `pnpm test && pnpm typecheck && pnpm --filter @ai-gateway/web build`
  Expected: All test suites pass, zero typecheck errors, Vite build succeeds.
- [ ] **Step 4: Commit**
  `git commit --author="Abhishek Jangid <mrabhi748@gmail.com>" -m "feat(web): add multi-key pool UI in ProvidersPage and priority/shared-alias support in ModelsPage"`
