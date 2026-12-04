import { describe, expect, mock, test } from "bun:test";
import { createCustomSsoSubjectDeliveryRequestScope } from "@backend/surfaces/sso/services/sso/subject-delivery/custom-sso-subject-delivery-request-scope";
import { captureRejection } from "@iam/test-support/assertions";

describe("Custom SSO subject delivery request scope", () => {
  test("keeps capabilities isolated by request and releases them after the request", async () => {
    const scope = createCustomSsoSubjectDeliveryRequestScope();
    const firstRequest = {};
    const secondRequest = {};
    const firstResolve = mock(async () => ({
      version: 5 as const,
      subjectIdentifier: "00000000-0000-4000-8000-000000001001",
    }));
    const secondResolve = mock(async () => ({
      version: 5 as const,
      subjectIdentifier: "00000000-0000-4000-8000-000000001002",
    }));

    await Promise.all([
      scope.runWithCapability(firstRequest, { resolveUserInfo: firstResolve }, async () => {
        expect(await scope.resolveUserInfoForRequest(firstRequest)).toMatchObject({
          subjectIdentifier: "00000000-0000-4000-8000-000000001001",
        });
      }),
      scope.runWithCapability(secondRequest, { resolveUserInfo: secondResolve }, async () => {
        expect(await scope.resolveUserInfoForRequest(secondRequest)).toMatchObject({
          subjectIdentifier: "00000000-0000-4000-8000-000000001002",
        });
      }),
    ]);

    expect(firstResolve).toHaveBeenCalledTimes(1);
    expect(secondResolve).toHaveBeenCalledTimes(1);
    expect(await captureRejection(scope.resolveUserInfoForRequest(firstRequest))).toMatchObject({
      message: expect.stringContaining("request-scoped"),
    });
    expect(await captureRejection(scope.resolveUserInfoForRequest(secondRequest))).toMatchObject({
      message: expect.stringContaining("request-scoped"),
    });
  });

  test("rejects rebinding the same live request", async () => {
    const scope = createCustomSsoSubjectDeliveryRequestScope();
    const request = {};
    const capability = {
      resolveUserInfo: mock(async () => ({
        version: 5 as const,
        subjectIdentifier: "00000000-0000-4000-8000-000000001001",
      })),
    };

    await scope.runWithCapability(request, capability, async () => {
      expect(await captureRejection(scope.runWithCapability(request, capability, async () => undefined))).toMatchObject(
        { message: expect.stringContaining("already bound") },
      );
    });
  });
});
