import { createOpenAIError, type ProviderConfig } from '@ai-gateway/core';
import type { ResolvedRoute, RoutingCache } from '../cache/routing-cache.js';

export interface ExecuteWithFailoverParams {
  routingCache: RoutingCache;
  routes: ResolvedRoute[];
  execute: (route: ResolvedRoute, provider: ProviderConfig) => Promise<Response>;
  signal?: AbortSignal;
}

export interface FailoverResult {
  response: Response;
  route: ResolvedRoute;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  return false;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 401 || status === 403 || status >= 500;
}

export async function executeWithFailover(
  params: ExecuteWithFailoverParams
): Promise<FailoverResult> {
  const { routingCache, routes, execute, signal } = params;
  if (routes.length === 0) {
    throw new Error('No routes available for failover execution.');
  }

  let lastResponse: Response | null = null;
  let lastRoute: ResolvedRoute | null = null;
  let lastError: unknown = null;

  for (const route of routes) {
    const providerId = route.provider.id;
    const maxAttempts = Math.max(1, routingCache.getProviderKeyPoolSize(providerId));
    const triedKeyIds = new Set<string>();

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const acquired = routingCache.acquireProviderKey(providerId, triedKeyIds);
      if (!acquired) {
        // Fallback: if provider has an inline key on route.provider and no pool entry was acquired on attempt 0
        if (attempt === 0 && route.provider.apiKey && maxAttempts === 1 && triedKeyIds.size === 0) {
          triedKeyIds.add(`${providerId}:inline`);
          try {
            const response = await execute(route, route.provider);
            if (response.ok || !isRetryableStatus(response.status)) {
              return { response, route };
            }
            lastResponse = response;
            lastRoute = route;
            break;
          } catch (err) {
            if (isAbortError(err, signal)) throw err;
            lastError = err;
            break;
          }
        }
        break; // No more healthy keys on this provider; fail over to next provider
      }

      triedKeyIds.add(acquired.keyId);
      const providerWithKey: ProviderConfig = {
        ...route.provider,
        apiKey: acquired.apiKey,
      };

      try {
        const response = await execute(route, providerWithKey);

        if (response.ok || !isRetryableStatus(response.status)) {
          return { response, route };
        }

        if (response.status === 429) {
          routingCache.markKeyCooldown(
            providerId,
            acquired.keyId,
            response.headers.get('retry-after')
          );
        }

        lastResponse = response;
        lastRoute = route;
      } catch (err) {
        if (isAbortError(err, signal)) {
          throw err;
        }
        lastError = err;
      }
    }
  }

  if (lastResponse && lastRoute) {
    return { response: lastResponse, route: lastRoute };
  }

  if (lastError) {
    throw lastError;
  }

  // All keys across all candidate providers were already in active cooldown
  return {
    response: new Response(
      JSON.stringify(
        createOpenAIError(
          'All configured API keys for the requested model are temporarily rate-limited. Please retry shortly.',
          429,
          'rate_limit_error',
          'rate_limit_exceeded'
        )
      ),
      {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      }
    ),
    route: routes[0],
  };
}
