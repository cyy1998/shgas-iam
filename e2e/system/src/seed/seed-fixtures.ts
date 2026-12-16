import { Buffer } from "node:buffer";
import type { clientSsoSecrets, clients } from "@iam/backend/platform/db/schema/public";
import { hashClientSsoSecret } from "@iam/backend/platform/runtime/client-sso-secret";
import {
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  SubjectClaim,
  UserStatus,
} from "@iam/contracts-core";
import { smsBindingMobile, smsBindingUsername } from "../stubs/sms-provider";
import { wecomBoundMember, wecomUnlinkMember } from "../stubs/wecom-provider";
import { createE2ESsoSecrets, type E2EScenarioOwner, type E2EScenarioReferences } from "./seed.ts";
import type { CreateProductionE2EScenarioOwnerInput } from "./seed-owner.ts";

type SeedClient = typeof clients.$inferInsert;

export function createE2ESsoSlot(
  clientCode: string,
  secret: string,
  pepperHex: string,
  credentialId: string,
  createdAt: Date,
): typeof clientSsoSecrets.$inferInsert {
  const peppers = { activeKeyVersion: "v1", peppers: new Map([["v1", Buffer.from(pepperHex, "hex")]]) };
  return {
    clientCode,
    credentialId,
    createdAt: createdAt.toISOString(),
    slot: "current",
    ...hashClientSsoSecret(peppers, clientCode, secret),
  };
}

