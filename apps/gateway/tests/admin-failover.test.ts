import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildServer } from '../src/server.js';
import type { FastifyInstance } from 'fastify';

describe('Admin Settings & Provider Keys API (/api/admin/settings, /api/admin/providers/:id/keys)', () => {
  let app: FastifyInstance;
  let adminCookie: string;

  beforeAll(async () => {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'supersecretadminpassword123';
    process.env.JWT_SECRET = 'jwt-super-secret-key-at-least-32-chars!!';
    process.env.MASTER_SECRET = 'master-secret-key-at-least-32-chars-long!!';

    app = await buildServer({ skipDbHydration: true });
    await app.ready();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/admin/login',
      payload: { username: 'admin', password: 'supersecretadminpassword123' },
    });
    const cookies = loginRes.headers['set-cookie'];
    adminCookie = Array.isArray(cookies) ? cookies[0] : (cookies as string);
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires authentication for GET and PUT /api/admin/settings', async () => {
    const res1 = await app.inject({ method: 'GET', url: '/api/admin/settings' });
    expect(res1.statusCode).toBe(401);

    const res2 = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      payload: { enableKeyRotation: false },
    });
    expect(res2.statusCode).toBe(401);
  });

  it('returns default gateway settings and updates RoutingCache on PUT /api/admin/settings', async () => {
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/admin/settings',
      headers: { cookie: adminCookie },
    });
    expect(getRes.statusCode).toBe(200);
    expect(JSON.parse(getRes.body).settings).toEqual({
      enableKeyRotation: true,
      enableProviderFailover: true,
      keyCooldownSeconds: 60,
    });

    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: adminCookie },
      payload: {
        enableKeyRotation: false,
        enableProviderFailover: true,
        keyCooldownSeconds: 45,
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(JSON.parse(putRes.body).settings).toEqual({
      enableKeyRotation: false,
      enableProviderFailover: true,
      keyCooldownSeconds: 45,
    });
    expect(app.routingCache.getSettings()).toEqual({
      enableKeyRotation: false,
      enableProviderFailover: true,
      keyCooldownSeconds: 45,
    });
  });

  it('returns provider key statuses on GET /api/admin/providers/:id/keys without leaking raw keys', async () => {
    app.routingCache.setProviderKeysForTesting('groq', [
      { id: 'k1', label: 'Primary Groq', apiKey: 'gsk_secret_value_9999' },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/providers/groq/keys',
      headers: { cookie: adminCookie },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0].label).toBe('Primary Groq');
    expect(res.body).not.toContain('gsk_secret_value_9999');
  });
});
