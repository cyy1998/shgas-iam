import type { DbClient } from "@backend/platform/db";
import { clientDelegations, organizationClosures, organizations, users } from "@backend/platform/db/schema/public";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { sql } from "drizzle-orm";
import {
  type ClientDelegationResolutionQuery,
  type ClientDelegationResolutionRow,
  createResolutionCore,
  observeClientDelegations,
  type ResolveClientDelegationsUseCaseDeps,
} from "./internal/resolution-core";

export {
  CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE,
  CLIENT_DELEGATION_RESOLUTION_UNAVAILABLE_MESSAGE,
  ClientDelegationResolutionInputNotFoundError,
  ClientDelegationResolutionUnavailableError,
} from "./internal/resolution-core";

export function createClientDelegationResolutionReader(db: DbClient) {
  return async function resolveCurrent(query: ClientDelegationResolutionQuery) {
    const requestedUsernames = sql.join(
      query.usernames.map((username) => sql`${username}`),
      sql`, `,
    );
    const observedAt = query.observedAt.toISOString();
    const rows = await db.execute<ClientDelegationResolutionRow & Record<string, unknown>>(sql`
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

    return observeClientDelegations(query.orgCode, rows);
  };
}

export function createResolveClientDelegationsUseCase(deps: ResolveClientDelegationsUseCaseDeps) {
  return createResolutionCore(deps, isStatementTimeout);
}

function isStatementTimeout(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "57014";
}

export type ResolveClientDelegationsUseCase = ReturnType<typeof createResolveClientDelegationsUseCase>;
