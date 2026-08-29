// src/data/openai-oauth-models.ts
//
// Static seed list of GPT models accessible via ChatGPT Plus / Pro OAuth.
//
// WHY STATIC: The ChatGPT OAuth backend (chatgpt.com/backend-api/codex) does not
// expose a standard GET /v1/models endpoint. OAuth access tokens from auth.openai.com
// are NOT the same as developer API keys (sk-...) and are rejected by api.openai.com/v1/models.
// See provider-factory.ts: OpenAI OAuth routes inference to chatgpt.com/backend-api/codex,
// not api.openai.com.
//
// These are models confirmed to work via the ChatGPT Codex backend. Models are available
// depending on subscription tier (Plus vs Pro). We include the full set here and let the
// user discover what their tier unlocks at inference time.
//
// Update this list when OpenAI adds new models to their ChatGPT OAuth offering.

import type { CachedModel } from '../registry/types.js';
import { resolveContextWindow } from '../models/context-window.js';
import { deriveBrand } from '../models/types.js';
import { DEFAULT_EFFECTIVE_CONTEXT_PERCENT } from '../models/context-modes.js';

interface OAuthModelSeed {
  id: string;
  name: string;
  /** ChatGPT Codex client input window, which may differ from the public API model. */
  contextWindow?: number;
  maxContextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  /** Backend capability seed — mirrors the live use_responses_lite flag. */
  useResponsesLite?: boolean;
}

const GPT_5_6_CONTEXT_WINDOW = 272_000;
const GPT_5_6_MAX_CONTEXT_WINDOW = 872_000;
const GPT_5_6_PRICING_NOTE =
  'Above it, OpenAI prices the full request at 2x input and 1.5x output.';

// Models that the ChatGPT Codex backend (chatgpt.com/backend-api/codex) explicitly rejects
// for OAuth-authenticated ChatGPT accounts. The API returns HTTP 400 with:
//   "The '<model>' model is not supported when using Codex with a ChatGPT account."
// These models may be valid via OpenAI developer API keys (api.openai.com) — they are
// only excluded from the OAuth path. Update this set when OpenAI changes availability.
export const CHATGPT_CODEX_UNSUPPORTED_MODELS = new Set<string>([
  'gpt-5.5-fast',   // confirmed: rejected by chatgpt.com/backend-api/codex
]);

// Models available via ChatGPT Plus/Pro OAuth (chatgpt.com/backend-api/codex).
// Ordered from newest to oldest within each tier.
const OPENAI_OAUTH_MODEL_SEEDS: OAuthModelSeed[] = [
  // GPT-5.6 family (Sol / Terra / Luna)
  { id: 'gpt-5.6-sol',          name: 'GPT-5.6 Sol',       contextWindow: GPT_5_6_CONTEXT_WINDOW, maxContextWindow: GPT_5_6_MAX_CONTEXT_WINDOW, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true },
  { id: 'gpt-5.6-terra',        name: 'GPT-5.6 Terra',     contextWindow: GPT_5_6_CONTEXT_WINDOW, maxContextWindow: GPT_5_6_MAX_CONTEXT_WINDOW, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true },
  { id: 'gpt-5.6-luna',         name: 'GPT-5.6 Luna',      contextWindow: GPT_5_6_CONTEXT_WINDOW, maxContextWindow: GPT_5_6_MAX_CONTEXT_WINDOW, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true },
  // GPT-5.5 family (Pro)
  { id: 'gpt-5.5',              name: 'GPT-5.5',           contextWindow: 272_000, reasoning: true },
  // GPT-5.4 family
  { id: 'gpt-5.4',              name: 'GPT-5.4',           contextWindow: 272_000 },
  { id: 'gpt-5.4-mini',         name: 'GPT-5.4 Mini',      contextWindow: 272_000 },
  // GPT-5 base (Pro / Plus)
  { id: 'gpt-5',                name: 'GPT-5',             contextWindow: 272_000, reasoning: true },
  // o-series reasoning (Plus+)
  { id: 'o4-mini',              name: 'o4 Mini',           reasoning: true },
  { id: 'o3',                   name: 'o3',                reasoning: true },
  { id: 'o3-mini',              name: 'o3 Mini',           reasoning: true },
  { id: 'o1',                   name: 'o1',                reasoning: true },
  { id: 'o1-mini',              name: 'o1 Mini',           reasoning: true },
];

export function openAiPricingMetadata(
  id: string,
): { pricingBoundary?: number; pricingBoundaryNote?: string } {
  return /^gpt-5\.[56]/.test(id)
    ? { pricingBoundary: 272_000, pricingBoundaryNote: GPT_5_6_PRICING_NOTE }
    : {};
}

export function applyOAuthSeedContextMetadata(models: CachedModel[]): CachedModel[] {
  const seeds = new Map(buildOpenAiOAuthModels().map(model => [model.id, model]));
  return models.map(model => {
    const seed = seeds.get(model.id);
    const pricing = openAiPricingMetadata(model.id);
    const legacyForcedOneM = model.contextWindow === 1_000_000
      && seed?.maxContextWindow !== undefined
      && model.maxContextWindow === undefined
      && model.effectiveContextPercent === undefined
      && model.pricingBoundary === undefined;
    return {
      ...model,
      contextWindow: legacyForcedOneM ? seed.contextWindow : model.contextWindow,
      maxContextWindow: model.maxContextWindow ?? seed?.maxContextWindow,
      effectiveContextPercent: model.effectiveContextPercent
        ?? seed?.effectiveContextPercent
        ?? DEFAULT_EFFECTIVE_CONTEXT_PERCENT,
      pricingBoundary: model.pricingBoundary ?? seed?.pricingBoundary ?? pricing.pricingBoundary,
      pricingBoundaryNote: model.pricingBoundaryNote
        ?? seed?.pricingBoundaryNote
        ?? pricing.pricingBoundaryNote,
      maxOutputTokens: model.maxOutputTokens ?? seed?.maxOutputTokens,
    };
  });
}

export function buildOpenAiOAuthModels(): CachedModel[] {
  return OPENAI_OAUTH_MODEL_SEEDS.map(seed => {
    const prefix = seed.id.split('-')[0] ?? seed.id;
    const pricing = openAiPricingMetadata(seed.id);
    return {
      id: seed.id,
      name: seed.name,
      upstreamModelId: seed.id,
      family: prefix,
      brand: deriveBrand(prefix),
      contextWindow: resolveContextWindow(seed.id, seed.contextWindow),
      maxContextWindow: seed.maxContextWindow,
      effectiveContextPercent: DEFAULT_EFFECTIVE_CONTEXT_PERCENT,
      pricingBoundary: pricing.pricingBoundary,
      pricingBoundaryNote: pricing.pricingBoundaryNote,
      maxOutputTokens: seed.maxOutputTokens,
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai',
      reasoning: seed.reasoning,
      useResponsesLite: seed.useResponsesLite,
    };
  });
}
