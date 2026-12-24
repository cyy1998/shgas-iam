import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database, DbTransaction } from "@backend/platform/db";
import {
  clientSsoSecrets,
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roles,
  users,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import {
  type ClientSsoSecretPepperConfig,
  hashClientSsoSecret,
  verifyClientSsoSecretSlots,
} from "@backend/platform/runtime/client-sso-secret";
import { httpUrlString } from "@backend/platform/runtime/env-schema";
import {
  ClientSsoConfigSchema,
  ClientStatus,
  EmploymentStatus,
  getEmploymentDate,
  OrganizationLevel,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { hash as hashSecret, compare as verifySecret } from "bcrypt-ts";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

const nonempty = z.string().trim().min(1);
const clientCodes = ["iam", "iam-admin", "gds"] as const;

export const InitializationInputSchema = z
  .object({
    admin: z.object({ username: nonempty.max(64), name: nonempty.max(64), userType: z.enum(UserType) }).strict(),
    organization: z
      .object({
        orgCode: nonempty,
        orgName: nonempty,
        orgType: z.enum(OrganizationType),
        isEntity: z.boolean(),
        isVirtual: z.boolean(),
      })
      .strict(),
    position: z.object({ posCode: nonempty.max(64), posName: nonempty.max(128) }).strict(),
    adminRoleName: nonempty.max(128),
    clients: z
      .array(
        z
          .object({
            clientCode: z.enum(clientCodes),
            clientName: nonempty.max(128),
            url: httpUrlString().max(128),
            ssoConfig: ClientSsoConfigSchema,
          })
          .strict(),
      )
      .length(3)
      .refine(
        (values) => new Set(values.map((item) => item.clientCode)).size === 3,
        "必须提供 iam、iam-admin、gds 各一个 Client",
      ),
  })
  .strict();

export type InitializationInput = z.infer<typeof InitializationInputSchema>;

const secretNames = {
  iam: ["IAM_INITIAL_IAM_CLIENT_SECRET", "IAM_INITIAL_IAM_SSO_SECRET"],
  "iam-admin": ["IAM_INITIAL_ADMIN_CLIENT_SECRET", "IAM_INITIAL_ADMIN_SSO_SECRET"],
  gds: ["IAM_INITIAL_GDS_CLIENT_SECRET", "IAM_INITIAL_GDS_SSO_SECRET"],
} as const;

export function resolveInitializationSecrets(environment: NodeJS.ProcessEnv) {
  function required(name: string) {
    const value = environment[name];
    if (!value || value.length > 255) throw new Error(`初始化必须显式注入 ${name}（1–255 字符）`);
    return value;
  }
  return {
    adminPassword: required("IAM_INITIAL_ADMIN_PASSWORD"),
    clients: Object.fromEntries(
      clientCodes.map((code) => [
        code,
        {
          clientSecret: required(secretNames[code][0]),
          ssoSecret: required(secretNames[code][1]),
        },
      ]),
    ) as Record<(typeof clientCodes)[number], { clientSecret: string; ssoSecret: string }>,
  };
}

export type InitializationSecrets = ReturnType<typeof resolveInitializationSecrets>;

const conflict = () => new Error("initialization-source-conflict");

async function readExisting(
  tx: DbTransaction,
  input: InitializationInput,
  secrets: InitializationSecrets,
  peppers: ClientSsoSecretPepperConfig,
) {
  const [user] = await tx.select().from(users).where(eq(users.username, input.admin.username));
  if (!user) return undefined;
  if (
    user.isDelete ||
    user.status !== UserStatus.Enable ||
    user.name !== input.admin.name ||
    user.userType !== input.admin.userType ||
    !user.password ||
    !(await verifySecret(secrets.adminPassword, user.password))
  )
    throw conflict();
  const existingClients = await tx
    .select()
    .from(clients)
    .where(
      inArray(
        clients.clientCode,
        input.clients.map((item) => item.clientCode),
      ),
    );
  const slots = await tx
    .select()
    .from(clientSsoSecrets)
    .where(and(inArray(clientSsoSecrets.clientCode, clientCodes), isNull(clientSsoSecrets.revokedAt)));
  for (const expected of input.clients) {
    const actual = existingClients.find((item) => item.clientCode === expected.clientCode);
    const credentials = secrets.clients[expected.clientCode];
    if (
      !actual ||
      actual.isDelete ||
      actual.status !== ClientStatus.Enable ||
      actual.clientName !== expected.clientName ||
      actual.url !== expected.url ||
      !actual.ssoEnabled ||
      actual.clientSecret !== credentials.clientSecret ||
      verifyClientSsoSecretSlots(
        peppers,
        expected.clientCode,
        credentials.ssoSecret,
        slots.filter((slot) => slot.clientCode === expected.clientCode),
      )?.slot !== "current" ||
      !isDeepStrictEqual(actual.ssoConfig, expected.ssoConfig)
    )
      throw conflict();
  }
  const [organization] = await tx
    .select()
    .from(organizations)
    .where(and(eq(organizations.orgCode, input.organization.orgCode), eq(organizations.isDelete, false)));
  const [position] = await tx
    .select()
    .from(positions)
    .where(and(eq(positions.posCode, input.position.posCode), eq(positions.isDelete, false)));
  if (
    !organization ||
    organization.status !== OrganizationStatus.Enable ||
    organization.orgName !== input.organization.orgName ||
    organization.orgType !== input.organization.orgType ||
    organization.isEntity !== input.organization.isEntity ||
    organization.isVirtual !== input.organization.isVirtual ||
    organization.level !== OrganizationLevel.One ||
    organization.parentId !== -1 ||
    organization.businessParentId !== -1 ||
    organization.path !== `/${organization.id}` ||
    !position ||
    position.status !== PositionStatus.Enable ||
    position.posName !== input.position.posName
  )
    throw conflict();
  const [closure] = await tx
    .select()
    .from(organizationClosures)
    .where(
      and(
        eq(organizationClosures.ancestorId, organization.id),
        eq(organizationClosures.descendantId, organization.id),
        eq(organizationClosures.depth, 0),
      ),
    );
  const [employment] = await tx
    .select()
    .from(employments)
    .where(
      and(
        eq(employments.userId, user.id),
        eq(employments.orgId, organization.id),
        eq(employments.posId, position.id),
        eq(employments.status, EmploymentStatus.Enable),
        eq(employments.isDelete, false),
        eq(employments.isPrimary, true),
        isNull(employments.endTime),
      ),
    );
  const adminClient = existingClients.find((item) => item.clientCode === "iam-admin");
  if (!adminClient) throw conflict();
  const [role] = await tx
    .select()
    .from(roles)
    .where(
      and(
        eq(roles.clientId, adminClient.id),
        eq(roles.roleCode, "iam:admin"),
        eq(roles.roleKind, RoleKind.Basic),
        eq(roles.roleType, RoleType.Client),
        eq(roles.status, RoleStatus.Enable),
        eq(roles.isDelete, false),
      ),
    );
  if (!closure || !employment || !role || role.roleName !== input.adminRoleName) throw conflict();
  const [assignment] = await tx
    .select()
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.roleId, role.id),
        eq(roleAssignments.targetType, RoleAssignmentTargetType.Employment),
        eq(roleAssignments.targetId, employment.id),
        eq(roleAssignments.includeDescendants, false),
      ),
    );
  if (!assignment) throw conflict();
  return { userId: user.id, subjectIdentifier: user.subjectIdentifier };
}

