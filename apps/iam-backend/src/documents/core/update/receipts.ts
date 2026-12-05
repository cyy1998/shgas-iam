export function hasCompletedReceipt(row: {
  processedAt: Date | null;
  processingToken: string | null;
  processingStartedAt: Date | null;
  lastError: string | null;
}) {
  return (
    row.processedAt !== null &&
    row.processingToken === null &&
    row.processingStartedAt === null &&
    row.lastError === null
  );
}

export function hasDuplicateReceiptTargets(requests: readonly { targetId: number }[]) {
  return new Set(requests.map(({ targetId }) => targetId)).size !== requests.length;
}

export function isRebuildReceiptSatisfied(
  version: string,
  state: { version: string } | undefined,
  publication: { sourceVersion: string } | undefined,
) {
  return (
    state !== undefined &&
    publication !== undefined &&
    BigInt(state.version) >= BigInt(version) &&
    BigInt(publication.sourceVersion) >= BigInt(version)
  );
}
