import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";

export interface UserDocumentQueryRepositoryPort {
  readonly getCurrentLoginProfileByUserId: (userId: number) => Promise<PublishedUserLoginProfile | null>;
  readonly getCurrentMobileByUsername: (username: string) => Promise<{ mobile: string | null } | null>;
}
