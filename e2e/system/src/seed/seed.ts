export interface E2EScenarioReferences {
  version: 1;
  runId: string;
  canonicalOrigin: string;
  internalOrigin?: string;
  adminSubjectIdentifier: string;
  adminUsername: string;
  delegateeSubjectIdentifier: string;
  delegateeUsername: string;
  unboundSubjectIdentifier: string;
  unboundUsername: string;
  smsBindingSubjectIdentifier: string;
  organizationCode: string;
  positionCode: string;
  adminRoleCode: string;
  adminClientCode: string;
  customSsoClientCode: string;
  customSsoRedirectUri: string;
  internalClientCode: string;
  oidcClientCode: string;
  oidcRedirectUri: string;
  oidcPostLogoutRedirectUri: string;
}

type E2EScenarioIdentity = Pick<
  E2EScenarioReferences,
  | "adminUsername"
  | "delegateeUsername"
  | "unboundUsername"
  | "organizationCode"
  | "positionCode"
  | "adminRoleCode"
  | "adminClientCode"
  | "customSsoClientCode"
  | "internalClientCode"
  | "oidcClientCode"
>;

export interface E2EScenarioOwner {
  establish: (
    input: E2EScenarioReferences & {
      adminPassword: string;
      internalApiKey: string;
      gatewayApiKey: string;
    },
  ) => Promise<void>;
}

interface SeedE2EScenarioInput {
  adminPassword: string;
  canonicalOrigin: string;
  internalOrigin?: string;
  owner: E2EScenarioOwner;
  random: { uuid: () => string };
  runId: string;
}

export async function seedE2EScenario(input: SeedE2EScenarioInput): Promise<E2EScenarioReferences> {
  const origin = requireEntryOrigin(input.canonicalOrigin, "external");
  const identity = createE2EScenarioIdentity(input.runId);
  if (input.adminPassword.length < 12) throw new Error("E2E synthetic admin credential is too short");

  const fixedReferences = {
    version: 1,
    runId: input.runId,
    canonicalOrigin: origin,
    internalOrigin: input.internalOrigin === undefined ? origin : requireEntryOrigin(input.internalOrigin, "internal"),
    adminSubjectIdentifier: input.random.uuid(),
    delegateeSubjectIdentifier: input.random.uuid(),
    unboundSubjectIdentifier: input.random.uuid(),
    smsBindingSubjectIdentifier: input.random.uuid(),
    ...identity,
    customSsoRedirectUri: `${origin}/e2e/custom-sso/*`,
    oidcRedirectUri: `${origin}/e2e/oidc/callback`,
    oidcPostLogoutRedirectUri: `${origin}/e2e/oidc/logged-out`,
  } satisfies E2EScenarioReferences;

  await input.owner.establish({
    ...fixedReferences,
    adminPassword: input.adminPassword,
    internalApiKey: createE2EScenarioInternalApiKey(input.runId),
    gatewayApiKey: createE2EGatewayApiKey(input.runId),
  });
  return fixedReferences;
}

export function createE2EScenarioIdentity(runId: string): E2EScenarioIdentity {
  const runKey = requireRunKey(runId);
  return {
    adminUsername: `e2e-admin-${runKey}`,
    delegateeUsername: `e2e-delegatee-${runKey}`,
    unboundUsername: `e2e-unbound-${runKey}`,
    organizationCode: `e2e-org-${runKey}`,
    positionCode: `e2e-pos-${runKey}`,
    adminRoleCode: "iam:admin",
    adminClientCode: "iam-admin",
    customSsoClientCode: `e2e-custom-${runKey}`,
    internalClientCode: `e2e-internal-${runKey}`,
    oidcClientCode: `e2e-oidc-${runKey}`,
  };
}

export function createE2EGatewayApiKey(runId: string) {
  return `iam-e2e-gateway-api-key-${requireRunKey(runId)}`;
}

export function createE2ESsoSecrets(runId: string) {
  const runKey = requireRunKey(runId);
  return {
    portal: `e2e-portal-sso-secret-${runKey}`,
    admin: `e2e-admin-sso-secret-${runKey}`,
    dual: `e2e-dual-sso-secret-${runKey}`,
  };
}

export function createE2EScenarioInternalApiKey(runId: string) {
  return `iam-e2e-internal-api-key-${requireRunKey(runId)}`;
}

export function createE2ESeedSubjects(
  references: E2EScenarioReferences,
): Array<{ subjectIdentifier: string; state: "enabled" | "disabled" }> {
  return [
    { subjectIdentifier: references.adminSubjectIdentifier, state: "enabled" },
    { subjectIdentifier: references.delegateeSubjectIdentifier, state: "enabled" },
    { subjectIdentifier: references.unboundSubjectIdentifier, state: "enabled" },
    { subjectIdentifier: references.smsBindingSubjectIdentifier, state: "enabled" },
  ];
}

function requireEntryOrigin(value: string, entry: "internal" | "external") {
  const url = new URL(value);
  if (
    url.origin !== value ||
    url.protocol !== "http:" ||
    !["127.0.0.1", `${entry}.iam.localhost`].includes(url.hostname) ||
    url.port === "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error(`E2E ${entry} origin must use its loopback hostname and an explicit HTTP port`);
  }
  return value;
}

function requireRunKey(runId: string) {
  if (!/^[a-z0-9-]+$/u.test(runId))
    throw new Error("E2E run id must contain only lowercase letters, digits, and hyphens");
  return runId.slice(-18);
}
