import { expect, test } from "bun:test";
import { buildAdminClientAudit } from "../internal/audit";

test("builds client mutation payload without leaking client secret patch values", () => {
  expect(
    buildAdminClientAudit(
      "admin.client.rotate_secret",
      { id: 2001, clientCode: "portal", clientName: "门户", clientSecret: "secret", status: 1 } as never,
      { patch: { clientSecretRotated: true } },
    ),
  ).toMatchObject({
    action: "admin.client.rotate_secret",
    targetType: "client",
    targetCode: "portal",
    details: expect.objectContaining({
      clientCode: "portal",
      patch: { clientSecretRotated: true },
    }),
  });
});