export async function initializeSourceFacts(
  db: Database,
  input: InitializationInput,
  secrets: InitializationSecrets,
  peppers: ClientSsoSecretPepperConfig,
  { passwordHashRounds = 12 }: { passwordHashRounds?: number } = {},
) {
  const password = await hashSecret(secrets.adminPassword, passwordHashRounds);
  return db.transaction(
    async (tx) => {
      const existing = await readExisting(tx, input, secrets, peppers);
      if (existing) return { created: false, ...existing };
      const [state] = await tx
        .select({
          occupied: sql<boolean>`exists(select 1 from ${users}) or exists(select 1 from ${clients})
      or exists(select 1 from ${organizations}) or exists(select 1 from ${positions}) or exists(select 1 from ${employments})
      or exists(select 1 from ${roles}) or exists(select 1 from ${roleAssignments}) or exists(select 1 from ${organizationClosures})`,
        })
        .from(sql`(values (1)) as initialization_input(value)`);
      if (state?.occupied) throw conflict();
      const transactionTime = new Date();
      const createdClients = await tx
        .insert(clients)
        .values(
          input.clients.map((client) => ({
            ...client,
            clientSecret: secrets.clients[client.clientCode].clientSecret,
            extAttributes: {},
            ssoEnabled: true,
            status: ClientStatus.Enable,
          })),
        )
        .returning({ id: clients.id, clientCode: clients.clientCode });
      await tx.insert(clientSsoSecrets).values(
        input.clients.map(({ clientCode }) => ({
          clientCode,
          credentialId: randomUUID(),
          slot: "current" as const,
          createdAt: transactionTime.toISOString(),
          ...hashClientSsoSecret(peppers, clientCode, secrets.clients[clientCode].ssoSecret),
        })),
      );
      const adminClient = createdClients.find((item) => item.clientCode === "iam-admin");
      if (!adminClient) throw new Error("initialization-source-insert-incomplete");
      const [organization] = await tx
        .insert(organizations)
        .values({
          ...input.organization,
          path: "/",
          level: OrganizationLevel.One,
          status: OrganizationStatus.Enable,
        })
        .returning({ id: organizations.id });
      if (!organization) throw new Error("initialization-source-insert-incomplete");
      await tx
        .update(organizations)
        .set({ path: `/${organization.id}` })
        .where(eq(organizations.id, organization.id));
      await tx
        .insert(organizationClosures)
        .values({ ancestorId: organization.id, descendantId: organization.id, depth: 0 });
      const [position] = await tx
        .insert(positions)
        .values({ ...input.position, status: PositionStatus.Enable })
        .returning({ id: positions.id });
      const [user] = await tx
        .insert(users)
        .values({ ...input.admin, password, status: UserStatus.Enable })
        .returning({ id: users.id, subjectIdentifier: users.subjectIdentifier });
      if (!position || !user) throw new Error("initialization-source-insert-incomplete");
      const [employment] = await tx
        .insert(employments)
        .values({
          userId: user.id,
          posId: position.id,
          orgId: organization.id,
          isPrimary: true,
          startTime: getEmploymentDate(transactionTime),
          status: EmploymentStatus.Enable,
        })
        .returning({ id: employments.id });
      const [role] = await tx
        .insert(roles)
        .values({
          clientId: adminClient.id,
          roleCode: "iam:admin",
          roleName: input.adminRoleName,
          status: RoleStatus.Enable,
        })
        .returning({ id: roles.id });
      if (!employment || !role) throw new Error("initialization-source-insert-incomplete");
      await tx.insert(roleAssignments).values({
        roleId: role.id,
        targetType: RoleAssignmentTargetType.Employment,
        targetId: employment.id,
        includeDescendants: false,
      });
      return { created: true, userId: user.id, subjectIdentifier: user.subjectIdentifier };
    },
    { isolationLevel: "serializable" },
  );
}

export async function verifyInitializationSource(
  db: Database,
  input: InitializationInput,
  secrets: InitializationSecrets,
  peppers: ClientSsoSecretPepperConfig,
) {
  return db.transaction(
    async (tx) => {
      const source = await readExisting(tx, input, secrets, peppers);
      if (!source) throw conflict();
      return source;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
