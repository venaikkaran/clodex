// src/providers/templates.ts — builtin provider templates for clodex providers add

import { PROVIDER_METADATA_TIMEOUT_MS } from '../config/timeouts.js';
import {
  buildOpenCodeGoModels,
  OPENCODE_GO_COMPLETIONS_BASE_URL,
  OPENCODE_GO_PROVIDER_ID,
  OPENCODE_GO_PROVIDER_NAME,
} from '../data/opencode-go-models.js';
import type { CachedModel } from '../registry/types.js';
import { isObject, isString } from '../runtime/type-guards.js';
import { diagnosticRecord, type DiagnosticValue } from '../observability/trace-log.js';

type ProviderAuthType = 'api' | 'oauth' | 'none';
export type ProviderModelSource = 'api-list' | 'static-seed' | 'manual-only';
type ProviderStaticModelPolicy = 'overlay' | 'allowlist';
type ProviderTemplateModel = Pick<CachedModel, 'id' | 'name'>
  & Partial<Omit<CachedModel, 'id' | 'name'>>;

export interface ProviderTemplate {
  id: string;
  name: string;
  authType: ProviderAuthType;
  npm: string;
  defaultBaseUrl?: string;
  modelsPath?: string;
  signupUrl?: string;
  urlPlaceholder?: string;
  urlPrompt?: string;
  apiKeyOptional?: boolean;
  anonymousFreeModels?: boolean;
  /** Static headers this provider requires on every request (model listing and runtime). */
  headers?: Record<string, string>;
  modelSource: ProviderModelSource;
  staticModels?: ProviderTemplateModel[];
  staticModelPolicy?: ProviderStaticModelPolicy;
  preserveModelPricing?: boolean;
  verifyCredential?: (apiKey: string) => Promise<string | null>;
  supported: boolean;
  addable?: boolean;
  hidden?: boolean;
  unsupportedReason?: string;
}

export async function verifyOpenCodeGoCredential(apiKey: string): Promise<string | null> {
  const model = buildOpenCodeGoModels().find(entry => entry.modelFormat === 'openai');
  if (!model) return null;
  try {
    const response = await fetch(`${OPENCODE_GO_COMPLETIONS_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: model.upstreamModelId ?? model.id }),
      signal: AbortSignal.timeout(PROVIDER_METADATA_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      try {
        const parsed: DiagnosticValue = JSON.parse(await response.text());
        const root = parsed && isObject(parsed) && !Array.isArray(parsed)
          ? diagnosticRecord(parsed)
          : undefined;
        const error = root?.error && isObject(root.error) && !Array.isArray(root.error)
          ? diagnosticRecord(root.error)
          : undefined;
        const errorType = isString(error?.type) ? error.type : '';
        const message = isString(error?.message) ? error.message : '';
        const authRejected = /^(?:auth|authentication)(?:_?error)?$/i.test(errorType)
          || /\b(?:invalid|bad|missing|expired|incorrect)\b[^.]{0,40}\bapi[ _-]?key\b/i.test(message)
          || /\bapi[ _-]?key\b[^.]{0,40}\b(?:invalid|not valid|expired|incorrect|missing)\b/i.test(message)
          || /\bauthentication (?:failed|error)\b/i.test(message);
        if (authRejected) {
          return 'OpenCode Go rejected this API key (authentication failed). Check the key and try again.';
        }
      } catch {
        // An unparseable rejection is not proof that the key is invalid.
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    // Fail open: discovery will surface network errors without mislabeling the key.
  }
  return null;
}

/** Built-in provider templates. xAI is subscription-only; no API-key template is present. */
const PROVIDER_TEMPLATES: ProviderTemplate[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    authType: 'api',
    npm: '@ai-sdk/openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    signupUrl: 'https://platform.openai.com/api-keys',
    modelSource: 'api-list',
    supported: true,
  },
  {
    id: OPENCODE_GO_PROVIDER_ID,
    name: OPENCODE_GO_PROVIDER_NAME,
    authType: 'api',
    npm: '@ai-sdk/openai-compatible',
    defaultBaseUrl: OPENCODE_GO_COMPLETIONS_BASE_URL,
    modelsPath: '/models',
    signupUrl: 'https://opencode.ai',
    modelSource: 'api-list',
    verifyCredential: verifyOpenCodeGoCredential,
    get staticModels() { return buildOpenCodeGoModels(); },
    staticModelPolicy: 'allowlist',
    preserveModelPricing: true,
    supported: true,
  },
  {
    id: 'openai-oauth',
    name: 'OpenAI (ChatGPT)',
    authType: 'oauth',
    npm: '@ai-sdk/openai',
    signupUrl: 'https://chatgpt.com',
    modelSource: 'api-list',
    supported: true,
  },
  {
    id: 'xai-oauth',
    name: 'xAI (SuperGrok)',
    authType: 'oauth',
    npm: '@ai-sdk/xai',
    defaultBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
    signupUrl: 'https://grok.com',
    modelSource: 'static-seed',
    staticModels: [{ id: 'grok-4.6', name: 'Grok 4.6' }],
    supported: true,
  },
];

export function listSupportedTemplates(): ProviderTemplate[] {
  return PROVIDER_TEMPLATES
    .filter(t => t.supported && t.authType === 'api' && t.addable !== false && !t.hidden)
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/** Supported templates not yet present in the user's registry. */
export function listAddableTemplates(configuredIds: Iterable<string> = []): ProviderTemplate[] {
  const configured = new Set(configuredIds);
  return listSupportedTemplates().filter(t => !configured.has(t.id));
}

export function listVisibleOAuthTemplates(configuredIds: Iterable<string> = []): ProviderTemplate[] {
  const configured = new Set(configuredIds);
  return PROVIDER_TEMPLATES
    .filter(t => t.authType === 'oauth' && t.supported && t.addable !== false && !t.hidden && !configured.has(t.id))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

export function getTemplateById(id: string): ProviderTemplate | undefined {
  return PROVIDER_TEMPLATES.find(t => t.id === id);
}

export function filterTemplates(templates: ProviderTemplate[], query: string): ProviderTemplate[] {
  const q = query.trim().toLowerCase();
  if (!q) return templates;
  return templates.filter(
    t =>
      t.id.toLowerCase().includes(q) ||
      t.name.toLowerCase().includes(q) ||
      t.npm.toLowerCase().includes(q),
  );
}
