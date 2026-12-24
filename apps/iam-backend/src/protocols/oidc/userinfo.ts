import { OrganizationReferenceSchema } from "@iam/contracts-core";
import type { EmploymentProfileBase } from "@iam/contracts-core/subject-projection";
import type { OidcTokens } from "./tokens";

function employmentBase(employment: EmploymentProfileBase) {
  return {
    isPrimary: employment.isPrimary,
    organization: OrganizationReferenceSchema.parse(employment.organization),
    position: { code: employment.position.code, name: employment.position.name },
  };
}

export function createOidcUserInfo(tokens: OidcTokens) {
  return {
    forIssuer(issuer: string) {
      return {
        async read(bearer: string, origin?: string, allowOrigin?: () => void) {
          const subject = await tokens.forIssuer(issuer).resolveUserInfo(bearer, origin, allowOrigin);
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
