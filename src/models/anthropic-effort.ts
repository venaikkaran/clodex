import {
  effortProviderOptions,
  type ReasoningMetadata,
} from '../provider-factory.js';
import { isObject, isString } from '../runtime/type-guards.js';
import type { EffortResolution } from './effort-policy.js';

interface AnthropicWireEffort {
  thinking?: { type: 'adaptive' };
  effort: string;
}

function nativeEffort(
  npm: string,
  modelId: string,
  metadata: ReasoningMetadata | undefined,
  effort: string | undefined,
): AnthropicWireEffort | undefined {
  if (!effort) return undefined;
  const options = effortProviderOptions(npm, effort, modelId, metadata);
  const anthropic = options?.anthropic;
  if (!isObject(anthropic)) return undefined;
  if (!('effort' in anthropic) || !isString(anthropic.effort)) return undefined;
  if (!('thinking' in anthropic)) return { effort: anthropic.effort };
  const thinking = anthropic.thinking;
  if (!isObject(thinking) || Array.isArray(thinking)) return undefined;
  if (!('type' in thinking) || thinking.type !== 'adaptive') return undefined;
  return { thinking: { type: 'adaptive' }, effort: anthropic.effort };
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
  if (
    resolution.outcome === 'exact'
    && body.output_config?.effort === resolution.resolved
  ) return body;
  const controlsThinking = resolution.outcome !== 'no-effort-control';
  const outputConfig = body.output_config;
  const wire = controlsThinking
    ? nativeEffort(npm, modelId, metadata, resolution.resolved)
    : undefined;
  if (!wire && outputConfig?.effort === undefined) return body;

  const transformed: Body & { thinking?: unknown } = { ...body };
  // SAFETY: The rewrite preserves every caller-owned output_config field and only
  // replaces the optional effort field declared by the generic constraint.
  const rewrittenOutputConfig = { ...outputConfig } as OutputConfig;
  delete rewrittenOutputConfig.effort;
  if (wire) rewrittenOutputConfig.effort = wire.effort;
  if (Object.keys(rewrittenOutputConfig).length > 0) {
    transformed.output_config = rewrittenOutputConfig;
  } else {
    delete transformed.output_config;
  }
  if (wire?.thinking) {
    if (isObject(body.thinking) && !Array.isArray(body.thinking)) {
      if ('type' in body.thinking && body.thinking.type === 'adaptive') {
        transformed.thinking = body.thinking;
      } else {
        const thinking = { ...body.thinking };
        if ('budget_tokens' in thinking) delete thinking.budget_tokens;
        transformed.thinking = { ...thinking, type: 'adaptive' };
      }
    } else {
      transformed.thinking = wire.thinking;
    }
  }
  return transformed;
}
