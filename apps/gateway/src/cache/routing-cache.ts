import type {
  ProviderConfig,
  UnifiedModel,
  GatewayKeyMetadata,
  ProviderAdapter,
  GatewaySettings,
  ProviderKeyEntry,
} from '@ai-gateway/core';
import { ProviderRegistry } from '@ai-gateway/core';
import type { DbClient } from '@ai-gateway/db';
import {
  providersTable,
  providerKeysTable,
  modelsTable,
  gatewayKeysTable,
  gatewaySettingsTable,
  decryptSecret,
  hashGatewayKey,
  eq,
} from '@ai-gateway/db';

export interface ResolvedRoute {
  model: UnifiedModel;
  provider: ProviderConfig;
  adapter: ProviderAdapter;
}

export interface KnownModelMeta {
  slug: string;
  modelId: string;
  providerId: string;
  isModelEnabled: boolean;
  isProviderEnabled: boolean;
}

export class RoutingCache {
  private db: DbClient | null = null;
  private masterSecret: string;
  private registry: ProviderRegistry;

  private providersMap = new Map<string, ProviderConfig>();
  private providerKeysMap = new Map<string, ProviderKeyEntry[]>();
  private keyCursors = new Map<string, number>();
  private modelsMap = new Map<string, ResolvedRoute>();
  private aliasesMap = new Map<string, string[]>(); // alias -> slugs[]
  private modelIdMap = new Map<string, string[]>(); // model.id -> slugs[]
  private shortNameMap = new Map<string, string[]>(); // short name -> slugs[]
  private knownModelsMap = new Map<string, KnownModelMeta>(); // slug -> status metadata
  private gatewayKeysMap = new Map<string, GatewayKeyMetadata>(); // SHA-256 hash -> metadata
  private settings: GatewaySettings = {
    enableKeyRotation: true,
    enableProviderFailover: true,
    keyCooldownSeconds: 60,
  };

  constructor(db: DbClient | null, masterSecret: string, registry: ProviderRegistry) {
    this.db = db;
    this.masterSecret = masterSecret;
    this.registry = registry;
  }

  setDb(db: DbClient | null): void {
    this.db = db;
  }

