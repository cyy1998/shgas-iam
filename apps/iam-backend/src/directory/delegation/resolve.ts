import type { DbClient } from "@backend/platform/db";
import { clientDelegations, organizationClosures, organizations, users } from "@backend/platform/db/schema/public";
import { CustomError } from "@backend/platform/runtime/errors";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { sql } from "drizzle-orm";

interface ClientDelegationResolutionQuery {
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

interface ClientDelegationResolutionRow extends ClientDelegationResolutionResult, Record<string, unknown> {
  delegationId: number | null;
  delegatorUserId: number | null;
  delegateeUserId: number | null;
  organizationScopeId: number | null;
  delegateeRecognized: boolean;
  scopeOrganizationRecognized: boolean;
  userRecognized: boolean;
  organizationRecognized: boolean;
}

export function createClientDelegationResolutionReader(db: DbClient) {
  return async function resolveCurrent(
    query: ClientDelegationResolutionQuery,
  ): Promise<ClientDelegationResolutionObservation> {
    const requestedUsernames = sql.join(
      query.usernames.map((username) => sql`${username}`),
      sql`, `,
    );
    const observedAt = query.observedAt.toISOString();
    const rows = await db.execute<ClientDelegationResolutionRow>(sql`
      WITH requested_users AS (
        SELECT requested.username, requested.ordinality::int AS ordinal
        FROM unnest(ARRAY[${requestedUsernames}]::text[])
          WITH ORDINALITY AS requested(username, ordinality)
      ),
      requested_context AS (
        SELECT
          (
            SELECT requested_organization.id
            FROM ${organizations} AS requested_organization
            WHERE requested_organization.org_code = ${query.orgCode}
              AND requested_organization.is_delete = false
          ) AS organization_id,
          ${observedAt}::timestamp AS observed_at
      )
      SELECT
        requested.username AS "username",
        delegation.id AS "delegationId",
        delegation.delegator_user_id AS "delegatorUserId",
        delegation.delegatee_user_id AS "delegateeUserId",
        delegation.organization_scope_id AS "organizationScopeId",
        delegatee.username AS "delegateeUsername",
        delegatee.id IS NOT NULL AS "delegateeRecognized",
        scope_organization.id IS NOT NULL AS "scopeOrganizationRecognized",
        delegator.id IS NOT NULL AS "userRecognized",
        context.organization_id IS NOT NULL AS "organizationRecognized"
      FROM requested_users AS requested
      LEFT JOIN ${users} AS delegator
        ON delegator.username = requested.username
        AND delegator.is_delete = false
      CROSS JOIN requested_context AS context
      LEFT JOIN ${clientDelegations} AS delegation
        ON delegation.delegator_user_id = delegator.id
        AND delegation.client_id = ${query.clientId}
        AND delegation.status = ${ClientDelegationStatus.Enable}
        AND delegation.start_time <= context.observed_at
        AND delegation.end_time >= context.observed_at
        AND EXISTS (
          SELECT 1
          FROM ${organizationClosures} AS scope_closure
          WHERE scope_closure.ancestor_id = delegation.organization_scope_id
            AND scope_closure.descendant_id = context.organization_id
        )
      LEFT JOIN ${users} AS delegatee
        ON delegatee.id = delegation.delegatee_user_id
        AND delegatee.is_delete = false
      LEFT JOIN ${organizations} AS scope_organization
        ON scope_organization.id = delegation.organization_scope_id
        AND scope_organization.is_delete = false
      ORDER BY requested.ordinal, delegation.id
    `);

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
          referencedIds: [row.delegateeUserId!],
        });
      }
      if (!row.scopeOrganizationRecognized) {
        integrityViolations.push({
          category: "invalid-reference",
          username: row.username,
          delegationId: row.delegationId,
          relation: "scope-organization",
          referencedIds: [row.organizationScopeId!],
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
        orgCodes: context?.organizationRecognized ? [] : [query.orgCode],
      },
      integrityViolations,
    };
  };
}

type ResolveClientDelegationsInput = Omit<ClientDelegationResolutionQuery, "observedAt">;

interface ResolveClientDelegationsUseCaseDeps {
  clock: { nowDate: () => Date };
  resolveCurrent: ReturnType<typeof createClientDelegationResolutionReader>;
}

function hasMissingInputs(input: ClientDelegationResolutionMissingInputs) {
  return input.usernames.length > 0 || input.orgCodes.length > 0;
}

export function createResolveClientDelegationsUseCase(deps: ResolveClientDelegationsUseCaseDeps) {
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

function isStatementTimeout(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "57014";
}

export type ResolveClientDelegationsUseCase = ReturnType<typeof createResolveClientDelegationsUseCase>;
