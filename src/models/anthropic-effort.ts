import {
  effortProviderOptions,
  type ReasoningMetadata,
} from '../provider-factory.js';
import { isObject, isString } from '../runtime/type-guards.js';
import type { EffortResolution } from './effort-policy.js';

interface AnthropicThinking {
  type: 'adaptive';
  effort: string;
}

function nativeThinking(
  npm: string,
  modelId: string,
  metadata: ReasoningMetadata | undefined,
  effort: string | undefined,
): AnthropicThinking | undefined {
  if (!effort) return undefined;
  const options = effortProviderOptions(npm, effort, modelId, metadata);
  const anthropic = options?.anthropic;
  if (!isObject(anthropic)) return undefined;
  if (!('thinking' in anthropic)) return undefined;
  const thinking = anthropic.thinking;
  if (!isObject(thinking) || Array.isArray(thinking)) return undefined;
  if (!('type' in thinking) || thinking.type !== 'adaptive') return undefined;
  if (!('effort' in thinking) || !isString(thinking.effort)) return undefined;
  return { type: 'adaptive', effort: thinking.effort };
}

/** Translate one resolved global effort into an Anthropic Messages request. */
export function applyAnthropicRequestEffort<
  OutputConfig extends { effort?: string },
  Body extends { output_config?: OutputConfig; thinking?: unknown },
>(
  body: Body,
  resolution: EffortResolution | undefined,
  npm: string,
  modelId: string,
  metadata?: ReasoningMetadata,
): Body {
  if (!resolution) return body;
  const controlsThinking = resolution.outcome !== 'no-effort-control';
  const outputConfig = body.output_config;
  if (!controlsThinking && outputConfig?.effort === undefined) return body;

  const transformed: Body & { thinking?: unknown } = { ...body };
  if (outputConfig?.effort !== undefined) {
    const rest = { ...outputConfig };
    delete rest.effort;
    if (Object.keys(rest).length > 0) transformed.output_config = rest;
    else delete transformed.output_config;
  }
  if (controlsThinking) {
    delete transformed.thinking;
    const thinking = nativeThinking(npm, modelId, metadata, resolution.resolved);
    if (thinking) transformed.thinking = thinking;
  }
  return transformed;
}
