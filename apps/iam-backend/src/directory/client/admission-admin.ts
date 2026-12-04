import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { ClientNotFoundError } from "@backend/directory/domain/client";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import { type CreateAdminClientMutationOptions, createAdminClientMutation } from "./internal/client-mutation";
import { createClientAdmissionRepository } from "./internal/postgres";

export { createClientAdmissionRepository } from "./internal/postgres";

type ClientAdmissionRepository = ReturnType<typeof createClientAdmissionRepository>;
type AdmissionFilter = Parameters<ClientAdmissionRepository["save"]>[1];

export interface ClientAdmissionServiceDeps<Filter extends AdmissionFilter> extends CreateAdminClientMutationOptions {
  client: ClientAdmissionRepository;
  validateFilter: (input: unknown) => Filter | undefined;
  evaluate: (input: ApplicationAdmissionInput) => Promise<ApplicationAdmissionResult>;
  adminClientCodes: readonly string[];
}

function bindClientAdmissionTransaction(tx: SourceTx) {
  return {
    client: createClientAdmissionRepository(tx.db),
    audit: createAdminAuditWriter(createAuditRepository(tx.db)),
  };
}

export function createClientAdmissionService<Filter extends AdmissionFilter>(
  deps: ClientAdmissionServiceDeps<Filter>,
  bind = bindClientAdmissionTransaction,
) {
  const adminClients = new Set(deps.adminClientCodes);
  const mutation = createAdminClientMutation(deps);

  function parseAdmissionFilter(input: unknown) {
    const filter = deps.validateFilter(input);
    if (filter === undefined) throw new BadRequestError("应用准入条件无效");
    return filter;
  }

  function requireBusinessClient(clientCode: string) {
    if (adminClients.has(clientCode)) throw new ClientNotFoundError();
  }

  async function detail(clientCode: string) {
    requireBusinessClient(clientCode);
    const client = await deps.client.get(clientCode);
    if (!client) throw new ClientNotFoundError();
    const filter = client.filter === null ? null : deps.validateFilter(client.filter);
    if (filter === undefined) throw new Error("Stored client admission policy is invalid");
    return { enabled: client.enabled, filter };
  }

  function save(clientCode: string, input: unknown, auditContext?: AdminAuditContext) {
    requireBusinessClient(clientCode);
    const filter = parseAdmissionFilter(input);
    return mutation.transaction(async (tx, bindTarget) => {
      const { client: repository, audit } = bind(tx);
      const client = await repository.lock(clientCode);
      if (!client) throw new ClientNotFoundError();
      return bindTarget(client.clientCode, async () => {
        const current = deps.validateFilter(client.filter);
        const changed = current === undefined || JSON.stringify(current) !== JSON.stringify(filter);
        if (changed && !(await repository.save(client.clientCode, filter))) {
          throw new Error("Locked Client disappeared during admission policy save");
        }
        await audit.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.admission.save",
            { type: "client", id: client.id, code: client.clientCode, name: client.clientName },
            { changed, enabled: client.enabled },
            auditContext,
          ),
        );
        return { changed, result: { enabled: client.enabled, filter } };
      });
    }, adminAuditTransactionOptions(auditContext));
  }

  function setEnabled(clientCode: string, enabled: boolean, auditContext?: AdminAuditContext) {
    requireBusinessClient(clientCode);
    return mutation.transaction(async (tx, bindTarget) => {
      const { client: repository, audit } = bind(tx);
      const client = await repository.lock(clientCode);
      if (!client) throw new ClientNotFoundError();
      if (enabled && deps.validateFilter(client.filter) === undefined) {
        throw new BadRequestError("开启应用准入前须保存有效条件");
      }
      return bindTarget(client.clientCode, async () => {
        const changed = client.enabled !== enabled;
        if (changed && !(await repository.setEnabled(client.clientCode, enabled))) {
          throw new Error("Locked Client disappeared during admission policy state update");
        }
        await audit.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.admission.enabled",
            { type: "client", id: client.id, code: client.clientCode, name: client.clientName },
            { changed, enabled },
            auditContext,
          ),
        );
        return { changed, result: { enabled } };
      });
    }, adminAuditTransactionOptions(auditContext));
  }

  async function preview(clientCode: string, userId: number, input: unknown) {
    requireBusinessClient(clientCode);
    const filter = parseAdmissionFilter(input);
    const client = await deps.client.get(clientCode);
    if (!client) throw new ClientNotFoundError();
    try {
      const subjectIdentifier = await deps.client.findSubjectIdentifier(userId);
      const status =
        subjectIdentifier === null
          ? "unavailable"
          : await deps.evaluate({ clientCode: client.clientCode, subjectIdentifier, filter });
      return { status };
    } catch {
      return { status: "unavailable" } as const;
    }
  }

  return { detail, save, setEnabled, preview };
}

export type ClientAdmissionService<Filter extends AdmissionFilter = AdmissionFilter> = ReturnType<
  typeof createClientAdmissionService<Filter>
>;
