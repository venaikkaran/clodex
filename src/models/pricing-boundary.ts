const warnedModels = new Set<string>();

export function reportPricingBoundaryCrossing(
  observation: {
    modelKey: string;
    modelLabel: string;
    pricingBoundary?: number;
    inputTokens?: number;
  },
  emit: (message: string) => void = message => console.error(message),
): boolean {
  const { modelKey, modelLabel, pricingBoundary, inputTokens } = observation;
  if (
    pricingBoundary === undefined
    || !Number.isFinite(pricingBoundary)
    || pricingBoundary <= 0
    || inputTokens === undefined
    || !Number.isFinite(inputTokens)
    || inputTokens <= pricingBoundary
    || warnedModels.has(modelKey)
  ) return false;
  emit(
    `clodex: ${modelLabel} request counted ${inputTokens.toLocaleString('en-US')} input tokens, `
    + `above the ${pricingBoundary.toLocaleString('en-US')}-token pricing boundary. `
    + 'The provider prices the full request at a higher rate above this point. '
    + 'Set this model to the standard context stop to stay under it.',
  );
  warnedModels.add(modelKey);
  return true;
}

export function resetPricingBoundaryWarnings(): void {
  warnedModels.clear();
}
