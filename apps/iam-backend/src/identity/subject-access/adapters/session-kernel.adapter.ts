import type { CapturedSession, SessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "../operation";
import type { SubjectAccessRevocationSummary } from "../operation.port";

interface OperationScope {
  run: <T>(callback: (operation: SubjectAccessOperation) => Promise<T>) => Promise<T>;
}

/** Captures every page before executing; a retry never expands an existing batch. */
export function createSubjectAccessSessionRevocation(
  kernel: SessionKernel<SubjectAccessOperation>,
  operations: OperationScope,
) {
  async function capture(
    operation: SubjectAccessOperation,
    scope: { subjectIdentifier: string } | { userSessionId: string } | { clientId: string },
  ) {
    const targets: CapturedSession[] = [];
    let offset: number | null = 0;
    do {
      if (offset >= 10000) throw new Error("Session capture exceeds the request budget");
      const page = await kernel.forOperation(operation).captureSessions({ scope, offset, limit: 1000 });
      targets.push(...page.targets);
      offset = page.nextOffset;
    } while (offset !== null);
    return targets;
  }

  async function execute(
    operation: SubjectAccessOperation,
    targets: readonly CapturedSession[],
    excludeUserSessionId?: string,
    onExecutionStart?: () => void,
  ) {
    const uniqueTargets = [
      ...new Map(targets.map((target) => [`${target.kind}:${target.id}:${target.instance}`, target])).values(),
    ];
    if (uniqueTargets.length > 10000) throw new Error("Session capture exceeds the request budget");
    const summary: SubjectAccessRevocationSummary = {
      userSessionsTerminated: 0,
      clientSessionsTerminated: 0,
      results: [],
      unfinished: [],
    };
    for (let offset = 0; offset < uniqueTargets.length; offset += 1000) {
      const sessions = kernel.forOperation(operation);
      onExecutionStart?.();
      const result = await sessions.executeCapturedSessions({
        targets: uniqueTargets.slice(offset, offset + 1000),
        excludeUserSessionId,
      });
      summary.userSessionsTerminated += result.userSessionsTerminated;
      summary.clientSessionsTerminated += result.clientSessionsTerminated;
      summary.results.push(...result.results);
      summary.unfinished.push(...result.unfinished);
    }
    return summary;
  }

  async function captureRootTargets(operation: SubjectAccessOperation, subjectIdentifier: string) {
    const targets = await capture(operation, { subjectIdentifier });
    for (const root of [...targets]) {
      targets.push(...(await capture(operation, { userSessionId: root.userSessionId })));
      if (targets.length > 10000) throw new Error("Session capture exceeds the request budget");
    }
    return targets;
  }

  async function revokeRoots(subjectIdentifier: string, excludeUserSessionId?: string) {
    return await operations.run(async (operation) => {
      const targets = await captureRootTargets(operation, subjectIdentifier);
      return await execute(operation, targets, excludeUserSessionId);
    });
  }

  return {
    async revokeForPasswordReset(subjectIdentifier: string) {
      let executionStarted = false;
      try {
        const batch = await operations.run(async (operation) => {
          const targets = await captureRootTargets(operation, subjectIdentifier);
          return await execute(operation, targets, undefined, () => {
            executionStarted = true;
          });
        });
        return { status: "completed", batch } as const;
      } catch {
        return { status: executionStarted ? ("execution_unconfirmed" as const) : ("capture_failed" as const) };
      }
    },
    async executeCapturedSessions(targets: readonly CapturedSession[], excludeUserSessionId?: string) {
      return await operations.run(async (operation) => await execute(operation, targets, excludeUserSessionId));
    },
    async revokeClientSessions(clientId: string) {
      return await operations.run(async (operation) => {
        const captured = await capture(operation, { clientId });
        return await execute(operation, captured);
      });
    },
    async revokePrincipalSession(userSessionId: string, _reason: string) {
      return await operations.run(async (operation) => {
        const sessions = kernel.forOperation(operation);
        const observed = await sessions.observeUserSessionForRevocation(userSessionId);
        if (observed.status === "corrupt") throw new Error("Session state could not be confirmed");
        const children = await capture(operation, { userSessionId });
        return await execute(operation, [
          ...(observed.status === "resolved" ? [observed.value.target] : []),
          ...children,
        ]);
      });
    },
    async revokeUserSessions(
      principal: { readonly subjectId: string },
      _reason: string,
      options: { exceptPrincipalSessionId?: string } = {},
    ) {
      return await revokeRoots(principal.subjectId, options.exceptPrincipalSessionId);
    },
  };
}
