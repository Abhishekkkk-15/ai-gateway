import { describe, it, expect } from 'vitest';
import {
  providersTable,
  providerKeysTable,
  modelsTable,
  gatewayKeysTable,
  gatewaySettingsTable,
  requestLogsTable,
  adminUsersTable,
} from '../src/schema.js';

describe('Drizzle Database Schema Definitions', () => {
  it('exports all expected database tables', () => {
    expect(providersTable).toBeDefined();
    expect(providerKeysTable).toBeDefined();
    expect(modelsTable).toBeDefined();
    expect(gatewayKeysTable).toBeDefined();
    expect(gatewaySettingsTable).toBeDefined();
    expect(requestLogsTable).toBeDefined();
    expect(adminUsersTable).toBeDefined();
  });

  it('includes priority on modelsTable and allows non-unique customAlias', () => {
    expect(modelsTable.priority).toBeDefined();
    expect(modelsTable.customAlias.isUnique).toBe(false);
  });
});
