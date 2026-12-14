import type { SubjectAccessOperation } from "@backend/identity/subject-access/core";
import { requireSubjectAccessOperation } from "@backend/identity/subject-access/core";
import {
  matchesRegisteredOidcOrigin,
  OIDC_SUPPORTED_SCOPES,
  OidcScope,
  OrganizationReferenceSchema,
  SubjectClaim,
} from "@iam/contracts-core";
import type {
  EmploymentProfileBase,
  OptionalSubjectClaim,
  SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";
import {
  createPermittedClientSubjectProjectionService,
  SUBJECT_CLAIM_CATALOG,
} from "@iam/contracts-core/subject-projection";
import { OidcProtocolError } from "./errors";
import type { OidcTokens } from "./tokens";

const userInfoClaimsByScope: Record<OidcScope, readonly OptionalSubjectClaim[]> = {
  [OidcScope.OpenId]: [],
  [OidcScope.Profile]: [SubjectClaim.ProfileUsername, SubjectClaim.ProfileName],
  [OidcScope.Phone]: [SubjectClaim.ProfilePhone],
  [OidcScope.IamCustomAttributes]: [SubjectClaim.ProfileCustomAttributes],
  [OidcScope.IamEmployments]: [SubjectClaim.ProfileEmployments],
  [OidcScope.IamAuthorization]: [SubjectClaim.IamAuthorization],
};

function employmentBase(employment: EmploymentProfileBase) {
  return {
    isPrimary: employment.isPrimary,
    organization: OrganizationReferenceSchema.parse(employment.organization),
    position: { code: employment.position.code, name: employment.position.name },
  };
}

/** Current disclosure consumes the Token owner's single online observation. */
export function createOidcUserInfo(options: {
  tokens: OidcTokens;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
}) {
  const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
    subjectFacts: options.subjectFacts,
    assertPermission: (operation, subject) => requireSubjectAccessOperation(operation).requirePermission(subject),
  });
  return {
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      requireSubjectAccessOperation(operation);
      return {
        async read(bearer: string, origin?: string, allowOrigin?: () => void) {
          let resolved: Awaited<ReturnType<ReturnType<typeof options.tokens.forOperation>["resolveAccessToken"]>>;
          try {
            resolved = await options.tokens.forOperation(operation, issuer).resolveAccessToken(bearer);
          } catch (error) {
            if (error instanceof OidcProtocolError && error.status !== 503)
              throw new OidcProtocolError("invalid_token", "Access Token is invalid", 401);
            throw error;
          }
          const { config, token, observation } = resolved;
          if (matchesRegisteredOidcOrigin(config.redirectUris, origin)) {
            allowOrigin?.();
          }
          const scopes = new Set(token.scope.split(" "));
          const claims = OIDC_SUPPORTED_SCOPES.flatMap((scope) =>
            scopes.has(scope) ? userInfoClaimsByScope[scope] : [],
          );
          const subject = await projection.resolve(
            {
              subjectIdentifier: observation.userSession.subjectIdentifier,
              clientCode: token.clientId,
              selection: { catalogVersion: SUBJECT_CLAIM_CATALOG.version, optionalClaims: claims },
            },
            operation,
          );
          return {
            sub: subject.subjectIdentifier,
            ...(subject.username === undefined ? {} : { preferred_username: subject.username }),
            ...(subject.name === undefined ? {} : { name: subject.name }),
            ...(subject.phone ? { phone_number: subject.phone } : {}),
            ...(subject.customAttributes === undefined ? {} : { "iam:custom_attributes": subject.customAttributes }),
            ...(subject.employments === undefined ? {} : { "iam:employments": subject.employments }),
            ...(subject.authorization === undefined
              ? {}
              : {
                  "iam:authorization": {
                    employments: subject.authorization.employments.map((employment) => ({
                      ...employmentBase(employment),
                      roles: employment.roles,
                    })),
                    roles: subject.authorization.roles,
                  },
                }),
          };
        },
      };
    },
  };
}
export type OidcUserInfo = ReturnType<typeof createOidcUserInfo>;
