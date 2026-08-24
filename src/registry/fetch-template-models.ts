// src/registry/fetch-template-models.ts — test connection and list models for template providers

import { isBoolean, isNumber } from '../runtime/type-guards.js';
import { deriveBrand } from '../models/types.js';
import { resolveContextWindow } from '../models/context-window.js';
import type { ProviderTemplate } from '../providers/templates.js';
import { normalizeGoogleDisplayName, normalizeGoogleModelId } from './google-model-id.js';
import type { CachedModel } from './types.js';
import {
  getProviderDebugLogPath,
  makeTraceLogger,
  registerTraceSecret,
} from '../observability/trace-log.js';
import { classifyFreeStatus, isFreeStatus } from '../models/free-models.js';
import { PROVIDER_METADATA_TIMEOUT_MS } from '../config/timeouts.js';
import {
  OPENCODE_GO_COMPLETIONS_BASE_URL,
  OPENCODE_GO_PROVIDER_ID,
} from '../data/opencode-go-models.js';
import { isCredentialBearingHeader } from '../credentials/headers.js';
import { canonicalAnthropicBaseUrl } from './url-security.js';

const TEST_TIMEOUT_MS = PROVIDER_METADATA_TIMEOUT_MS;

type OpenAiModelListResponse = ProviderModelListRow[] | {
  data?: ProviderModelListRow[];
  models?: ProviderModelListRow[];
};

interface ProviderModelListRow {
  id?: string;
  name?: string;
  supported_parameters?: string[];
  context_length?: number;
  contextWindow?: number;
  context_window?: number;
  isFree?: boolean;
  pricing?: Record<string, string | number | undefined>;
  use_responses_lite?: boolean;
}

interface ProviderRequestHeaders {
  [name: string]: string;
  Accept: string;
}

function modelFormatForNpm(npm: string): 'anthropic' | 'openai' {
  return npm === '@ai-sdk/anthropic' ? 'anthropic' : 'openai';
}

function modelsUrl(baseUrl: string, template: ProviderTemplate): string {
  const trimmed = baseUrl.replace(/\/$/, '');
  if (template.modelsPath) {
    const path = template.modelsPath.startsWith('/') ? template.modelsPath : `/${template.modelsPath}`;
    return `${trimmed}${path}`;
  }
  
  // Note: the 'openai' token matches path segments like /v1/openai (DeepInfra
  // pattern) and custom proxies like /proxy/openai — both get /models appended
  // directly, not /v1/models. This is the intended heuristic.
  if (/\/(v\d+[a-z]*|openai|beta)$/.test(trimmed)) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
}