  async hydrate(): Promise<void> {
    if (!this.db) return;

    try {
      // 1. Fetch all providers from DB to know enabled vs disabled state
      const allDbProviders = await this.db.select().from(providersTable);
      const enabledProvidersMap = new Map<string, ProviderConfig>();
      const providerStatusMap = new Map<string, boolean>();

      for (const row of allDbProviders) {
        providerStatusMap.set(row.id, row.isEnabled);
        if (!row.isEnabled) continue;

        let decryptedKey = '';
        if (row.encryptedApiKey && row.encryptedApiKey.trim()) {
          try {
            decryptedKey = decryptSecret(row.encryptedApiKey, this.masterSecret);
          } catch (err) {
            console.error(`[RoutingCache] Failed to decrypt key for provider ${row.id}:`, err);
          }
        }

        enabledProvidersMap.set(row.id, {
          id: row.id,
          name: row.name,
          adapterType: row.adapterType,
          baseUrl: row.baseUrl || undefined,
          apiKey: decryptedKey,
          extraHeaders: row.extraHeaders || undefined,
          customOptions: row.customOptions || undefined,
          isEnabled: row.isEnabled,
        });
      }

      // 1b. Fetch gateway settings (optional if table not mocked)
      let freshSettings: GatewaySettings = { ...this.settings };
      try {
        const settingsRows = await this.db.select().from(gatewaySettingsTable);
        const row = Array.isArray(settingsRows)
          ? settingsRows.find((r) => r && r.id === 'default' && typeof r.enableKeyRotation === 'boolean')
          : undefined;
        if (row) {
          freshSettings = {
            enableKeyRotation: row.enableKeyRotation,
            enableProviderFailover: row.enableProviderFailover,
            keyCooldownSeconds: Math.max(1, Number(row.keyCooldownSeconds) || 60),
          };
        }
      } catch {
        // Keep current settings if table unavailable
      }

      // 1c. Fetch provider key pools and preserve active cooldowns
      const existingCooldowns = new Map<string, number>();
      for (const entries of this.providerKeysMap.values()) {
        for (const entry of entries) {
          if (entry.cooldownUntil > Date.now()) {
            existingCooldowns.set(entry.id, entry.cooldownUntil);
          }
        }
      }

      const freshProviderKeys = new Map<string, ProviderKeyEntry[]>();
      try {
        const keyPoolRows = await this.db.select().from(providerKeysTable);
        if (Array.isArray(keyPoolRows)) {
          for (const row of keyPoolRows) {
            if (!row || !row.id || !row.providerId || typeof row.label !== 'string' || !row.encryptedApiKey) {
              continue;
            }
            if (!enabledProvidersMap.has(row.providerId)) continue;
            try {
              const decrypted = decryptSecret(row.encryptedApiKey, this.masterSecret);
              if (!decrypted) continue;
              const list = freshProviderKeys.get(row.providerId) || [];
              list.push({
                id: row.id,
                providerId: row.providerId,
                label: row.label,
                apiKey: decrypted,
                isEnabled: row.isEnabled !== false,
                cooldownUntil: existingCooldowns.get(row.id) || 0,
              });
              freshProviderKeys.set(row.providerId, list);
            } catch (err) {
              console.error(`[RoutingCache] Failed to decrypt pool key ${row.id} for ${row.providerId}:`, err);
            }
          }
        }
      } catch {
        // Keep fallback to provider.encryptedApiKey
      }

      // Ensure legacy single key on providersTable is included if present and not duplicated
      for (const [providerId, providerConfig] of enabledProvidersMap) {
        const pool = freshProviderKeys.get(providerId) || [];
        if (providerConfig.apiKey && !pool.some((k) => k.apiKey === providerConfig.apiKey)) {
          pool.unshift({
            id: `${providerId}:primary`,
            providerId,
            label: 'Primary Key',
            apiKey: providerConfig.apiKey,
            isEnabled: true,
            cooldownUntil: existingCooldowns.get(`${providerId}:primary`) || 0,
          });
        }
        if (pool.length > 0) {
          freshProviderKeys.set(providerId, pool);
        }
      }

      // 2. Fetch all models from DB
      const allDbModels = await this.db.select().from(modelsTable);

      const freshModels = new Map<string, ResolvedRoute>();
      const freshAliases = new Map<string, string[]>();
      const freshModelIds = new Map<string, string[]>();
      const freshShortNames = new Map<string, string[]>();
      const freshKnownModels = new Map<string, KnownModelMeta>();

      const pushUnique = (map: Map<string, string[]>, key: string, slug: string) => {
        const list = map.get(key) || [];
        if (!list.includes(slug)) {
          list.push(slug);
          map.set(key, list);
        }
      };

      for (const row of allDbModels) {
        const isProviderEnabled = providerStatusMap.get(row.providerId) ?? false;
        freshKnownModels.set(row.slug, {
          slug: row.slug,
          modelId: row.modelId,
          providerId: row.providerId,
          isModelEnabled: row.isEnabled,
          isProviderEnabled,
        });

        // Only register into active routing cache if both provider and model are enabled
        if (!isProviderEnabled || !row.isEnabled) {
          continue;
        }

        const providerConfig = enabledProvidersMap.get(row.providerId);
        if (!providerConfig) continue;

        // Resolve adapter from registry (or fallback to generic adapter)
        const adapter =
          this.registry.get(providerConfig.adapterType) ||
          this.registry.get(row.providerId) ||
          this.registry.getGenericAdapter();

        const model: UnifiedModel = {
          id: row.modelId,
          providerId: row.providerId,
          slug: row.slug,
          displayName: row.displayName,
          capabilities: row.capabilities,
          contextWindow: row.contextWindow || undefined,
          priority: typeof row.priority === 'number' ? row.priority : 100,
          isEnabled: row.isEnabled,
        };

        const resolvedRoute: ResolvedRoute = {
          model,
          provider: providerConfig,
          adapter,
        };

        freshModels.set(row.slug, resolvedRoute);

        // Map internal modelId (e.g. "openai/gpt-oss-20b" -> ["nvidia/openai/gpt-oss-20b", ...])
        const lowerModelId = row.modelId.toLowerCase();
        pushUnique(freshModelIds, lowerModelId, row.slug);

        // Map short name (e.g. "gpt-oss-20b" from "openai/gpt-oss-20b")
        const shortName = row.modelId.split('/').pop()?.toLowerCase();
        if (shortName) {
          pushUnique(freshShortNames, shortName, row.slug);
        }

        if (row.customAlias) {
          pushUnique(freshAliases, row.customAlias.trim().toLowerCase(), row.slug);
        }
      }

      // 3. Fetch all active gateway keys
      const keyRows = await this.db
        .select()
        .from(gatewayKeysTable)
        .where(eq(gatewayKeysTable.isEnabled, true));

      const freshKeys = new Map<string, GatewayKeyMetadata>();
      for (const row of keyRows) {
        freshKeys.set(row.keyHash, {
          id: row.id,
          name: row.name,
          keyHash: row.keyHash,
          prefix: row.prefix,
          createdAt: row.createdAt,
          lastUsedAt: row.lastUsedAt,
          expiresAt: row.expiresAt,
          rateLimitRpm: row.rateLimitRpm,
          isEnabled: row.isEnabled,
        });
      }

      // Swap cache atomically in memory
      this.providersMap = enabledProvidersMap;
      this.providerKeysMap = freshProviderKeys;
      this.modelsMap = freshModels;
      this.aliasesMap = freshAliases;
      this.modelIdMap = freshModelIds;
      this.shortNameMap = freshShortNames;
      this.knownModelsMap = freshKnownModels;
      this.gatewayKeysMap = freshKeys;
      this.settings = freshSettings;

      console.log(
        `[RoutingCache] Hydrated in-memory cache: ${enabledProvidersMap.size} providers, ${freshModels.size} models, ${freshAliases.size} aliases, ${freshKeys.size} gateway keys`
      );
    } catch (err) {
      console.error('[RoutingCache] Hydration error:', err);
    }
  }

