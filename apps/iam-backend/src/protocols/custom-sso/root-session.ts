import { type ClientSnapshotReader, ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import {
  createIamRootSessionService,
  IamRootClientUnauthorizedError,
  resolvePermittedRootSession,
} from "@backend/identity/subject-access/core";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { CustomSsoClientDeliveryUnauthorizedError } from "./client-delivery.error";
import { CustomSsoTrafficGateUnavailableError } from "./internal/traffic-gate";
import { projectCustomSsoSubject, type SubjectFactsReader } from "./protocol/subject-projection";
import { CustomSsoRequestMismatchError } from "./protocol-validation.error";

interface RootSessionServiceDeps {
  kernel: SessionKernel;
  logoutApplicationToken?: (token: string) => Promise<boolean>;
  clients: ClientSnapshotReader;
  subjectFacts: SubjectFactsReader;
}

export function createRootSessionService(deps: RootSessionServiceDeps) {
  const roots = createIamRootSessionService(deps);
  return {
    async resolveUserInfo(token: string, clientCode: string) {
      if (clientCode !== "iam") throw new CustomSsoRequestMismatchError();
      return deps.kernel.run(async (sessions) => {
        const observation = await resolvePermittedRootSession(sessions, token);
        if (!observation) throw new AuthzUnauthorizedError("未登录");
        const config = await roots.acceptClient().catch((error: unknown) => {
          if (error instanceof ClientSnapshotUnavailableError) throw new CustomSsoTrafficGateUnavailableError();
          if (error instanceof IamRootClientUnauthorizedError) throw new CustomSsoClientDeliveryUnauthorizedError();
          throw error;
        });
        return projectCustomSsoSubject(
          sessions,
          deps.subjectFacts,
          observation.subject,
          clientCode,
          config.subjectClaims,
        );
      });
    },
    logout(token?: string, allowApplicationToken = false) {
      return roots.logout(token, allowApplicationToken ? deps.logoutApplicationToken : undefined);
    },
  };
}
