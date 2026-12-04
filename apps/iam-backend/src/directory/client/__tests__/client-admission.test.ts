import { expect, test } from "bun:test";
import { ClientNotFoundError } from "@backend/directory/domain/client";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { captureRejection } from "@iam/test-support/assertions";
import { createClientAdmissionTestFixture, filter, validateFixtureFilter } from "./client-admission-fixture";

test("conceals management clients without reading their stored policy", async () => {
  const { service, get } = createClientAdmissionTestFixture(null, validateFixtureFilter);
  expect(await captureRejection(service.detail("iam-admin"))).toBeInstanceOf(ClientNotFoundError);
  expect(get).not.toHaveBeenCalled();
});

test("refuses to enable invalid stored data without effects", async () => {
  const { service, save, setEnabled, recordAuditLog, invalidateClient } = createClientAdmissionTestFixture(
    { field: "password" },
    validateFixtureFilter,
  );
  expect(await captureRejection(service.setEnabled("expense", true))).toBeInstanceOf(BadRequestError);
  expect(save).not.toHaveBeenCalled();
  expect(setEnabled).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(invalidateClient).not.toHaveBeenCalled();
});

test("preview normalizes unavailable publication without persisting or auditing the expression", async () => {
  const { service, evaluate, save, recordAuditLog, invalidateClient } = createClientAdmissionTestFixture(
    null,
    validateFixtureFilter,
  );
  expect(await service.preview("expense", 2, filter)).toEqual({ status: "unavailable" });
  expect(evaluate).toHaveBeenCalledWith({ clientCode: "expense", subjectIdentifier: "fixture-subject", filter });
  expect(save).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(invalidateClient).not.toHaveBeenCalled();
});
