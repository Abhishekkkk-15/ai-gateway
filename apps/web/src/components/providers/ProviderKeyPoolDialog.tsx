import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, type ProviderView } from '../../lib/api.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Badge } from '../ui/badge.js';
import { Switch } from '../ui/switch.js';
import { Spinner } from '../ui/spinner.js';
import { KeyRound, Plus, Trash2 } from 'lucide-react';

export function ProviderKeyPoolDialog({
  provider,
  open,
  onOpenChange,
}: {
  provider: ProviderView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');

  const providerId = provider?.id || '';

  const { data, isLoading } = useQuery({
    queryKey: ['provider-keys', providerId],
    queryFn: () => api.getProviderKeys(providerId),
    enabled: open && Boolean(providerId),
  });

  const addMutation = useMutation({
    mutationFn: (payload: { label: string; apiKey: string }) =>
      api.addProviderKey(providerId, payload),
    onSuccess: () => {
      toast.success('API key added to pool');
      setLabel('');
      setApiKey('');
      void queryClient.invalidateQueries({ queryKey: ['provider-keys', providerId] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to add key');
    },
  });

  const toggleMutation = useMutation({
    mutationFn: ({ keyId, isEnabled }: { keyId: string; isEnabled: boolean }) =>
      api.updateProviderKey(providerId, keyId, { isEnabled }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['provider-keys', providerId] });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to update key');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (keyId: string) => api.deleteProviderKey(providerId, keyId),
    onSuccess: () => {
      toast.success('Key removed from pool');
      void queryClient.invalidateQueries({ queryKey: ['provider-keys', providerId] });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to remove key');
    },
  });

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) {
      toast.error('Please enter an API key');
      return;
    }
    addMutation.mutate({
      label: label.trim() || `Key ${(data?.keys?.length || 0) + 1}`,
      apiKey: apiKey.trim(),
    });
  };

  const keys = data?.keys || [];
  const now = Date.now();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="size-4 text-primary" />
            <span>{provider?.name || providerId} — API Key Pool</span>
          </DialogTitle>
          <DialogDescription>
            Add multiple API keys for round-robin rotation and automatic cooldown on{' '}
            <code className="font-mono text-xs">429</code> rate limits.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleAdd} className="flex flex-col sm:flex-row gap-2">
          <Input
            placeholder="Label (e.g. Account 2)"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="sm:w-40 text-xs"
          />
          <Input
            type="password"
            placeholder="Paste API key..."
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="flex-1 font-mono text-xs"
            required
          />
          <Button type="submit" size="sm" disabled={addMutation.isPending} className="shrink-0">
            {addMutation.isPending ? <Spinner /> : <Plus className="size-3.5" />}
            Add Key
          </Button>
        </form>

        <div className="space-y-2 max-h-64 overflow-y-auto pt-2">
          {isLoading ? (
            <div className="py-6 flex items-center justify-center text-xs text-muted-foreground gap-2">
              <Spinner className="text-primary" />
              <span>Loading key pool...</span>
            </div>
          ) : keys.length === 0 ? (
            <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              No pooled keys yet. The primary provider key (if set) is used until you add additional keys here.
            </div>
          ) : (
            keys.map((k) => {
              const inCooldown = k.cooldownUntil > now;
              return (
                <div
                  key={k.id}
                  className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 bg-muted/20"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold truncate">{k.label}</span>
                      {inCooldown ? (
                        <Badge variant="destructive" className="text-[10px] px-1.5 py-0">
                          429 Cooldown
                        </Badge>
                      ) : (
                        <Badge variant={k.isEnabled ? 'success' : 'secondary'} className="text-[10px] px-1.5 py-0">
                          {k.isEnabled ? 'Active' : 'Paused'}
                        </Badge>
                      )}
                    </div>
                    <span className="font-mono text-[11px] text-muted-foreground">{k.prefix}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      aria-label={`Toggle ${k.label}`}
                      checked={k.isEnabled}
                      disabled={toggleMutation.isPending}
                      onCheckedChange={(checked) =>
                        toggleMutation.mutate({ keyId: k.id, isEnabled: checked })
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-muted-foreground hover:text-destructive"
                      aria-label={`Delete ${k.label}`}
                      disabled={deleteMutation.isPending}
                      onClick={() => deleteMutation.mutate(k.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