export function createSeedClients(
  scenario: Parameters<E2EScenarioOwner["establish"]>[0],
  input: Pick<CreateProductionE2EScenarioOwnerInput, "clock" | "random" | "ssoPepperHex">,
) {
  const entryOrigins = [...new Set([scenario.canonicalOrigin, scenario.internalOrigin ?? scenario.canonicalOrigin])];
  const ssoSecrets = createE2ESsoSecrets(scenario.runId);
  const slots: (typeof clientSsoSecrets.$inferInsert)[] = [];
  const withClientDefaults = ({
    clientSecret,
    ssoSecret,
    ...client
  }: Omit<SeedClient, "clientSecret" | "extAttributes"> & {
    clientSecret?: string;
    ssoSecret?: string;
  }): SeedClient => {
    if (ssoSecret !== undefined)
      slots.push(
        createE2ESsoSlot(client.clientCode, ssoSecret, input.ssoPepperHex, input.random.uuid(), input.clock.nowDate()),
      );
    return {
      status: ClientStatus.Enable,
      extAttributes: {},
      clientSecret: clientSecret ?? input.random.uuid(),
      ...client,
    };
  };

  const rows = [
    withClientDefaults({
      clientCode: "iam",
      clientName: `E2E IAM Gateway ${scenario.runId}`,
      clientSecret: scenario.gatewayApiKey,
      url: `${scenario.canonicalOrigin}/portal`,
      ssoEnabled: true,
      ssoSecret: ssoSecrets.portal,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: entryOrigins.map((origin) => `${origin}/portal/sso/callback`),
        validRedirectUrls: entryOrigins.map((origin) => `${origin}/portal/*`),
        subjectClaims: [
          SubjectClaim.SubjectIdentifier,
          SubjectClaim.ProfileUsername,
          SubjectClaim.ProfileName,
          SubjectClaim.ProfilePhone,
          SubjectClaim.ProfileEmployments,
        ],
      },
    }),
    withClientDefaults({
      clientCode: scenario.adminClientCode,
      clientName: `E2E Admin ${scenario.runId}`,
      url: `${scenario.canonicalOrigin}/iam-admin`,
      ssoEnabled: true,
      ssoSecret: ssoSecrets.admin,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: entryOrigins.map((origin) => `${origin}/iam-admin/sso/callback`),
        validRedirectUrls: entryOrigins.map((origin) => `${origin}/iam-admin/*`),
        subjectClaims: [
          SubjectClaim.SubjectIdentifier,
          SubjectClaim.ProfileUsername,
          SubjectClaim.ProfileName,
          SubjectClaim.IamAuthorization,
        ],
      },
    }),
    withClientDefaults({
      clientCode: scenario.customSsoClientCode,
      clientName: `E2E Custom SSO Target ${scenario.runId}`,
      url: scenario.customSsoRedirectUri,
      ssoEnabled: false,
      ssoConfig: null,
    }),
    withClientDefaults({
      clientCode: scenario.internalClientCode,
      clientName: `E2E Internal Client ${scenario.runId}`,
      clientSecret: scenario.internalApiKey,
      url: `${scenario.canonicalOrigin}/e2e/internal`,
    }),
    withClientDefaults({
      clientCode: scenario.oidcClientCode,
      clientName: `E2E OIDC RP ${scenario.runId}`,
      url: scenario.oidcRedirectUri,
      ssoEnabled: true,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Public,
        redirectUris: [scenario.oidcRedirectUri],
        postLogoutRedirectUris: [scenario.oidcPostLogoutRedirectUri],
        allowedScopes: [OidcScope.OpenId, OidcScope.Profile, OidcScope.IamCustomAttributes, OidcScope.IamEmployments],
      },
    }),
    withClientDefaults({
      clientCode: `${scenario.oidcClientCode}-dual`,
      clientName: `E2E Dual Entry RP ${scenario.runId}`,
      url: scenario.oidcRedirectUri,
      ssoEnabled: true,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Public,
        redirectUris: [scenario.oidcRedirectUri],
        postLogoutRedirectUris: [scenario.oidcPostLogoutRedirectUri],
        allowedScopes: [OidcScope.OpenId, OidcScope.Profile],
      },
    }),
    withClientDefaults({
      clientCode: `${scenario.customSsoClientCode}-dual`,
      clientName: `E2E Dual Entry Custom SSO ${scenario.runId}`,
      url: `${scenario.canonicalOrigin}/e2e/custom-sso/callback`,
      ssoEnabled: true,
      ssoSecret: ssoSecrets.dual,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: entryOrigins.map((origin) => `${origin}/e2e/dual/sso/callback`),
        validRedirectUrls: entryOrigins.map((origin) => `${origin}/e2e/custom-sso/*`),
        subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileUsername],
      },
    }),
    withClientDefaults({
      clientCode: `${scenario.customSsoClientCode}-business`,
      clientName: `E2E Business Callback ${scenario.runId}`,
      clientSecret: input.random.uuid(),
      url: `${scenario.canonicalOrigin}/e2e/business/callback`,
      ssoEnabled: true,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: [`${scenario.canonicalOrigin}/e2e/business/callback?registered=1`],
        validRedirectUrls: entryOrigins.map((origin) => `${origin}/e2e/business/*`),
        subjectClaims: [
          SubjectClaim.SubjectIdentifier,
          SubjectClaim.ProfileUsername,
          SubjectClaim.ProfileCustomAttributes,
          SubjectClaim.ProfileEmployments,
        ],
      },
      ssoSecret: "e2e-business-secret-local-only",
    }),
  ];
  return { rows, slots };
}

export function createSeedUsers(scenario: E2EScenarioReferences, passwordHash: string) {
  const { runId } = scenario;
  return [
    {
      subjectIdentifier: scenario.adminSubjectIdentifier,
      username: scenario.adminUsername,
      name: `E2E Admin ${runId}`,
      wxId: wecomBoundMember,
      password: passwordHash,
      status: UserStatus.Enable,
    },
    {
      subjectIdentifier: scenario.delegateeSubjectIdentifier,
      username: scenario.delegateeUsername,
      name: `E2E Delegatee ${runId}`,
      wxId: wecomUnlinkMember,
      password: passwordHash,
      status: UserStatus.Enable,
    },
    {
      subjectIdentifier: scenario.smsBindingSubjectIdentifier,
      username: smsBindingUsername,
      name: "E2E WeCom SMS User",
      mobile: smsBindingMobile,
      password: passwordHash,
      status: UserStatus.Enable,
    },
    {
      subjectIdentifier: scenario.unboundSubjectIdentifier,
      username: scenario.unboundUsername,
      name: `E2E Unbound User ${runId}`,
      password: passwordHash,
      status: UserStatus.Enable,
    },
  ];
}
