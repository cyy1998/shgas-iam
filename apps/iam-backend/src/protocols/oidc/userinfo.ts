import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { OidcScope, OrganizationReferenceSchema, SubjectClaim } from "@iam/contracts-core";
import type {
  EmploymentProfileBase,
  OptionalSubjectClaim,
  SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { OidcProtocolError } from "./errors";
import type { OidcTokens } from "./tokens";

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
          if (origin && origin !== "null" && config.redirectUris.some((uri) => new URL(uri).origin === origin)) {
            allowOrigin?.();
          }
          const claims: OptionalSubjectClaim[] = [];
          const granted = new Set(token.scope.split(" ").filter(Boolean));
          const scopes = new Set(config.allowedScopes.filter((scope) => granted.has(scope)));
          const hasProfile = scopes.has(OidcScope.Profile);
          if (hasProfile) claims.push(SubjectClaim.ProfileUsername, SubjectClaim.ProfileName);
          if (scopes.has(OidcScope.Phone)) claims.push(SubjectClaim.ProfilePhone);
          if (scopes.has(OidcScope.IamEmployments)) claims.push(SubjectClaim.ProfileEmployments);
          if (scopes.has(OidcScope.IamAuthorization)) claims.push(SubjectClaim.IamAuthorization);
          const subject = await projection.resolve(
            {
              subjectIdentifier: observation.userSession.subjectIdentifier,
              clientCode: token.clientId,
              selection: { catalogVersion: 3, optionalClaims: claims },
              includeCustomAttributes: hasProfile,
            },
            operation,
          );
          return {
            sub: subject.subjectIdentifier,
            ...(subject.username === undefined ? {} : { preferred_username: subject.username }),
            ...(subject.name === undefined ? {} : { name: subject.name }),
            ...(subject.phone ? { phone_number: subject.phone } : {}),
            ...(subject.customAttributes === undefined ? {} : { "iam:custom_attributes": subject.customAttributes }),
            ...(subject.employments === undefined
              ? {}
              : {
                  "iam:employments": subject.employments.map(
                    ({ isPrimary, organization, position, responsibilities }) => ({
                      isPrimary,
                      organization,
                      position,
                      responsibilities: responsibilities.map(({ type, targetOrganization }) => ({
                        type,
                        targetOrganization: OrganizationReferenceSchema.parse(targetOrganization),
                      })),
                    }),
                  ),
                }),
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