  getProvider(id: string): ProviderConfig | undefined {
    return this.providersMap.get(id);
  }

  resolveRoutes(slugOrAlias: string): ResolvedRoute[] {
    if (!slugOrAlias) return [];
    const key = slugOrAlias.trim();
    const lowerKey = key.toLowerCase();

    // 1. Direct exact slug match (pins to explicit provider)
    const exact = this.modelsMap.get(key);
    if (exact) {
      return [exact];
    }

    // 2. Case-insensitive slug match (pins to explicit provider)
    for (const [slug, route] of this.modelsMap) {
      if (slug.toLowerCase() === lowerKey) {
        return [route];
      }
    }

    // 3. Shared alias / modelId / shortName lookup (supports multi-provider failover)
    const seen = new Set<string>();
    const collected: ResolvedRoute[] = [];
    const addSlugs = (slugs: string[] | undefined) => {
      if (!slugs) return;
      for (const slug of slugs) {
        if (seen.has(slug)) continue;
        const route = this.modelsMap.get(slug);
        if (route) {
          seen.add(slug);
          collected.push(route);
        }
      }
    };

    addSlugs(this.aliasesMap.get(lowerKey));
    if (collected.length === 0) {
      addSlugs(this.modelIdMap.get(lowerKey));
    }
    if (collected.length === 0) {
      addSlugs(this.shortNameMap.get(lowerKey));
    }

    collected.sort((a, b) => {
      const pa = a.model.priority ?? 100;
      const pb = b.model.priority ?? 100;
      if (pa !== pb) return pa - pb;
      return a.model.slug.localeCompare(b.model.slug);
    });

    if (!this.settings.enableProviderFailover && collected.length > 1) {
      return [collected[0]];
    }

    return collected;
  }

