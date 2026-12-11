import type { ClientAdmissionService } from "@backend/directory/client/admin";
import type { UserDocumentFilter } from "@backend/documents/core/user/query";
import { createFilterTransportSchemas } from "@backend/documents/filter-engine";
import { isApiRuntimeError } from "@backend/platform/runtime/errors";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";

const UserDocumentFilterTransportSchema = createFilterTransportSchemas().budgetedSchema;
const target = z.object({ clientCode: ClientCodeSchema });
const saveBody = z.object({ filter: UserDocumentFilterTransportSchema }).strict();
const enabledBody = z.object({ enabled: z.boolean() }).strict();
const previewBody = saveBody.extend({ userId: z.number().int().positive() });
async function writePolicy<T>(write: () => Promise<T>) {
  try {
    return await write();
  } catch (error) {
    if (isApiRuntimeError(error)) throw error;
    // Database diagnostics can include rule values. Omit the cause from the HTTP error and request log.
    throw new Error("Client admission policy storage update failed");
  }
}

export function createClientAdmissionAdapter(service: ClientAdmissionService<UserDocumentFilter>) {
  const detail = defineAdminApiQueryOperation({
    operationId: "admin.clientAdmission.detail",
    input: target,

    handler: async ({ clientCode }, { authorization }) => ({
      ...(await service.detail(clientCode)),
      allowedActions: authorization.clientAdmissionAllowedActions(),
    }),
  });
  const save = defineAdminApiMutationOperation({
    operationId: "admin.clientAdmission.save",
    input: target.extend({ data: saveBody }).strict(),

    handler: ({ clientCode, data }, { auditContext }) =>
      writePolicy(() => service.save(clientCode, data.filter, auditContext)),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.clientAdmission.setEnabled",
    input: target.extend({ data: enabledBody }).strict(),

    handler: ({ clientCode, data }, { auditContext }) =>
      writePolicy(() => service.setEnabled(clientCode, data.enabled, auditContext)),
  });
  // Use a POST body for the expression and the selected user.
  const preview = defineAdminApiMutationOperation({
    operationId: "admin.clientAdmission.preview",
    input: target.extend({ data: previewBody }).strict(),

    handler: ({ clientCode, data }) => service.preview(clientCode, data.userId, data.filter),
  });
  return {
    trpc: router({
      detail: detail.toTRPC(),
      save: save.toTRPC(),
      setEnabled: setEnabled.toTRPC(),
      preview: preview.toTRPC(),
    }),
  };
}

export type ClientAdmissionRouter = ReturnType<typeof createClientAdmissionAdapter>["trpc"];