function toNumber(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const num = isNumber(value) ? value : Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function perMillion(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Number((value * 1_000_000).toPrecision(12));
}

function parseNativePricing(pricing: ProviderModelListRow['pricing']): CachedModel['cost'] | undefined {
  if (!pricing) return undefined;

  const inputPerToken =
    toNumber(pricing.prompt) ??
    toNumber(pricing.input) ??
    toNumber(pricing.input_cost_per_token) ??
    toNumber(pricing.inputCostPerToken);
  const outputPerToken =
    toNumber(pricing.completion) ??
    toNumber(pricing.output) ??
    toNumber(pricing.output_cost_per_token) ??
    toNumber(pricing.outputCostPerToken);

  const inputPerMillion =
    toNumber(pricing.input_per_1m_tokens) ??
    toNumber(pricing.inputPer1MTokens);
  const outputPerMillion =
    toNumber(pricing.output_per_1m_tokens) ??
    toNumber(pricing.outputPer1MTokens);

  const input = perMillion(inputPerToken) ?? inputPerMillion;
  const output = perMillion(outputPerToken) ?? outputPerMillion;
  if (input === undefined && output === undefined) return undefined;

  const cost: CachedModel['cost'] = {
    input: input ?? 0,
    output: output ?? 0,
  };

  const cacheRead = perMillion(toNumber(pricing.input_cache_read) ?? toNumber(pricing.cache_read));
  const cacheWrite = perMillion(toNumber(pricing.input_cache_write) ?? toNumber(pricing.cache_write));
  if (cacheRead !== undefined) cost.cache_read = cacheRead;
  if (cacheWrite !== undefined) cost.cache_write = cacheWrite;

  return cost;
}

function parseModelList(
  body: OpenAiModelListResponse,
  npm: string,
  allowBareArray = false,
): CachedModel[] {
  const rows = Array.isArray(body) ? (allowBareArray ? body : []) : body.data ?? body.models ?? [];
  const format = modelFormatForNpm(npm);
  const models: CachedModel[] = [];

  for (const row of rows) {
    const rawId = row.id?.trim();
    if (!rawId) continue;
    const { id, upstreamModelId } = normalizeGoogleModelId(rawId, npm);
    const family = id.split(/[-/:]/)[0] ?? id;
    const cost = parseNativePricing(row.pricing);
    const freeStatus = classifyFreeStatus({
      model: { cost, isFree: row.isFree },
    });
    const contextWindow =
      row.context_length ??
      row.contextWindow ??
      row.context_window ??
      resolveContextWindow(id);
    models.push({
      id,
      name: normalizeGoogleDisplayName(row.name, id),
      upstreamModelId,
      family,
      brand: deriveBrand(family),
      contextWindow,
      cost,
      isFree: isFreeStatus(freeStatus),
      freeStatus,
      modelFormat: format,
      npm,
      supportedParameters: Array.isArray(row.supported_parameters) ? row.supported_parameters : undefined,
      useResponsesLite: isBoolean(row.use_responses_lite) ? row.use_responses_lite : undefined,
    });
  }

  return models;
}

function materializeTemplateModel(
  template: ProviderTemplate,
  model: NonNullable<ProviderTemplate['staticModels']>[number],
  baseUrl: string,
): CachedModel {
  const npm = model.npm ?? template.npm;
  const { id, upstreamModelId } = normalizeGoogleModelId(model.id, npm);
  const family = model.family ?? (id.split(/[-/:]/)[0] ?? id);
  const freeStatus = model.freeStatus ?? classifyFreeStatus({ model });
  return {
    ...model,
    id,
    name: normalizeGoogleDisplayName(model.name, id),
    upstreamModelId: model.upstreamModelId ?? upstreamModelId,
    family,
    brand: model.brand ?? deriveBrand(family),
    contextWindow: model.contextWindow ?? resolveContextWindow(id),
    isFree: model.isFree ?? isFreeStatus(freeStatus),
    freeStatus,
    modelFormat: model.modelFormat ?? modelFormatForNpm(npm),
    npm,
    apiUrl: model.apiUrl ?? baseUrl,
  };
}

export function applyTemplateModelMetadata(
  template: ProviderTemplate,
  discovered: CachedModel[],
): CachedModel[] {
  const curated = new Map(
    (template.staticModels ?? []).map(model => {
      const normalized = materializeTemplateModel(template, model, model.apiUrl ?? '');
      return [normalized.id, normalized] as const;
    }),
  );
  const visible = template.staticModelPolicy === 'allowlist'
    ? discovered.filter(model => curated.has(model.id))
    : discovered;
  return visible.map(model => {
    const overlay = curated.get(model.id);
    return overlay ? Object.assign({}, model, overlay, { id: model.id }) : model;
  });
}

export interface FetchTemplateModelsResult {
  models: CachedModel[];
  baseUrl: string;
  error?: string;
  hint?: string;
}

/** Probe provider API with API key; returns models on success. */
export async function fetchTemplateModels(
  template: ProviderTemplate,
  apiKey: string,
  baseUrlOverride?: string,
  extraHeaders?: Record<string, string>,
): Promise<FetchTemplateModelsResult> {
  const trimmedOverride = baseUrlOverride?.trim();
  const configuredBaseUrl = (trimmedOverride || template.defaultBaseUrl)?.replace(/\/$/, '');
  if (!configuredBaseUrl) {
    return {
      models: [],
      baseUrl: '',
      error: 'This provider needs a base URL.',
    };
  }

  const baseUrl = template.npm === '@ai-sdk/anthropic'
    ? canonicalAnthropicBaseUrl(configuredBaseUrl)
    : configuredBaseUrl;
  if (baseUrl === null) {
    return {
      models: [],
      baseUrl: '',
      error: 'Anthropic-compatible discovery requires a safe credential URL.',
    };
  }

  if (template.id === OPENCODE_GO_PROVIDER_ID && baseUrl !== OPENCODE_GO_COMPLETIONS_BASE_URL) {
    return {
      models: [],
      baseUrl: '',
      error: `${template.name} does not support a custom API base URL.`,
      hint: 'This provider always uses its own endpoint. Remove the custom URL and try again.',
    };
  }

  if (template.modelSource === 'static-seed') {
    const models = (template.staticModels ?? [])
      .map(model => materializeTemplateModel(template, model, baseUrl));
    return { models, baseUrl };
  }

  const url = modelsUrl(baseUrl, template);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);

  const headers: ProviderRequestHeaders = { Accept: 'application/json' };
  if (template.npm === '@ai-sdk/anthropic') headers['anthropic-version'] = '2023-06-01';
  for (const configured of [template.headers, extraHeaders]) {
    for (const [name, value] of Object.entries(configured ?? {})) {
      if (!isCredentialBearingHeader(name)) headers[name] = value;
    }
  }
  const trimmedApiKey = apiKey.trim();
  if (template.npm === '@ai-sdk/anthropic') {
    if (trimmedApiKey) headers['x-api-key'] = trimmedApiKey;
  } else if (trimmedApiKey) {
    headers['Authorization'] = `Bearer ${trimmedApiKey}`;
  }

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      return {
        models: [],
        baseUrl,
        error: 'Provider redirected the connection test.',
        hint: 'Check the base URL — redirects are blocked for security.',
      };
    }

    let logTrace: ((msg: string) => void) | undefined;
    if (process.env.CLODEX_TRACE === '1') {
      if (trimmedApiKey) registerTraceSecret(trimmedApiKey);
      logTrace = makeTraceLogger(getProviderDebugLogPath());
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      if (logTrace) {
        logTrace(`[fetchTemplateModels] HTTP ${response.status} from ${url}`);
        logTrace(`[fetchTemplateModels] Body: ${body}`);
      }
      const detail = body.slice(0, 200).trim();
      if (response.status === 401 || response.status === 403) {
        return {
          models: [],
          baseUrl,
          error: 'API key was rejected.',
          hint: template.signupUrl
            ? `Get or verify your key at ${template.signupUrl}`
            : 'Double-check the key you pasted.',
        };
      }
      return {
        models: [],
        baseUrl,
        error: `Provider returned HTTP ${response.status}.`,
        hint: detail || 'Check your API key and try again.',
      };
    }

    const rawBodyText = await response.text().catch(() => '');
    if (logTrace) {
      logTrace(`[fetchTemplateModels] HTTP ${response.status} from ${url}`);
      logTrace(`[fetchTemplateModels] Body: ${rawBodyText}`);
    }

    let json: OpenAiModelListResponse = {};
    try {
      if (rawBodyText.trim()) {
        // SAFETY: parseModelList validates each optional model-list field before use.
        json = JSON.parse(rawBodyText) as OpenAiModelListResponse;
      }
    } catch {
      // Failed to parse, use empty object
    }

    const discovered = parseModelList(json, template.npm, template.id === OPENCODE_GO_PROVIDER_ID);
    const models = applyTemplateModelMetadata(template, discovered);
    if (models.length === 0) {
      const filteredOut = template.staticModelPolicy === 'allowlist' && discovered.length > 0;
      return {
        models: [],
        baseUrl,
        error: filteredOut
          ? `Connected, but none of the ${discovered.length} models upstream returned are supported.`
          : 'Connected but no models were returned.',
        hint: filteredOut
          ? 'The upstream catalog may have renamed its models, or clodex\'s list may be out of date.'
          : 'The API key may be valid but model listing is unavailable for this provider.',
      };
    }

    return { models, baseUrl };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = message.includes('abort') || message.includes('Abort');
    return {
      models: [],
      baseUrl,
      error: timedOut ? 'Connection timed out after 10 seconds.' : 'Could not reach the provider.',
      hint: timedOut
        ? 'Check your network or try again.'
        : 'Verify the provider is online and your API key is correct.',
    };
  } finally {
    clearTimeout(timer);
  }
}
