// src/registry/materialize.ts — registry entries → LocalProvider runtime shape

import { shouldHideModel, type CompatibilityAgent } from '../models/compatibility.js';
import { deriveBrand } from '../models/types.js';
import { resolveContextWindow } from '../models/context-window.js';
import type { LocalProvider, LocalProviderModel } from '../types.js';
import { normalizeGoogleDisplayName, normalizeGoogleModelId } from './google-model-id.js';
import { findModelsDevModel } from './models-dev.js';
import type { CachedModel, ProviderRegistry, RegistryProvider } from './types.js';
import { isValidProviderId } from './validate.js';
import { classifyFreeStatus, isFreeStatus } from '../models/free-models.js';
import { OPENCODE_GO_PROVIDER_ID, openCodeGoApiUrl } from '../data/opencode-go-models.js';
import { getTemplateById } from '../providers/templates.js';
import { applyTemplateModelMetadata } from './fetch-template-models.js';
import { resolveAnthropicAuthMode } from '../anthropic-auth-mode.js';
import { canonicalAnthropicBaseUrl, canonicalOpenAiBaseUrl } from './url-security.js';
import {
  contextLimitsFrom,
  resolveContextStop,
  selectedContextStop,
} from '../models/context-modes.js';
import { applyOAuthSeedContextMetadata } from '../data/openai-oauth-models.js';

export type CredentialResolver = (provider: RegistryProvider) => string | null;

/** Map an AI SDK npm package + API URL to the endpoint shape clodex should use. */
function resolveEndpoint(
  npm: string,
  apiUrl: string,
): { format: 'anthropic' | 'openai'; baseUrl?: string; completionsUrl?: string } | null {
  if (!npm) return null;
  if (npm === '@ai-sdk/anthropic') {
    const baseUrl = canonicalAnthropicBaseUrl(apiUrl || 'https://api.anthropic.com');
    return baseUrl === null ? null : { format: 'anthropic', baseUrl };
  }
  if (npm === '@ai-sdk/openai-compatible') {
    if (!apiUrl) return null;
    const baseUrl = canonicalOpenAiBaseUrl(apiUrl);
    return baseUrl === null
      ? null
      : { format: 'openai', baseUrl, completionsUrl: `${baseUrl}/chat/completions` };
  }
  // Any other npm — SDK adapter owns endpoints.
  return { format: 'openai' };
}

export interface MaterializeOptions {
  agent?: CompatibilityAgent;
}

function isChatGptOAuthProvider(provider: RegistryProvider): boolean {
  const template = provider.templateId || provider.id;
  return provider.authType === 'oauth'
    && (template === 'openai' || template === 'openai-oauth' || provider.id === 'openai-oauth');
}

export function projectProviderCachedModels(provider: RegistryProvider): CachedModel[] {
  const cached = provider.modelsCache?.models ?? [];
  if (isChatGptOAuthProvider(provider)) return applyOAuthSeedContextMetadata(cached);
  const retained = provider.id === OPENCODE_GO_PROVIDER_ID
    || provider.templateId === OPENCODE_GO_PROVIDER_ID;
  if (!retained) return cached;
  const template = getTemplateById(OPENCODE_GO_PROVIDER_ID);
  return template ? applyTemplateModelMetadata(template, cached) : [];
}

function projectContextStop(
  cached: CachedModel,
  providerId: string,
  modelId: string,
): Pick<LocalProviderModel, 'contextWindow' | 'rawContextWindow' | 'contextStop' | 'pricingBoundary'> {
  const limits = contextLimitsFrom(cached, resolveContextWindow(modelId));
  const stop = selectedContextStop(providerId, modelId);
  const resolved = resolveContextStop(limits, stop);
  const projected: ReturnType<typeof projectContextStop> = {
    contextWindow: resolved.effective,
  };
  if (resolved.raw !== resolved.effective) projected.rawContextWindow = resolved.raw;
  if (stop !== 'standard') projected.contextStop = stop;
  if (limits.pricingBoundary !== undefined) projected.pricingBoundary = limits.pricingBoundary;
  return projected;
}

