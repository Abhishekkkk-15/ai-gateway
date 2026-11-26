import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { api, type GatewaySettingsView } from '../lib/api.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card.js';
import { Switch } from '../components/ui/switch.js';
import { Input } from '../components/ui/input.js';
import { Button } from '../components/ui/button.js';
import { Badge } from '../components/ui/badge.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { KeyRound, Layers, RefreshCw, ShieldCheck, Timer } from 'lucide-react';

export function SettingsPage() {
  const queryClient = useQueryClient();
  const [cooldownInput, setCooldownInput] = useState('60');

  const { data, isLoading } = useQuery({
    queryKey: ['gateway-settings'],
    queryFn: () => api.getSettings(),
  });

  const settings: GatewaySettingsView = data?.settings ?? {
    enableKeyRotation: true,
    enableProviderFailover: true,
    keyCooldownSeconds: 60,
  };

  useEffect(() => {
    if (data?.settings?.keyCooldownSeconds !== undefined) {
      setCooldownInput(String(data.settings.keyCooldownSeconds));
    }
  }, [data?.settings?.keyCooldownSeconds]);

  const updateMutation = useMutation({
    mutationFn: (next: Partial<GatewaySettingsView>) => api.updateSettings(next),
    onSuccess: (res) => {
      toast.success(res.message || 'Settings updated');
      queryClient.setQueryData(['gateway-settings'], { settings: res.settings });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to save settings');
    },
  });

  const handleToggleKeyRotation = (checked: boolean) => {
    updateMutation.mutate({
      enableKeyRotation: checked,
      enableProviderFailover: settings.enableProviderFailover,
      keyCooldownSeconds: settings.keyCooldownSeconds,
    });
  };

  const handleToggleProviderFailover = (checked: boolean) => {
    updateMutation.mutate({
      enableKeyRotation: settings.enableKeyRotation,
      enableProviderFailover: checked,
      keyCooldownSeconds: settings.keyCooldownSeconds,
    });
  };

  const handleSaveCooldown = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Math.max(1, Math.min(3600, Math.floor(Number(cooldownInput) || 60)));
    setCooldownInput(String(parsed));
    updateMutation.mutate({
      enableKeyRotation: settings.enableKeyRotation,
      enableProviderFailover: settings.enableProviderFailover,
      keyCooldownSeconds: parsed,
    });
  };

  return (
    <div className="page-shell">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="page-title">Gateway Settings</h1>
          <p className="page-description">
            Control multi-key round-robin rotation on rate limits and cross-provider model failover.
          </p>
        </div>
        <Badge variant="secondary" className="gap-1.5 self-start sm:self-auto">
          <ShieldCheck className="size-3.5 text-primary" />
          <span>Runtime Routing Controls</span>
        </Badge>
      </div>

      {isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : (
        <div className="grid gap-4 max-w-3xl">
          {/* 1. Multi-Key Round Robin */}
          <Card className="border-border bg-card">
            <CardHeader className="flex flex-row items-start justify-between gap-4">
              <div className="space-y-1">
                <CardTitle className="text-base flex items-center gap-2">
                  <KeyRound className="size-4 text-primary" />
                  <span>Multi-Key Round Robin &amp; Cooldown</span>
                </CardTitle>
                <CardDescription>
                  Rotate through all enabled API keys on a provider. When a key returns{' '}
                  <code className="font-mono text-xs">429 Too Many Requests</code>, it is placed
                  in cooldown and the request retries immediately with the next healthy key.
                </CardDescription>
              </div>
              <Switch
                aria-label="Multi-Key Round Robin & Cooldown"
                checked={settings.enableKeyRotation}
                disabled={updateMutation.isPending}
                onCheckedChange={handleToggleKeyRotation}
              />
            </CardHeader>
            <CardContent className="pt-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-border/60 mt-2 pt-3">
              <form onSubmit={handleSaveCooldown} className="flex items-center gap-2">
                <Timer className="size-4 text-muted-foreground shrink-0" />
                <label htmlFor="cooldown-seconds" className="text-xs text-muted-foreground whitespace-nowrap">
                  Default 429 cooldown (sec):
                </label>
                <Input
                  id="cooldown-seconds"
                  type="number"
                  min={1}
                  max={3600}
                  value={cooldownInput}
                  onChange={(e) => setCooldownInput(e.target.value)}
                  className="h-8 w-24 font-mono text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  className="h-8 text-xs"
                  disabled={updateMutation.isPending}
                >
                  Save
                </Button>
              </form>
              <Link
                to="/providers"
                className="text-xs text-primary hover:underline font-medium"
              >
                Manage provider key pools &rarr;
              </Link>
            </CardContent>
          </Card>

          {/* 2. Cross-Provider Model Failover */}
          <Card className="border-border bg-card">
            <CardHeader className="flex flex-row items-start justify-between gap-4">
              <div className="space-y-1">
                <CardTitle className="text-base flex items-center gap-2">
                  <RefreshCw className="size-4 text-primary" />
                  <span>Cross-Provider Model Failover</span>
                </CardTitle>
                <CardDescription>
                  When multiple providers serve the same logical model (via a shared{' '}
                  <code className="font-mono text-xs">customAlias</code>, model ID, or short name),
                  exhausted or <code className="font-mono text-xs">429</code>/<code className="font-mono text-xs">5xx</code>{' '}
                  providers automatically fail over to the next provider ordered by priority.
                </CardDescription>
              </div>
              <Switch
                aria-label="Cross-Provider Model Failover"
                checked={settings.enableProviderFailover}
                disabled={updateMutation.isPending}
                onCheckedChange={handleToggleProviderFailover}
              />
            </CardHeader>
            <CardContent className="pt-0 flex items-center justify-between gap-3 border-t border-border/60 mt-2 pt-3">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <Layers className="size-3.5" />
                Requesting an explicit <code className="font-mono">provider/model</code> slug always pins to that provider.
              </span>
              <Link
                to="/models"
                className="text-xs text-primary hover:underline font-medium shrink-0"
              >
                Configure aliases &amp; priorities &rarr;
              </Link>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
