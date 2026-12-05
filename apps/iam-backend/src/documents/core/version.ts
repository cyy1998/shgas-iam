import { z } from "zod";

export const DOCUMENT_VERSION_PATTERN = /^[1-9]\d*$/u;
export const DocumentVersionSchema = z.string().regex(DOCUMENT_VERSION_PATTERN);

export function isDocumentVersion(value: unknown): value is string {
  return typeof value === "string" && DOCUMENT_VERSION_PATTERN.test(value);
}
