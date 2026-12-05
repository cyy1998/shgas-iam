import { type ClientSnapshotReader, ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel";
import { IamRootClientUnauthorizedError, type SubjectAccessOperation } from "@backend/identity/subject-access";
import { createIamRootSessionService } from "@backend/identity/subject-access/session-kernel";
import { resolveCustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import { parseSubjectClaimSelection, SUBJECT_CLAIM_CATALOG } from "@iam/contracts-core/subject-projection";
import { CustomSsoClientDeliveryUnauthorizedError } from "./client-delivery.error";
import { CustomSsoTrafficGateUnavailableError } from "./internal/traffic-gate";
import { CustomSsoRequestMismatchError } from "./protocol-validation.error";

interface RootSessionServiceDeps {
  kernel: SessionKernel<SubjectAccessOperation>;
  logoutApplicationToken?: (token: string, operation: SubjectAccessOperation) => Promise<boolean>;
  clients: ClientSnapshotReader;
  projection: import("@iam/contracts-core/subject-projection").PermittedClientSubjectProjectionService<SubjectAccessOperation>;
}

/** IAM root consumption. Protocol tokens remain with their respective owners. */
export function createRootSessionService(deps: RootSessionServiceDeps) {
  const roots = createIamRootSessionService(deps);
  return {
    forOperation(operation: SubjectAccessOperation) {
      const { resolvePermittedRoot, acceptClient, logout } = roots.forOperation(operation);
      return {
        resolvePermittedRoot,
        async resolvePublicAuthentication(token: string, clientCode: string) {
          if (clientCode !== "iam") throw new CustomSsoRequestMismatchError();
          const root = await resolvePermittedRoot(token);
          const config = await acceptClient().catch((error: unknown) => {
            if (error instanceof ClientSnapshotUnavailableError) throw new CustomSsoTrafficGateUnavailableError();
            if (error instanceof IamRootClientUnauthorizedError) throw new CustomSsoClientDeliveryUnauthorizedError();
            throw error;
          });
          const subjectIdentifier = root.observation.userSession.subjectIdentifier;
          const selection = parseSubjectClaimSelection({
            catalogVersion: SUBJECT_CLAIM_CATALOG.version,
            claims: [...config.subjectClaims],
          });
          return {
            authenticationContext: { subjectIdentifier, authenticatedClientCode: clientCode },
            subjectDeliveryCapability: Object.freeze({
              resolveUserInfo: async () =>
                await resolveCustomSsoSubjectProjection(
                  {
                    resolve: async (input) => await deps.projection.resolve(input, operation),
                  },
                  { subjectIdentifier, clientCode, selection },
                ),
            }),
          };
        },
        logout(token?: string, allowApplicationToken = false) {
          const logoutApplicationToken = deps.logoutApplicationToken;
          return logout(
            token,
            allowApplicationToken && logoutApplicationToken
              ? (missing) => logoutApplicationToken(missing, operation)
              : undefined,
          );
        },
      };
    },
  };
}
