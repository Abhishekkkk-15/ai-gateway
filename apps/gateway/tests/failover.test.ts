import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RoutingCache } from '../src/cache/routing-cache.js';
import { ProviderRegistry, GenericOpenAIAdapter } from '@ai-gateway/core';
import { executeWithFailover } from '../src/services/failover.js';

describe('executeWithFailover', () => {
  const masterSecret = 'test-master-secret-at-least-32-chars-long!!';
  let cache: RoutingCache;
  let registry: ProviderRegistry;

  beforeEach(() => {
    registry = new ProviderRegistry(new GenericOpenAIAdapter());
    cache = new RoutingCache(null, masterSecret, registry);
    const adapter = registry.getGenericAdapter();

    cache.setModelForTesting('groq/llama-3.3-70b-versatile', {
      model: {
        id: 'llama-3.3-70b-versatile',
        providerId: 'groq',
        slug: 'groq/llama-3.3-70b-versatile',
        displayName: 'Groq Llama 3.3',
        capabilities: ['chat'],
        priority: 10,
        isEnabled: true,
      },
      provider: {
        id: 'groq',
        name: 'Groq',
        adapterType: 'openai-compatible',
        apiKey: 'gsk_1',
        isEnabled: true,
      },
      adapter,
    });

    cache.setModelForTesting('nvidia/meta/llama-3.3-70b-instruct', {
      model: {
        id: 'meta/llama-3.3-70b-instruct',
        providerId: 'nvidia',
        slug: 'nvidia/meta/llama-3.3-70b-instruct',
        displayName: 'NVIDIA Llama 3.3',
        capabilities: ['chat'],
        priority: 20,
        isEnabled: true,
      },
      provider: {
        id: 'nvidia',
        name: 'NVIDIA',
        adapterType: 'openai-compatible',
        apiKey: 'nv_1',
        isEnabled: true,
      },
      adapter,
    });

    cache.setAliasForTesting('llama-3.3-70b', 'groq/llama-3.3-70b-versatile');
    cache.setAliasForTesting('llama-3.3-70b', 'nvidia/meta/llama-3.3-70b-instruct');

    cache.setProviderKeysForTesting('groq', [
      { id: 'gk1', label: 'Groq 1', apiKey: 'gsk_1' },
      { id: 'gk2', label: 'Groq 2', apiKey: 'gsk_2' },
    ]);
    cache.setProviderKeysForTesting('nvidia', [
      { id: 'nk1', label: 'NV 1', apiKey: 'nv_1' },
    ]);
  });

  it('rotates to next key on 429 and marks first key in cooldown', async () => {
    const routes = cache.resolveRoutes('llama-3.3-70b');
    const usedKeys: string[] = [];

    const result = await executeWithFailover({
      routingCache: cache,
      routes,
      execute: async (_route, provider) => {
        usedKeys.push(provider.apiKey);
        if (provider.apiKey === 'gsk_1') {
          return new Response('rate limited', {
            status: 429,
            headers: { 'Retry-After': '10' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    expect(result.response.status).toBe(200);
    expect(result.route.provider.id).toBe('groq');
    expect(usedKeys).toEqual(['gsk_1', 'gsk_2']);

    const statuses = cache.getProviderKeyStatuses('groq');
    expect(statuses.find((s) => s.id === 'gk1')?.cooldownUntil).toBeGreaterThan(Date.now());
  });

  it('fails over to second provider when all keys on first provider return 429', async () => {
    const routes = cache.resolveRoutes('llama-3.3-70b');
    const calls: string[] = [];

    const result = await executeWithFailover({
      routingCache: cache,
      routes,
      execute: async (route, provider) => {
        calls.push(`${route.provider.id}:${provider.apiKey}`);
        if (route.provider.id === 'groq') {
          return new Response('rate limited', { status: 429 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    expect(result.response.status).toBe(200);
    expect(result.route.provider.id).toBe('nvidia');
    expect(calls).toEqual(['groq:gsk_1', 'groq:gsk_2', 'nvidia:nv_1']);
  });

  it('returns 429 cleanly when all keys fail and provider failover is disabled', async () => {
    cache.setSettingsForTesting({ enableProviderFailover: false });
    const routes = cache.resolveRoutes('llama-3.3-70b');

    const result = await executeWithFailover({
      routingCache: cache,
      routes,
      execute: async () => new Response('rate limited', { status: 429 }),
    });

    expect(result.response.status).toBe(429);
    expect(result.route.provider.id).toBe('groq');
  });

  it('does not retry or fail over on 400 client error', async () => {
    const routes = cache.resolveRoutes('llama-3.3-70b');
    const execute = vi.fn().mockResolvedValue(new Response('bad request', { status: 400 }));

    const result = await executeWithFailover({
      routingCache: cache,
      routes,
      execute,
    });

    expect(result.response.status).toBe(400);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rethrows AbortError immediately without failover', async () => {
    const routes = cache.resolveRoutes('llama-3.3-70b');
    const abortErr = new DOMException('Aborted', 'AbortError');
    const execute = vi.fn().mockRejectedValue(abortErr);

    await expect(
      executeWithFailover({
        routingCache: cache,
        routes,
        execute,
      })
    ).rejects.toThrow('Aborted');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
