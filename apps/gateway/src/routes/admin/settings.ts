import type { FastifyPluginAsync } from 'fastify';
import { authenticateAdmin } from './auth.js';
import { gatewaySettingsTable, eq } from '@ai-gateway/db';
import type { GatewaySettings } from '@ai-gateway/core';

export const adminSettingsRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /api/admin/settings
  fastify.get('/api/admin/settings', { preHandler: authenticateAdmin }, async () => {
    if (fastify.db) {
      try {
        const rows = await fastify.db
          .select()
          .from(gatewaySettingsTable)
          .where(eq(gatewaySettingsTable.id, 'default'))
          .limit(1);
        if (rows.length > 0) {
          const settings: GatewaySettings = {
            enableKeyRotation: rows[0].enableKeyRotation,
            enableProviderFailover: rows[0].enableProviderFailover,
            keyCooldownSeconds: rows[0].keyCooldownSeconds,
          };
          fastify.routingCache.updateSettingsInMemory(settings);
          return { settings };
        }
      } catch (err) {
        console.error('[AdminSettings] Error fetching settings:', err);
      }
    }

    return { settings: fastify.routingCache.getSettings() };
  });

  // PUT /api/admin/settings
  fastify.put<{
    Body: Partial<GatewaySettings>;
  }>('/api/admin/settings', { preHandler: authenticateAdmin }, async (request) => {
    const body = request.body || {};
    const current = fastify.routingCache.getSettings();

    const nextSettings: GatewaySettings = {
      enableKeyRotation:
        typeof body.enableKeyRotation === 'boolean'
          ? body.enableKeyRotation
          : current.enableKeyRotation,
      enableProviderFailover:
        typeof body.enableProviderFailover === 'boolean'
          ? body.enableProviderFailover
          : current.enableProviderFailover,
      keyCooldownSeconds:
        body.keyCooldownSeconds !== undefined && Number.isFinite(Number(body.keyCooldownSeconds))
          ? Math.max(1, Math.min(3600, Math.floor(Number(body.keyCooldownSeconds))))
          : current.keyCooldownSeconds,
    };

    if (fastify.db) {
      const existing = await fastify.db
        .select()
        .from(gatewaySettingsTable)
        .where(eq(gatewaySettingsTable.id, 'default'))
        .limit(1);

      if (existing.length > 0) {
        await fastify.db
          .update(gatewaySettingsTable)
          .set({ ...nextSettings, updatedAt: new Date() })
          .where(eq(gatewaySettingsTable.id, 'default'));
      } else {
        await fastify.db.insert(gatewaySettingsTable).values({
          id: 'default',
          ...nextSettings,
          updatedAt: new Date(),
        });
      }
    }

    fastify.routingCache.updateSettingsInMemory(nextSettings);

    return {
      message: 'Gateway settings updated successfully.',
      settings: nextSettings,
    };
  });
};
