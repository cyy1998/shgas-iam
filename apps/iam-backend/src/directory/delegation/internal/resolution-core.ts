import { CustomError } from "@backend/platform/runtime/errors";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";

export interface ClientDelegationResolutionQuery {
  usernames: readonly string[];
  orgCode: string;
  clientId: number;
  observedAt: Date;
}

type ClientDelegationResolutionResult = {
  username: string;
  delegateeUsername: string | null;
};

interface ClientDelegationResolutionMissingInputs {
  usernames: string[];
  orgCodes: string[];
}

type ClientDelegationResolutionIntegrityViolation =
  | {
      category: "ambiguous-delegation";
      username: string;
      delegationIds: number[];
    }
  | {
      category: "self-delegation";
      username: string;
      delegationId: number;
    }
  | {
      category: "invalid-reference";
      username: string;
      delegationId: number;
      relation: "delegatee-user" | "scope-organization";
      referencedIds: number[];
    };

interface ClientDelegationResolutionObservation {
  results: readonly ClientDelegationResolutionResult[];
  missingInputs: ClientDelegationResolutionMissingInputs;
  integrityViolations: ClientDelegationResolutionIntegrityViolation[];
}

export const CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE = "委托解析输入无法识别";
export const CLIENT_DELEGATION_RESOLUTION_UNAVAILABLE_MESSAGE = "委托解析暂时不可用";

type ClientDelegationResolutionFailureDiagnostic =
  | {
      failureCategory: "integrity-violation";
      violations: ClientDelegationResolutionIntegrityViolation[];
    }
  | {
      failureCategory: "persistence-failure" | "statement-timeout" | "handler-timeout";
      context: {
        orgCode: string;
        clientId: number;
        usernameCount: number;
      };
    };

export class ClientDelegationResolutionUnavailableError extends CustomError {
  constructor(
    diagnostic: ClientDelegationResolutionFailureDiagnostic & {
      failureCategory: "integrity-violation" | "handler-timeout";
    },
  );
  constructor(
    diagnostic: ClientDelegationResolutionFailureDiagnostic & {
      failureCategory: "persistence-failure" | "statement-timeout";
    },
    cause: unknown,
  );
  constructor(
    readonly diagnostic: ClientDelegationResolutionFailureDiagnostic,
    cause?: unknown,
  ) {
    super(CLIENT_DELEGATION_RESOLUTION_UNAVAILABLE_MESSAGE, {
      code: DirectoryErrorCode.ClientDelegationResolutionUnavailable,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = new.target.name;
    if (cause !== undefined) this.cause = cause;
  }
}

export class ClientDelegationResolutionInputNotFoundError extends Error {
  readonly code = DirectoryErrorCode.ClientDelegationResolutionInputNotFound;

  constructor(readonly missingInputs: ClientDelegationResolutionMissingInputs) {
    super(CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE);
    this.name = new.target.name;
  }
}

export type ClientDelegationResolutionRow = ClientDelegationResolutionResult & {
  delegateeRecognized: boolean;
  scopeOrganizationRecognized: boolean;
  userRecognized: boolean;
  organizationRecognized: boolean;
} & (
    | { delegationId: null; delegatorUserId: null; delegateeUserId: null; organizationScopeId: null }
    | { delegationId: number; delegatorUserId: number; delegateeUserId: number; organizationScopeId: number }
  );

export function observeClientDelegations(
  orgCode: string,
  rows: readonly ClientDelegationResolutionRow[],
): ClientDelegationResolutionObservation {
  const context = rows[0];
  const delegationIdsByUsername = new Map<string, number[]>();
  for (const row of rows) {
    if (row.delegationId === null) continue;
    const delegationIds = delegationIdsByUsername.get(row.username) ?? [];
    delegationIds.push(row.delegationId);
    delegationIdsByUsername.set(row.username, delegationIds);
  }
  const integrityViolations: ClientDelegationResolutionIntegrityViolation[] = [...delegationIdsByUsername]
    .filter(([, delegationIds]) => delegationIds.length > 1)
    .map(([username, delegationIds]) => ({
      category: "ambiguous-delegation",
      username,
      delegationIds,
    }));
  for (const row of rows) {
    if (row.delegationId === null) continue;
    if (row.delegatorUserId === row.delegateeUserId) {
      integrityViolations.push({
        category: "self-delegation",
        username: row.username,
        delegationId: row.delegationId,
      });
    }
    if (!row.delegateeRecognized) {
      integrityViolations.push({
        category: "invalid-reference",
        username: row.username,
        delegationId: row.delegationId,
        relation: "delegatee-user",
        referencedIds: [row.delegateeUserId],
      });
    }
    if (!row.scopeOrganizationRecognized) {
      integrityViolations.push({
        category: "invalid-reference",
        username: row.username,
        delegationId: row.delegationId,
        relation: "scope-organization",
        referencedIds: [row.organizationScopeId],
      });
    }
  }
  return {
    results: rows
      .filter((row) => row.userRecognized)
      .map((row) => ({
        username: row.username,
        delegateeUsername: row.delegateeUsername,
      })),
    missingInputs: {
      usernames: rows.filter((row) => !row.userRecognized).map((row) => row.username),
      orgCodes: context?.organizationRecognized ? [] : [orgCode],
    },
    integrityViolations,
  };
}

type ResolveClientDelegationsInput = Omit<ClientDelegationResolutionQuery, "observedAt">;

export interface ResolveClientDelegationsUseCaseDeps {
  clock: { nowDate: () => Date };
  resolveCurrent: (query: ClientDelegationResolutionQuery) => Promise<ClientDelegationResolutionObservation>;
}

function hasMissingInputs(input: ClientDelegationResolutionMissingInputs) {
  return input.usernames.length > 0 || input.orgCodes.length > 0;
}

export function createResolutionCore(
  deps: ResolveClientDelegationsUseCaseDeps,
  isStatementTimeout: (error: unknown) => boolean,
) {
  async function execute(input: ResolveClientDelegationsInput): Promise<ClientDelegationResolutionResult[]> {
    const observedAt = deps.clock.nowDate();
    let observation: Awaited<ReturnType<typeof deps.resolveCurrent>>;
    try {
      observation = await deps.resolveCurrent({
        ...input,
        observedAt,
      });
    } catch (error) {
      throw new ClientDelegationResolutionUnavailableError(
        {
          failureCategory: isStatementTimeout(error) ? "statement-timeout" : "persistence-failure",
          context: {
            orgCode: input.orgCode,
            clientId: input.clientId,
            usernameCount: input.usernames.length,
          },
        },
        error,
      );
    }
    if (hasMissingInputs(observation.missingInputs)) {
      throw new ClientDelegationResolutionInputNotFoundError(observation.missingInputs);
    }
    if (observation.integrityViolations.length > 0) {
      throw new ClientDelegationResolutionUnavailableError({
        failureCategory: "integrity-violation",
        violations: observation.integrityViolations,
      });
    }
    return [...observation.results];
  }

  return { execute };
}
