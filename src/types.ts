// src/types.ts

import type { FreeStatus } from './models/free-models.js';
import type { ModelRuntimeCompatibility } from './model-runtime-compatibility.js';
import type { UnsupportedEffortPolicy } from './models/effort-policy.js';
import type { AnthropicAuthMode } from './anthropic-auth-mode.js';
import type { CompactionMode } from './compaction-mode.js';

type StarterCommand =
  | 'root'
  | 'start'
  | 'stop'
  | 'claude'
  | 'server'
  | 'daemon'
  | 'accounts'
  | 'models'
  | 'profiles'
  | 'providers'
  | 'patch';

export interface ModelCost {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export type ProviderDataValue = string | number | boolean | null
  | ProviderDataValue[]
  | { [key: string]: ProviderDataValue };


export interface LocalProviderModel {
  id: string;
  name: string;
  family: string;
  brand: string;
  modelFormat: 'anthropic' | 'openai';
  /** Wire id sent to the upstream API (OpenCode api.id); may differ from catalog id, e.g. gpt-5.5-fast → gpt-5.5. */
  upstreamModelId: string;
  baseUrl?: string;        // set for anthropic-format models
  completionsUrl?: string; // set for openai-format models
  npm?: string;            // OpenCode api.npm package, e.g. @ai-sdk/xai (SDK routing)
  apiBaseUrl?: string;     // raw api.url, for openai-compatible/openrouter SDK base URL
  cost?: ModelCost;
  contextWindow?: number;
  rawContextWindow?: number;
  contextStop?: 'standard' | 'max' | number;
  pricingBoundary?: number;
  maxOutputTokens?: number;
  /** Provider-reported request parameters, e.g. OpenRouter supported_parameters. */
  supportedParameters?: string[];
  /** Broad model metadata: model can produce reasoning/thinking output. */
  reasoning?: boolean;
  /** Streaming/interleaved reasoning field name from metadata, e.g. reasoning_content. */
  interleavedReasoningField?: string;
  /** Backend capability: model requires the Responses-Lite request shape (x-openai-internal-codex-responses-lite). */
  useResponsesLite?: boolean;
  /** OpenAI OAuth metadata hash for native-compaction compatibility. */
  compHash?: string;
  /** OpenCode Zen free-tier models only. */
  isFree?: boolean;
  freeStatus?: FreeStatus;
  modalities?: ('text' | 'image')[];
  compatibility?: ModelRuntimeCompatibility;
  /** Proven template authority for a non-default Anthropic auth envelope. */
  anthropicAuthMode?: AnthropicAuthMode;
}

export interface LocalProvider {
  id: string;
  name: string;
  apiKey: string;
  authRef?: string;
  authType?: 'api' | 'oauth' | 'none';
  oauthAccountId?: string;
  providerData?: Record<string, ProviderDataValue>;
  /** Static headers sent on every upstream request (e.g. a plan/auth-tracking header a custom endpoint requires). */
  headers?: Record<string, string>;
  models: LocalProviderModel[];
}

export interface FavoriteModel {
  providerId: string;
  modelId: string;
}

/** Short model name accepted by Claude HTTP-proxy mode for a saved favorite. */
export interface ModelAlias extends FavoriteModel {
  name: string;
}

export type BridgeMode = 'endpoint' | 'proxy';
export type BuiltinAliasName = 'sonnet' | 'opus' | 'haiku' | 'fable';
export interface BuiltinModelOverrides {
  sonnet?: string;
  opus?: string;
  haiku?: string;
  fable?: string;
}
export type SecondwindMode = 'off' | 'shadow' | 'on';
export type DiagnosticLogMode = 'all' | 'error';

export interface ModelProfile {
  savedAt: string;
  favoriteModels: FavoriteModel[];
  modelAliases: ModelAlias[];
  /** Explicit remaps from Claude's built-in selectors to configured Clodex routes. */
  builtinModelOverrides?: BuiltinModelOverrides;
}

export interface UserPreferences {
  lastModel?: string;
  lastProvider?: string;
  recentModelsByProvider?: Record<string, string[]>;
  favoriteModels?: FavoriteModel[];
  modelAliases?: ModelAlias[];
  modelProfiles?: Record<string, ModelProfile>;
  activeModelProfile?: string;
  /** Explicit remaps from Claude's built-in selectors to configured Clodex routes. */
  builtinModelOverrides?: BuiltinModelOverrides;
  /** Saved context stop per `<provider-id>:<model-id>`. */
  modelContextModes?: Record<string, 'standard' | 'max' | number>;
  /** Remembered `clodex claude` endpoint selection from older configurations. */
  claudeBridgeMode?: BridgeMode;
  /** Remembered bridge mode for `clodex server` (set by --endpoint / --proxy). */
  serverBridgeMode?: BridgeMode;
  /** Manual binary path overrides (e.g. the claude binary). */
  appPathOverrides?: Record<string, string>;
  recentLaunchFolders?: string[];
  /** Daemon-wide Secondwind tool-output optimization mode. */
  secondwindMode?: SecondwindMode;
  /** Structured WebSocket diagnostics retained by the daemon. */
  diagnosticLogMode?: DiagnosticLogMode;
  /** Behavior when a target cannot run the requested reasoning effort. */
  effortPolicy?: UnsupportedEffortPolicy;
  /** Context policy used by new Claude launches. */
  compactionMode?: CompactionMode;
  server?: {
    savedPassword?: string;
    /** Provider ids exposed by `clodex server`. */
    exposedProviders?: string[];
    /** Reverse gateway ids for model discovery. */
    maskGatewayIds?: boolean;
    /** Expose only models saved via `clodex models`. */
    favoritesOnly?: boolean;
    /** Saved listen mode for one-step `clodex server --quick` launches. */
    listenMode?: 'local' | 'network';
  };
}

export interface ParsedArgs {
  command: StarterCommand;
  showHelp: boolean;
  showVersion: boolean;
  dryRun: boolean;
  trace: boolean;
  claudeArgs: string[];
  /** clodex boot provider (claude); not passed to child CLI */
  launchProvider?: string;
  /** clodex boot model (claude); not passed to child CLI */
  launchModel?: string;
  /** Request Fast processing for OpenAI OAuth routes in this Claude launch. */
  fast?: boolean;
  /** Context policy for this Claude launch. */
  compactionMode?: CompactionMode;
  /** Explicit bridge mode from --endpoint / --proxy — applies to this run only. */
  bridgeMode?: BridgeMode;
  /** --save-mode: persist the explicit bridge mode as this command's default. */
  saveBridgeMode?: boolean;
  /** Start `clodex server` from saved/default settings without prompts. */
  serverQuick?: boolean;
  /** One-run listen override for `clodex server`. */
  serverListenMode?: 'local' | 'network';
  /** One-run provider exposure mode for `clodex server`. */
  serverProvidersMode?: 'all' | 'favorites' | 'specific';
  /** One-run provider ids when serverProvidersMode is `specific`. */
  serverProviderIds?: string[];
  /** One-run discovery id masking override. */
  serverMaskGatewayIds?: boolean;
  /** One-run network password for `clodex server`. */
  serverPassword?: string;
  /** One-run TCP port override for `clodex server` (endpoint and proxy modes). */
  serverPort?: number;
  /** Opt-in server request-envelope and WebSocket head diagnostics. */
  serverWsDiagnostics?: boolean;
  /** Skip registering this `clodex server` in ~/.clodex/server-runtime.json discovery. */
  serverNoDiscovery?: boolean;
  /** Print saved proxy-mode model names without opening the favorites manager. */
  favoritesList?: boolean;
  /** Save a short proxy-mode model alias (`name=clodex:provider:model`). */
  favoritesAlias?: string;
  /** Remove a saved short proxy-mode model alias. */
  favoritesUnalias?: string;
  /** Save the global unsupported-effort fallback policy. */
  effortPolicy?: UnsupportedEffortPolicy;
  /** Save a model context stop (`<model-ref>=standard|max|default|<tokens>`). */
  contextStop?: string;
  contextSave?: boolean;
  /** Legacy clodex patch compatibility flag; current releases never mutate binaries. */
  patchRestore?: boolean;
  error?: string;
}

export interface ConflictInfo {
  name: string;
  value: string;
}
