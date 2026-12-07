import type { clients } from "@backend/platform/db/schema/public";
import { ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";

export const personalDelegationClient = {
  clientCode: "iam",
  clientName: "IAM Portal",
  clientSecret: "personal-delegation-fixture",
  extAttributes: {},
  status: ClientStatus.Enable,
  ssoEnabled: true,
  ssoConfig: {
    protocol: ClientSsoProtocol.CustomSso,
    callbackEndpoints: ["https://portal.example/callback"],
    validRedirectUrls: ["https://iam.example.test/portal/*"],
    subjectClaims: [SubjectClaim.SubjectIdentifier],
  },
} satisfies typeof clients.$inferInsert;
