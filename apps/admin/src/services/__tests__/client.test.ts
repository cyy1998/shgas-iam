import { ClientDetailError, getClient } from "@admin/services/client";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { expect, it, vi } from "vitest";

const query = vi.hoisted(() => vi.fn());
vi.mock("@admin/lib/api-client", () => ({ apiClient: { admin: { client: { detail: { query } } } } }));

it.each([
  [{ data: { serviceCode: DirectoryErrorCode.ClientNotFound } }, "not-found"],
  [{ data: { httpStatus: 404 } }, "not-found"],
  [new Error("raw transport failure"), "request-failed"],
])("maps %j to a safe client detail error", async (error, kind) => {
  query.mockRejectedValueOnce(error);
  const result = getClient("missing-client");
  await expect(result).rejects.toBeInstanceOf(ClientDetailError);
  await expect(result).rejects.toMatchObject({ kind });
  await expect(result).rejects.not.toThrow("raw transport failure");
});
