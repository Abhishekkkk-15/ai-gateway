import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildServer } from '../src/server.js';
import type { FastifyInstance } from 'fastify';
import { hashGatewayKey } from '@ai-gateway/db';

describe('/v1 Failover & Key Rotation Integration', () => {
  let app: FastifyInstance;
  const validKey = 'sk-gw-failover-test-key-12345';
  const keyHash = hashGatewayKey(validKey);

  beforeEach(async () => {
    app = await buildServer({ skipDbHydration: true });
    await app.ready();

    app.routingCache.setGatewayKeyForTesting(keyHash, {
      id: 'key-failover-1',
      name: 'Failover Test Key',
      keyHash,
      prefix: 'sk-gw-fail',
      createdAt: new Date(),
      isEnabled: true,
    });

    const adapter = app.providerRegistry.getGenericAdapter();

    app.routingCache.setModelForTesting('groq/llama-3.3-70b-versatile', {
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
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: 'gsk_key_1',
        isEnabled: true,
      },
      adapter,
    });

    app.routingCache.setModelForTesting('nvidia/meta/llama-3.3-70b-instruct', {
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
        name: 'NVIDIA NIM',
        adapterType: 'openai-compatible',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        apiKey: 'nv_key_1',
        isEnabled: true,
      },
      adapter,
    });

    app.routingCache.setAliasForTesting('llama-3.3-70b', 'groq/llama-3.3-70b-versatile');
    app.routingCache.setAliasForTesting('llama-3.3-70b', 'nvidia/meta/llama-3.3-70b-instruct');

    app.routingCache.setProviderKeysForTesting('groq', [
      { id: 'gk1', label: 'Groq Key 1', apiKey: 'gsk_key_1' },
      { id: 'gk2', label: 'Groq Key 2', apiKey: 'gsk_key_2' },
    ]);
    app.routingCache.setProviderKeysForTesting('nvidia', [
      { id: 'nk1', label: 'NVIDIA Key 1', apiKey: 'nv_key_1' },
    ]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('rotates to second Groq key on 429 in POST /v1/chat/completions', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth === 'Bearer gsk_key_1') {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok from key 2' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { Authorization: `Bearer ${validKey}` },
      payload: {
        model: 'llama-3.3-70b',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).choices[0].message.content).toBe('ok from key 2');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('fails over from Groq to NVIDIA when all Groq keys return 429, rewriting model ID', async () => {
    const sentModels: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sentModels.push(body.model);
      if (String(url).includes('groq.com')) {
        return new Response(JSON.stringify({ error: { message: 'groq 429' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-nv',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok from nvidia' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { Authorization: `Bearer ${validKey}` },
      payload: {
        model: 'llama-3.3-70b',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).choices[0].message.content).toBe('ok from nvidia');
    expect(sentModels).toEqual([
      'llama-3.3-70b-versatile',
      'llama-3.3-70b-versatile',
      'meta/llama-3.3-70b-instruct',
    ]);
  });

  it('respects enableKeyRotation=false and enableProviderFailover=false', async () => {
    app.routingCache.setSettingsForTesting({
      enableKeyRotation: false,
      enableProviderFailover: false,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'groq 429' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { Authorization: `Bearer ${validKey}` },
      payload: {
        model: 'llama-3.3-70b',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(res.statusCode).toBe(429);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
