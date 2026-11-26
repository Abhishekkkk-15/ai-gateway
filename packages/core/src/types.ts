import { z } from 'zod';

export type ModelCapability = 'chat' | 'embeddings' | 'stt' | 'tts' | 'vision' | 'tools';

export interface UnifiedModel {
  id: string;                 // e.g. "llama-3.3-70b-versatile"
  providerId: string;         // e.g. "groq"
  slug: string;               // e.g. "groq/llama-3.3-70b-versatile"
  displayName: string;
  capabilities: ModelCapability[];
  contextWindow?: number;
  priority?: number;          // lower value = higher failover priority (default 100)
  isEnabled: boolean;
}

export interface GatewaySettings {
  enableKeyRotation: boolean;
  enableProviderFailover: boolean;
  keyCooldownSeconds: number;
}

export interface ProviderKeyEntry {
  id: string;
  providerId: string;
  label: string;
  apiKey: string;
  isEnabled: boolean;
  cooldownUntil: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  adapterType: string;        // 'openai-compatible' | 'google' | 'elevenlabs' | …
  baseUrl?: string;
  apiKey: string;
  extraHeaders?: Record<string, string>;
  customOptions?: Record<string, unknown>;
  isEnabled: boolean;
}

export interface GatewayKeyMetadata {
  id: string;
  name: string;
  keyHash: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt?: Date | null;
  expiresAt?: Date | null;
  rateLimitRpm?: number | null;
  isEnabled: boolean;
}

export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer';
  content: string | unknown[];
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface OpenAIChatCompletionRequest {
  model: string;
  messages: OpenAIChatMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[];
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: { type: 'text' | 'json_object' | 'json_schema'; [key: string]: unknown };
  [key: string]: unknown;
}

export interface OpenAISpeechRequest {
  model: string;
  input: string;
  voice: string;
  response_format?: 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';
  speed?: number;
}

export interface OpenAIEmbeddingRequest {
  model: string;
  input: string | string[] | number[] | number[][];
  dimensions?: number;
  encoding_format?: 'float' | 'base64';
  user?: string;
  [key: string]: unknown;
}

export interface OpenAIEmbeddingData {
  object: 'embedding';
  embedding: number[] | string;
  index: number;
}

export interface OpenAIEmbeddingResponse {
  object: 'list';
  data: OpenAIEmbeddingData[];
  model: string;
  usage: {
    prompt_tokens: number;
    total_tokens: number;
  };
}

export interface OpenAIImageGenerateRequest {
  prompt: string;
  model?: string;
  n?: number;
  quality?: 'standard' | 'hd' | string;
  response_format?: 'url' | 'b64_json' | string;
  size?: '256x256' | '512x512' | '1024x1024' | '1792x1024' | '1024x1792' | string;
  style?: 'vivid' | 'natural' | string;
  user?: string;
  [key: string]: unknown;
}

export interface OpenAIImageData {
  url?: string;
  b64_json?: string;
  revised_prompt?: string;
}

export interface OpenAIImageResponse {
  created: number;
  data: OpenAIImageData[];
}

export interface OpenAIModerationRequest {
  input: string | string[];
  model?: string;
  [key: string]: unknown;
}

export interface OpenAIModerationCategories {
  sexual?: boolean;
  hate?: boolean;
  harassment?: boolean;
  'self-harm'?: boolean;
  'sexual/minors'?: boolean;
  'hate/threatening'?: boolean;
  'violence/graphic'?: boolean;
  'self-harm/intent'?: boolean;
  'self-harm/instructions'?: boolean;
  'harassment/threatening'?: boolean;
  violence?: boolean;
  illicit?: boolean;
  'illicit/violent'?: boolean;
  [key: string]: boolean | undefined;
}

export interface OpenAIModerationCategoryScores {
  sexual?: number;
  hate?: number;
  harassment?: number;
  'self-harm'?: number;
  'sexual/minors'?: number;
  'hate/threatening'?: number;
  'violence/graphic'?: number;
  'self-harm/intent'?: number;
  'self-harm/instructions'?: number;
  'harassment/threatening'?: number;
  violence?: number;
  illicit?: number;
  'illicit/violent'?: number;
  [key: string]: number | undefined;
}

export interface OpenAIModerationResult {
  flagged: boolean;
  categories: OpenAIModerationCategories;
  category_scores: OpenAIModerationCategoryScores;
  category_applied_input_types?: Record<string, string[]>;
}

export interface OpenAIModerationResponse {
  id: string;
  model: string;
  results: OpenAIModerationResult[];
}

export interface OpenAIErrorEnvelope {
  error: {
    message: string;
    type: string;
    param?: string | null;
    code?: string | null;
  };
}

export interface RequestTelemetry {
  id?: string;
  timestamp: Date;
  modelSlug: string;
  providerId: string;
  gatewayKeyId?: string | null;
  statusCode: number;
  isStreaming: boolean;
  ttftMs?: number | null;
  latencyMs: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  errorMessage?: string | null;
}