export function cachedModelToLocal(
  cached: CachedModel,
  provider: RegistryProvider,
): LocalProviderModel | null {
  const freeStatus = classifyFreeStatus({
    model: cached,
    providerId: provider.id,
    templateId: provider.templateId,
  });

  const customAnthropic = provider.templateId === 'custom-anthropic';
  const customOpenAi = provider.templateId === 'custom-openai';
  const npm = customAnthropic
    ? '@ai-sdk/anthropic'
    : customOpenAi
      ? '@ai-sdk/openai-compatible'
      : (cached.npm ?? provider.api.npm ?? '');
  let apiUrl = customAnthropic || customOpenAi
    ? (provider.api.url ?? '')
    : (cached.apiUrl ?? provider.api.url ?? '');
  const retainedOpenCodeGo = provider.id === OPENCODE_GO_PROVIDER_ID
    || provider.templateId === OPENCODE_GO_PROVIDER_ID;
  if (retainedOpenCodeGo) {
    const pinnedUrl = openCodeGoApiUrl(npm);
    if (!pinnedUrl) return null;
    apiUrl = pinnedUrl;
  }
  const endpoint = resolveEndpoint(npm, apiUrl);
  if (endpoint === null) return null;

  const modelsDev = findModelsDevModel(provider.id, cached.id);
  const { id } = normalizeGoogleModelId(cached.id, npm);
  const normalizedUpstream = normalizeGoogleModelId(cached.upstreamModelId ?? cached.id, npm).upstreamModelId;
  const family = npm === '@ai-sdk/google' ? (id.split(/[-/:]/)[0] ?? id) : (cached.family ?? '');

  return {
    id,
    name: npm === '@ai-sdk/google' ? normalizeGoogleDisplayName(cached.name, id) : cached.name,
    family,
    brand: npm === '@ai-sdk/google' ? deriveBrand(family) : (cached.brand ?? deriveBrand(cached.family ?? '')),
    modelFormat: customAnthropic
      ? 'anthropic'
      : customOpenAi
        ? 'openai'
        : (cached.modelFormat === 'anthropic' || cached.modelFormat === 'openai'
            ? cached.modelFormat
            : endpoint.format),
    upstreamModelId: normalizedUpstream,
    baseUrl: endpoint.format === 'anthropic' ? endpoint.baseUrl : undefined,
    completionsUrl: endpoint.completionsUrl,
    npm: npm || undefined,
    apiBaseUrl: endpoint.baseUrl ?? (apiUrl || undefined),
    cost: cached.cost,
    isFree: isFreeStatus(freeStatus),
    freeStatus,
    ...projectContextStop(cached, provider.id, id),
    maxOutputTokens: cached.maxOutputTokens,
    supportedParameters: cached.supportedParameters,
    reasoning: cached.reasoning ?? modelsDev?.reasoning,
    interleavedReasoningField: cached.interleavedReasoningField ?? modelsDev?.interleaved?.field,
    useResponsesLite: cached.useResponsesLite,
    compHash: cached.compHash,
    modalities: cached.modalities,
    compatibility: cached.compatibility,
    anthropicAuthMode: resolveAnthropicAuthMode(provider),
  };
}

export function isAnonymousProvider(
  provider: Pick<RegistryProvider, 'authRef' | 'authType'>,
): boolean {
  return provider.authType === 'none' && provider.authRef === 'none:anonymous';
}

function isLegacyAnonymousCustomEndpoint(
  provider: RegistryProvider,
  credential: string | null,
): boolean {
  return provider.authType === undefined
    && (provider.templateId === 'custom-openai' || provider.templateId === 'custom-anthropic')
    && provider.authRef === `keyring:provider:${provider.id}`
    && credential === 'local';
}

function materializeOne(
  provider: RegistryProvider,
  resolveCredential: CredentialResolver,
  agent: CompatibilityAgent,
): LocalProvider | null {
  if (!provider.enabled) return null;
  if (!isValidProviderId(provider.id)) return null;

  const freeOnly = provider.subscriptionFilter === 'free';
  const explicitAnonymous = isAnonymousProvider(provider);
  const credential = explicitAnonymous ? null : resolveCredential(provider);
  const legacyAnonymous = isLegacyAnonymousCustomEndpoint(provider, credential);
  if (provider.authType === undefined && credential === 'local' && !legacyAnonymous) return null;
  const anonymous = explicitAnonymous || legacyAnonymous;
  const apiKey = anonymous ? '' : credential ?? '';
  const models: LocalProviderModel[] = [];
  const materializedModels = projectProviderCachedModels(provider);
  for (const cached of materializedModels) {
    const freeStatus = classifyFreeStatus({
      model: cached,
      providerId: provider.id,
      templateId: provider.templateId,
    });
    if (freeOnly && !isFreeStatus(freeStatus)) continue;
    const model = cachedModelToLocal(cached, provider);
    if (!model) continue;
    if (shouldHideModel({ providerId: provider.id, modelId: model.id, agent })) continue;
    models.push(model);
  }
  if (models.length === 0) return null;

  if (!apiKey.trim() && !anonymous) return null;

  return {
    id: provider.id,
    name: provider.name,
    apiKey,
    authRef: anonymous ? 'none:anonymous' : provider.authRef,
    authType: anonymous ? 'none' : provider.authType,
    headers: provider.api.headers,
    models,
  };
}

/** Convert enabled registry providers with credentials into launch-time LocalProvider[]. */
export function materializeRegistry(
  registry: ProviderRegistry,
  resolveCredential: CredentialResolver,
  opts?: MaterializeOptions,
): LocalProvider[] {
  const agent = opts?.agent ?? 'claude';
  const result: LocalProvider[] = [];
  for (const provider of registry.providers) {
    const local = materializeOne(provider, resolveCredential, agent);
    if (local) result.push(local);
  }
  return result;
}