  resolveModel(slugOrAlias: string): ResolvedRoute | null {
    return this.resolveRoutes(slugOrAlias)[0] ?? null;
  }

  getSettings(): GatewaySettings {
    return { ...this.settings };
  }

  updateSettingsInMemory(settings: GatewaySettings): void {
    this.settings = {
      enableKeyRotation: settings.enableKeyRotation,
      enableProviderFailover: settings.enableProviderFailover,
      keyCooldownSeconds: Math.max(1, Number(settings.keyCooldownSeconds) || 60),
    };
  }

  private getEffectiveKeyPool(providerId: string): ProviderKeyEntry[] {
    const pool = this.providerKeysMap.get(providerId);
    if (pool && pool.length > 0) {
      return pool.filter((k) => k.isEnabled);
    }
    const provider = this.providersMap.get(providerId);
    if (provider && provider.apiKey) {
      return [
        {
          id: `${providerId}:primary`,
          providerId,
          label: 'Primary Key',
          apiKey: provider.apiKey,
          isEnabled: true,
          cooldownUntil: 0,
        },
      ];
    }
    return [];
  }

  getProviderKeyPoolSize(providerId: string): number {
    if (!this.settings.enableKeyRotation) {
      return this.getEffectiveKeyPool(providerId).length > 0 ? 1 : 0;
    }
    return this.getEffectiveKeyPool(providerId).length;
  }

  acquireProviderKey(
    providerId: string,
    excludeKeyIds?: Set<string>
  ): { keyId: string; apiKey: string } | null {
    const keys = this.getEffectiveKeyPool(providerId);
    if (keys.length === 0) return null;

    if (!this.settings.enableKeyRotation) {
      const first = keys[0];
      if (excludeKeyIds?.has(first.id)) return null;
      return { keyId: first.id, apiKey: first.apiKey };
    }

    const now = Date.now();
    const startIdx = (this.keyCursors.get(providerId) ?? 0) % keys.length;

    for (let offset = 0; offset < keys.length; offset++) {
      const idx = (startIdx + offset) % keys.length;
      const candidate = keys[idx];
      if (excludeKeyIds?.has(candidate.id)) continue;
      if (candidate.cooldownUntil > now) continue;

      this.keyCursors.set(providerId, (idx + 1) % keys.length);
      return { keyId: candidate.id, apiKey: candidate.apiKey };
    }

    return null;
  }

  markKeyCooldown(providerId: string, keyId: string, retryAfterHeader?: string | null): void {
    const pool = this.providerKeysMap.get(providerId);
    if (!pool) return;
    const entry = pool.find((k) => k.id === keyId);
    if (!entry) return;

    let cooldownMs = this.settings.keyCooldownSeconds * 1000;
    if (retryAfterHeader) {
      const trimmed = retryAfterHeader.trim();
      const seconds = Number(trimmed);
      if (Number.isFinite(seconds) && seconds > 0) {
        cooldownMs = Math.ceil(seconds * 1000);
      } else {
        const parsedDate = Date.parse(trimmed);
        if (Number.isFinite(parsedDate) && parsedDate > Date.now()) {
          cooldownMs = parsedDate - Date.now();
        }
      }
    }

    entry.cooldownUntil = Date.now() + Math.max(1000, cooldownMs);
  }

