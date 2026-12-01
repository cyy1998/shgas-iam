import type { PublishedUserDocumentRow } from "../publication/user-document-columns";
export interface InternalUserDocumentQueryRepositoryPort {
  readonly getCurrentByUsername: (username: string) => Promise<PublishedUserDocumentRow | null>;
}
