import { describe, it, expect, beforeEach } from 'vitest';
import { RoutingCache } from '../src/cache/routing-cache.js';
import { ProviderRegistry, GenericOpenAIAdapter } from '@ai-gateway/core';
import type { DbClient } from '@ai-gateway/db';

describe('RoutingCache Unit & Resolution Tests', () => {
  const masterSecret = 'test-master-secret-at-least-32-chars-long!!';
  let registry: ProviderRegistry;

  beforeEach(() => {
    registry = new ProviderRegistry(new GenericOpenAIAdapter());
  });

  it('resolves models by full slug, custom alias, modelId, and short name', async () => {
    // Mock DB that returns enabled provider and models
    const mockDb = {
      select: () => ({
        from: (table: { [key: string]: unknown }) => {
          // Identify table by inspecting its shape or mock structure
          return {
            where: () => Promise.resolve([]),
            then: (resolve: (val: unknown) => void) => {
              // Return all providers or models based on schema call
              const isProvider = 'adapterType' in table;
              if (isProvider) {
                resolve([
                  {
                    id: 'nvidia',
                    name: 'NVIDIA NIM',
                    adapterType: 'openai-compatible',
                    baseUrl: 'https://integrate.api.nvidia.com/v1',
                    encryptedApiKey: '',
                    isEnabled: true,
                    extraHeaders: null,
                    customOptions: null,
                  },
                ]);
              } else {
                resolve([
                  {
                    slug: 'nvidia/openai/gpt-oss-20b',
                    modelId: 'openai/gpt-oss-20b',
                    providerId: 'nvidia',
                    displayName: 'GPT OSS 20B',
                    capabilities: ['chat'],
                    contextWindow: 32768,
                    customAlias: 'gpt-oss',
                    isEnabled: true,
                  },
                ]);
              }
            },
          };
        },
      }),
    } as unknown as DbClient;

    const cache = new RoutingCache(mockDb, masterSecret, registry);
    await cache.hydrate();

    expect(cache.getLoadedModelsCount()).toBe(1);

    // 1. Full slug resolution
    const route1 = cache.resolveModel('nvidia/openai/gpt-oss-20b');
    expect(route1).not.toBeNull();
    expect(route1?.model.slug).toBe('nvidia/openai/gpt-oss-20b');
    expect(route1?.provider.id).toBe('nvidia');

    // 2. Custom alias resolution
    const route2 = cache.resolveModel('gpt-oss');
    expect(route2).not.toBeNull();
    expect(route2?.model.slug).toBe('nvidia/openai/gpt-oss-20b');

    // 3. Model ID resolution (without provider prefix)
    const route3 = cache.resolveModel('openai/gpt-oss-20b');
    expect(route3).not.toBeNull();
    expect(route3?.model.slug).toBe('nvidia/openai/gpt-oss-20b');

    // 4. Short name resolution (just "gpt-oss-20b")
    const route4 = cache.resolveModel('gpt-oss-20b');
    expect(route4).not.toBeNull();
    expect(route4?.model.slug).toBe('nvidia/openai/gpt-oss-20b');

    // 5. Case-insensitive slug match
    const route5 = cache.resolveModel('NVIDIA/OPENAI/GPT-OSS-20B');
    expect(route5).not.toBeNull();
    expect(route5?.model.slug).toBe('nvidia/openai/gpt-oss-20b');
  });

  it('excludes models from disabled providers and provides actionable error explanation', async () => {
    const mockDb = {
      select: () => ({
        from: (table: { [key: string]: unknown }) => {
          return {
            where: () => Promise.resolve([]),
            then: (resolve: (val: unknown) => void) => {
              const isProvider = 'adapterType' in table;
              if (isProvider) {
                // Provider is disabled!
                resolve([
                  {
                    id: 'nvidia',
                    name: 'NVIDIA NIM',
                    adapterType: 'openai-compatible',
                    baseUrl: 'https://integrate.api.nvidia.com/v1',
                    encryptedApiKey: '',
                    isEnabled: false,
                    extraHeaders: null,
                    customOptions: null,
                  },
                ]);
              } else {
                resolve([
                  {
                    slug: 'nvidia/google/gemma-3-12b-it',
                    modelId: 'google/gemma-3-12b-it',
                    providerId: 'nvidia',
                    displayName: 'Gemma 3 12B IT',
                    capabilities: ['chat'],
                    contextWindow: 8192,
                    customAlias: null,
                    isEnabled: true,
                  },
                ]);
              }
            },
          };
        },
      }),
    } as unknown as DbClient;

    const cache = new RoutingCache(mockDb, masterSecret, registry);
    await cache.hydrate();

    // Provider is disabled, so models must NOT be routable
    expect(cache.getLoadedModelsCount()).toBe(0);
    expect(cache.resolveModel('nvidia/google/gemma-3-12b-it')).toBeNull();
    expect(cache.resolveModel('google/gemma-3-12b-it')).toBeNull();
    expect(cache.resolveModel('gemma-3-12b-it')).toBeNull();

    // Explain missing model should explicitly state that provider nvidia is disabled!
    const explanation = cache.explainMissingModel('nvidia/google/gemma-3-12b-it');
    expect(explanation).toContain("belongs to provider 'nvidia', which is currently disabled");
    expect(explanation).toContain("Enable provider 'nvidia' in Settings -> AI Providers");

    // Even if user queried by short name 'gemma-3-12b-it'
    const shortExplanation = cache.explainMissingModel('gemma-3-12b-it');
    expect(shortExplanation).toContain("belongs to provider 'nvidia', which is currently disabled");
  });

  it('excludes individually disabled models and explains that the model is disabled', async () => {
    const mockDb = {
      select: () => ({
        from: (table: { [key: string]: unknown }) => {
          return {
            where: () => Promise.resolve([]),
            then: (resolve: (val: unknown) => void) => {
              const isProvider = 'adapterType' in table;
              if (isProvider) {
                resolve([
                  {
                    id: 'groq',
                    name: 'Groq',
                    adapterType: 'openai-compatible',
                    baseUrl: 'https://api.groq.com/openai/v1',
                    encryptedApiKey: '',
                    isEnabled: true,
                    extraHeaders: null,
                    customOptions: null,
                  },
                ]);
              } else {
                resolve([
                  {
                    slug: 'groq/llama-3.1-8b-instant',
                    modelId: 'llama-3.1-8b-instant',
                    providerId: 'groq',
                    displayName: 'Llama 3.1 8B Instant',
                    capabilities: ['chat'],
                    contextWindow: 128000,
                    customAlias: null,
                    isEnabled: false, // Model disabled
                  },
                ]);
              }
            },
          };
        },
      }),
    } as unknown as DbClient;

    const cache = new RoutingCache(mockDb, masterSecret, registry);
    await cache.hydrate();

    expect(cache.getLoadedModelsCount()).toBe(0);
    expect(cache.resolveModel('groq/llama-3.1-8b-instant')).toBeNull();

    const explanation = cache.explainMissingModel('groq/llama-3.1-8b-instant');
    expect(explanation).toContain('is currently disabled in the gateway');
    expect(explanation).toContain('Enable it in the Models dashboard');
  });

  it('suggests available models when an unknown model is requested', async () => {
    const mockDb = {
      select: () => ({
        from: (table: { [key: string]: unknown }) => {
          return {
            where: () => Promise.resolve([]),
            then: (resolve: (val: unknown) => void) => {
              const isProvider = 'adapterType' in table;
              if (isProvider) {
                resolve([
                  {
                    id: 'groq',
                    name: 'Groq',
                    adapterType: 'openai-compatible',
                    baseUrl: 'https://api.groq.com/openai/v1',
                    encryptedApiKey: '',
                    isEnabled: true,
                    extraHeaders: null,
                    customOptions: null,
                  },
                ]);
              } else {
                resolve([
                  {
                    slug: 'groq/llama-3.3-70b-versatile',
                    modelId: 'llama-3.3-70b-versatile',
                    providerId: 'groq',
                    displayName: 'Llama 3.3 70B',
                    capabilities: ['chat'],
                    contextWindow: 128000,
                    customAlias: null,
                    isEnabled: true,
                  },
                ]);
              }
            },
          };
        },
      }),
    } as unknown as DbClient;

    const cache = new RoutingCache(mockDb, masterSecret, registry);
    await cache.hydrate();

    const explanation = cache.explainMissingModel('completely-random-model-xyz');
    expect(explanation).toContain("The model 'completely-random-model-xyz' does not exist or is not enabled");
    expect(explanation).toContain('Available active models include: groq/llama-3.3-70b-versatile');
    expect(explanation).toContain('GET /v1/models');
  });

  it('resolves multiple providers sharing an alias sorted by priority, while pinning explicit slugs', async () => {
    const cache = new RoutingCache(null, masterSecret, registry);
    const adapter = registry.getGenericAdapter();

    cache.setModelForTesting('nvidia/meta/llama-3.3-70b-instruct', {
      model: {
        id: 'meta/llama-3.3-70b-instruct',
        providerId: 'nvidia',
        slug: 'nvidia/meta/llama-3.3-70b-instruct',
        displayName: 'NVIDIA Llama 3.3 70B',
        capabilities: ['chat'],
        priority: 20,
        isEnabled: true,
      },
      provider: {
        id: 'nvidia',
        name: 'NVIDIA NIM',
        adapterType: 'openai-compatible',
        apiKey: 'nv-key-1',
        isEnabled: true,
      },
      adapter,
    });

    cache.setModelForTesting('groq/llama-3.3-70b-versatile', {
      model: {
        id: 'llama-3.3-70b-versatile',
        providerId: 'groq',
        slug: 'groq/llama-3.3-70b-versatile',
        displayName: 'Groq Llama 3.3 70B',
        capabilities: ['chat'],
        priority: 10,
        isEnabled: true,
      },
      provider: {
        id: 'groq',
        name: 'Groq',
        adapterType: 'openai-compatible',
        apiKey: 'groq-key-1',
        isEnabled: true,
      },
      adapter,
    });

    cache.setAliasForTesting('llama-3.3-70b', 'nvidia/meta/llama-3.3-70b-instruct');
    cache.setAliasForTesting('llama-3.3-70b', 'groq/llama-3.3-70b-versatile');

    // Shared alias returns both routes sorted by priority (10 then 20)
    const multiRoutes = cache.resolveRoutes('llama-3.3-70b');
    expect(multiRoutes.map((r) => r.model.slug)).toEqual([
      'groq/llama-3.3-70b-versatile',
      'nvidia/meta/llama-3.3-70b-instruct',
    ]);

    // Explicit slug pins to that exact provider only
    const pinnedRoutes = cache.resolveRoutes('nvidia/meta/llama-3.3-70b-instruct');
    expect(pinnedRoutes.map((r) => r.model.slug)).toEqual(['nvidia/meta/llama-3.3-70b-instruct']);

    // When provider failover is disabled, shared alias returns only the top-priority route
    cache.setSettingsForTesting({ enableProviderFailover: false });
    const singleRoutes = cache.resolveRoutes('llama-3.3-70b');
    expect(singleRoutes.map((r) => r.model.slug)).toEqual(['groq/llama-3.3-70b-versatile']);
  });

  it('rotates provider keys round-robin, skips 429 cooldown keys, and respects enableKeyRotation toggle', () => {
    const cache = new RoutingCache(null, masterSecret, registry);
    cache.setProviderKeysForTesting('groq', [
      { id: 'k1', label: 'Key 1', apiKey: 'gsk_1' },
      { id: 'k2', label: 'Key 2', apiKey: 'gsk_2' },
      { id: 'k3', label: 'Key 3', apiKey: 'gsk_3' },
    ]);

    // Round-robin rotation
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_1');
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_2');
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_3');
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_1');

    // Cooldown on k2 with Retry-After: "5"
    cache.markKeyCooldown('groq', 'k2', '5');
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_3');
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_1');

    // Excluding k1 and k3 leaves no healthy keys (k2 is in cooldown)
    const excluded = new Set(['k1', 'k3']);
    expect(cache.acquireProviderKey('groq', excluded)).toBeNull();

    // Turning key rotation OFF always returns the first enabled key
    cache.setSettingsForTesting({ enableKeyRotation: false });
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_1');
    expect(cache.acquireProviderKey('groq')?.apiKey).toBe('gsk_1');
  });
});
