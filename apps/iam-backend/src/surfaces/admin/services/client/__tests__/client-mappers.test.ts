import { expect, test } from "bun:test";
import type { ClientSsoConfig } from "@iam/contracts-core";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope } from "@iam/contracts-core";
import { toClientSsoAdminDto } from "../../client-sso/client-sso.schema";
import { toClientAdminDetailDto, toClientAdminListDto } from "../client.schema";

const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Public,
  redirectUris: ["https://rp.example/cb"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;
test("actual ordinary Client mappers remove current plaintext and credential identity", () => {
  const row = {
    id: 1,
    clientCode: "portal",
    clientName: "Portal",
    clientSecret: "internal-only",
    url: null,
    status: ClientStatus.Enable,
    description: null,
    isDelete: false,
    createTime: new Date(),
    updateTime: new Date(),
    extAttributes: { ssoSecret: "nested-secret" },
    ssoConfig: oidc,
    ssoEnabled: true,
    hasSsoSecret: true,
    ssoSecret: "CURRENT-SECRET-SENTINEL",
    ssoCredentialId: "eb1aab79-3f8a-4313-a993-bb6c6808ddc9",
    ssoSecretUpdatedAt: new Date().toISOString(),
    futureSensitiveColumn: "FUTURE-SECRET-SENTINEL",
  };
  for (const mapper of [toClientAdminDetailDto, toClientAdminListDto, toClientSsoAdminDto]) {
    const result = mapper(row);
    expect(Object.keys(result)).not.toContain("ssoSecret");
    expect(Object.keys(result)).not.toContain("ssoCredentialId");
    expect(Object.keys(result)).not.toContain("ssoSecretUpdatedAt");
    expect(Object.keys(result)).not.toContain("futureSensitiveColumn");
    expect(JSON.stringify(result)).not.toContain("SECRET-SENTINEL");
  }
  expect(toClientSsoAdminDto(row)).toEqual({
    id: 1,
    clientCode: "portal",
    clientName: "Portal",
    status: ClientStatus.Enable,
    isDelete: false,
    ssoConfig: oidc,
    ssoEnabled: true,
    url: null,
    description: null,
    hasSsoSecret: true,
  });
});
