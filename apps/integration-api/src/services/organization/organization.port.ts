export interface ApiOrganizationProfileChange {
  readonly kind: "organization";
  readonly organizationId: number;
}

export type ApiOrganizationDocumentChangedField = "code" | "name" | "type" | "status";
export type ApiOrganizationDocumentChange =
  | { kind: "created"; organizationId: number }
  | { kind: "updated"; organizationId: number; changedFields: readonly ApiOrganizationDocumentChangedField[] };

export interface OrganizationChangePorts {
  responsibilityParentLifecycle: {
    assertNoOpenAssignmentsTargetingOrganizationSubtree: (input: { organizationId: number }) => Promise<void>;
  };
  organizationDocumentInvalidation: {
    recordChanges: (changes: readonly ApiOrganizationDocumentChange[]) => Promise<void>;
  };
  userDocumentInvalidation: {
    recordChanges: (changes: readonly ApiOrganizationProfileChange[]) => Promise<void>;
  };
}