  getProviderKeyStatuses(
    providerId: string
  ): Array<{ id: string; label: string; isEnabled: boolean; cooldownUntil: number }> {
    const pool = this.providerKeysMap.get(providerId) || [];
    return pool.map((k) => ({
      id: k.id,
      label: k.label,
      isEnabled: k.isEnabled,
      cooldownUntil: k.cooldownUntil,
    }));
  }

  explainMissingModel(slugOrAlias: string): string {
    const raw = (slugOrAlias || '').trim();
    const lower = raw.toLowerCase();

    // Check if it matches a known disabled model or provider
    for (const info of this.knownModelsMap.values()) {
      const match =
        info.slug.toLowerCase() === lower ||
        info.modelId.toLowerCase() === lower ||
        info.modelId.toLowerCase().split('/').pop() === lower;

      if (match) {
        if (!info.isProviderEnabled) {
          return `The model '${raw}' belongs to provider '${info.providerId}', which is currently disabled. Enable provider '${info.providerId}' in Settings -> AI Providers.`;
        }
        if (!info.isModelEnabled) {
          return `The model '${raw}' is currently disabled in the gateway. Enable it in the Models dashboard.`;
        }
      }
    }

    const available = Array.from(this.modelsMap.keys()).slice(0, 5);
    const exampleList =
      available.length > 0 ? ` Available active models include: ${available.join(', ')}.` : '';
    return `The model '${raw}' does not exist or is not enabled in this gateway.${exampleList} Check GET /v1/models for full active catalog.`;
  }

  validateGatewayKey(rawKey: string): GatewayKeyMetadata | null {
    if (!rawKey) return null;
    const hash = hashGatewayKey(rawKey.trim());
    const metadata = this.gatewayKeysMap.get(hash);
    if (!metadata || !metadata.isEnabled) {
      return null;
    }

    if (metadata.expiresAt && metadata.expiresAt.getTime() < Date.now()) {
      return null;
    }

    return metadata;
  }

  listModels(): UnifiedModel[] {
    return Array.from(this.modelsMap.values()).map((r) => r.model);
  }

  listGatewayKeys(): GatewayKeyMetadata[] {
    return Array.from(this.gatewayKeysMap.values());
  }

  getLoadedModelsCount(): number {
    return this.modelsMap.size;
  }

  // Testing hooks
  setGatewayKeyForTesting(keyHash: string, metadata: GatewayKeyMetadata): void {
    this.gatewayKeysMap.set(keyHash, metadata);
  }

  setModelForTesting(slug: string, route: ResolvedRoute): void {
    this.modelsMap.set(slug, route);
    if (route.model?.id) {
      const lowerId = route.model.id.toLowerCase();
      const idList = this.modelIdMap.get(lowerId) || [];
      if (!idList.includes(slug)) {
        idList.push(slug);
        this.modelIdMap.set(lowerId, idList);
      }
      const short = route.model.id.split('/').pop()?.toLowerCase();
      if (short) {
        const shortList = this.shortNameMap.get(short) || [];
        if (!shortList.includes(slug)) {
          shortList.push(slug);
          this.shortNameMap.set(short, shortList);
        }
      }
    }
  }

  setAliasForTesting(alias: string, slug: string): void {
    const lowerAlias = alias.toLowerCase();
    const list = this.aliasesMap.get(lowerAlias) || [];
    if (!list.includes(slug)) {
      list.push(slug);
      this.aliasesMap.set(lowerAlias, list);
    }
  }

  setSettingsForTesting(settings: Partial<GatewaySettings>): void {
    this.settings = { ...this.settings, ...settings };
  }

  setProviderKeysForTesting(
    providerId: string,
    keys: Array<{ id: string; label: string; apiKey: string; isEnabled?: boolean }>
  ): void {
    this.providerKeysMap.set(
      providerId,
      keys.map((k) => ({
        id: k.id,
        providerId,
        label: k.label,
        apiKey: k.apiKey,
        isEnabled: k.isEnabled !== false,
        cooldownUntil: 0,
      }))
    );
  }
}
