export interface DocumentRebuildRequest {
  readonly targetId: number;
  readonly version: string;
}

export interface DocumentRebuildClaim extends DocumentRebuildRequest {
  readonly processingToken: string;
}

export interface DocumentOutboxJob {
  readonly outboxId: string;
}

export interface DocumentUpdateClock {
  nowDate(): Date;
}

export interface DocumentRebuildEnqueueContext<Source> {
  readonly source: Source;
  readonly observedAt: Date;
}

export interface DocumentUpdateJobs<Source = unknown> {
  enqueueOutboxEntries(entries: DocumentOutboxJob[]): Promise<{ enqueued: number }>;
  enqueueRebuilds(
    requests: DocumentRebuildRequest[],
    context?: DocumentRebuildEnqueueContext<Source>,
  ): Promise<{ enqueued: number }>;
}

export interface PreparedDocumentPublication<Document> extends DocumentRebuildClaim {
  readonly document: Document;
  readonly rebuiltAt: Date;
}

export interface DocumentBatchPublicationResult<Document> {
  readonly published: PreparedDocumentPublication<Document>[];
  readonly stale: PreparedDocumentPublication<Document>[];
  readonly failed: Array<{ prepared: PreparedDocumentPublication<Document>; error: unknown }>;
  stopped: boolean;
}

export interface DocumentRepairOptions {
  readonly staleBefore: Date;
  readonly limit: number;
  readonly signal?: AbortSignal;
}

export interface DocumentRepairStageReport {
  readonly selected: number;
  readonly enqueued: number;
  readonly failed: number;
}
