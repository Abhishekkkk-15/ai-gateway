import type { FastifyPluginAsync } from 'fastify';
import { authenticateGatewayKey } from './auth.js';
import { createOpenAIError, type OpenAIEmbeddingRequest } from '@ai-gateway/core';
import { executeWithFailover } from '../../services/failover.js';

export const v1EmbeddingsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: OpenAIEmbeddingRequest }>(
    '/v1/embeddings',
    { preHandler: authenticateGatewayKey },
    async (request, reply) => {
      const startTime = Date.now();
      const body = request.body;

      if (!body || !body.model) {
        return reply.status(400).send(
          createOpenAIError(
            'The model parameter is required.',
            400,
            'invalid_request_error',
            'missing_required_parameter'
          )
        );
      }

      if (
        body.input === undefined ||
        body.input === null ||
        body.input === '' ||
        (Array.isArray(body.input) && body.input.length === 0)
      ) {
        return reply.status(400).send(
          createOpenAIError(
            'The input parameter is required and cannot be empty.',
            400,
            'invalid_request_error',
            'missing_required_parameter'
          )
        );
      }

      const routes = fastify.routingCache.resolveRoutes(body.model);
      if (routes.length === 0) {
        const errorMsg = fastify.routingCache.explainMissingModel(body.model);
        return reply.status(404).send(
          createOpenAIError(
            errorMsg,
            404,
            'invalid_request_error',
            'model_not_found'
          )
        );
      }

      const capableRoutes = routes.filter((r) => r.model.capabilities.includes('embeddings'));
      if (capableRoutes.length === 0) {
        const primary = routes[0];
        return reply.status(400).send(
          createOpenAIError(
            `Model '${primary.model.slug}' does not support embeddings. Model capabilities: [${primary.model.capabilities.join(', ')}].`,
            400,
            'invalid_request_error'
          )
        );
      }

      const gatewayKeyId = (request as unknown as { gatewayKeyId?: string }).gatewayKeyId;

      // Handle client disconnect abortion
      const abortController = new AbortController();
      request.raw.on('close', () => {
        if (!reply.raw.writableEnded) {
          abortController.abort();
        }
      });
      if (request.signal) {
        request.signal.addEventListener('abort', () => abortController.abort());
      }

      let activeRoute = capableRoutes[0];

      try {
        const failoverResult = await executeWithFailover({
          routingCache: fastify.routingCache,
          routes: capableRoutes,
          signal: abortController.signal,
          execute: (attemptRoute, attemptProvider) => {
            const upstreamPayload: OpenAIEmbeddingRequest = {
              ...body,
              model: attemptRoute.model.id,
            };
            return attemptRoute.adapter.createEmbeddings
              ? attemptRoute.adapter.createEmbeddings(upstreamPayload, attemptProvider, abortController.signal)
              : fastify.providerRegistry.getGenericAdapter().createEmbeddings!(
                  upstreamPayload,
                  attemptProvider,
                  abortController.signal
                );
          },
        });

        activeRoute = failoverResult.route;
        const upstreamResponse = failoverResult.response;
        const { model, provider } = activeRoute;

        reply.status(upstreamResponse.status);

        if (!upstreamResponse.ok) {
          const latencyMs = Date.now() - startTime;
          const errorText = await upstreamResponse.text().catch(() => 'Upstream error');

          fastify.telemetryQueue.enqueue({
            timestamp: new Date(),
            modelSlug: model.slug,
            providerId: provider.id,
            gatewayKeyId,
            statusCode: upstreamResponse.status,
            isStreaming: false,
            latencyMs,
            errorMessage: errorText.slice(0, 500),
          });

          try {
            const parsed = JSON.parse(errorText);
            const cleanMessage =
              parsed?.detail?.message ||
              parsed?.error?.message ||
              parsed?.message ||
              errorText;
            return reply.send(
              createOpenAIError(
                cleanMessage,
                upstreamResponse.status,
                parsed?.error?.type || 'upstream_error',
                parsed?.error?.code
              )
            );
          } catch {
            return reply.send(
              createOpenAIError(errorText, upstreamResponse.status, 'upstream_error')
            );
          }
        }

        const data = await upstreamResponse.json();
        const latencyMs = Date.now() - startTime;

        fastify.telemetryQueue.enqueue({
          timestamp: new Date(),
          modelSlug: model.slug,
          providerId: provider.id,
          gatewayKeyId,
          statusCode: 200,
          isStreaming: false,
          latencyMs,
          promptTokens: (data as { usage?: { prompt_tokens?: number } })?.usage?.prompt_tokens,
          completionTokens: 0,
        });

        reply.header('Content-Type', 'application/json');
        return reply.send(data);
      } catch (err: unknown) {
        const latencyMs = Date.now() - startTime;
        const message = err instanceof Error ? err.message : 'Embedding request failed';

        fastify.telemetryQueue.enqueue({
          timestamp: new Date(),
          modelSlug: activeRoute.model.slug,
          providerId: activeRoute.provider.id,
          gatewayKeyId,
          statusCode: 500,
          isStreaming: false,
          latencyMs,
          errorMessage: message,
        });

        return reply
          .status(500)
          .send(createOpenAIError(message, 500, 'internal_error'));
      }
    }
  );
};
