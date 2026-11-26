// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { SettingsPage } from '../src/pages/SettingsPage.js';
import { api } from '../src/lib/api.js';

vi.mock('../src/lib/api.js', () => ({
  api: {
    getSettings: vi.fn().mockResolvedValue({
      settings: {
        enableKeyRotation: true,
        enableProviderFailover: true,
        keyCooldownSeconds: 60,
      },
    }),
    updateSettings: vi.fn().mockResolvedValue({
      message: 'Gateway settings updated successfully.',
      settings: {
        enableKeyRotation: false,
        enableProviderFailover: true,
        keyCooldownSeconds: 60,
      },
    }),
  },
}));

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('SettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders routing & failover toggles and saves changes via api.updateSettings', async () => {
    renderPage();

    expect(screen.getByText('Gateway Settings')).toBeDefined();

    await waitFor(() => {
      expect(screen.getByText('Multi-Key Round Robin & Cooldown')).toBeDefined();
      expect(screen.getByText('Cross-Provider Model Failover')).toBeDefined();
    });

    const keyRotationSwitch = screen.getByRole('switch', {
      name: /Multi-Key Round Robin & Cooldown/i,
    });
    expect(keyRotationSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(keyRotationSwitch);

    await waitFor(() => {
      expect(api.updateSettings).toHaveBeenCalledWith({
        enableKeyRotation: false,
        enableProviderFailover: true,
        keyCooldownSeconds: 60,
      });
    });
  });
});
