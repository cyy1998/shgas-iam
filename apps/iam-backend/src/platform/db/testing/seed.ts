import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { type ClientSsoSecretPepperConfig, hashClientSsoSecret } from "@backend/platform/runtime/client-sso-secret";
import { GLOBAL_ROLE_PREFIX, getChildOrganizationLevel, OrganizationType, RoleType } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import type { DbClient } from "../index.ts";
import { defaultResponsibilityTypes } from "../reset-presets";
import { roleAssignments } from "../schema/core/role-assignments.ts";
import {
  clientSsoSecrets,
  clients,
  employments,
  organizationClosures,
  organizationResponsibilityTypes,
  organizations,
  positions,
  roles,
  users,
} from "../schema/public.ts";

type OrganizationSeed = Partial<Omit<typeof organizations.$inferInsert, "path" | "level">>;
type OrganizationTreeSeed = Omit<OrganizationSeed, "parentId"> & { children?: readonly OrganizationTreeSeed[] };
type SeededOrganizationTree = {
  organization: typeof organizations.$inferSelect;
  children: SeededOrganizationTree[];
};

type RoleSeed = Partial<Omit<typeof roles.$inferInsert, "roleType" | "clientId">> &
  (
    | { roleType?: RoleType.Global; clientId?: null }
    | { roleType?: RoleType.Client; clientId: NonNullable<(typeof roles.$inferInsert)["clientId"]> }
  );

function seededRow<T>([row]: readonly T[]): T {
  if (row === undefined) throw new Error("Seed query returned no row");
  return row;
}

export async function seedUser(db: DbClient, values: Partial<typeof users.$inferInsert> = {}) {
  const username = values.username ?? `user-${randomUUID()}`;
  return seededRow(
    await db
      .insert(users)
      .values({ ...values, username, name: values.name ?? username })
      .returning(),
  );
}

export function seedOrganization(db: DbClient, values: OrganizationSeed = {}) {
  return db.transaction((tx) => insertOrganization(tx, values));
}

export function seedOrgTree(db: DbClient, tree: OrganizationTreeSeed, parentId = -1) {
  return db.transaction((tx) => insertOrgTree(tx, tree, parentId));
}

async function insertOrganization(db: DbClient, { parentId = -1, ...values }: OrganizationSeed) {
  const parent =
    parentId === -1 ? undefined : (await db.select().from(organizations).where(eq(organizations.id, parentId)))[0];
  if (parentId !== -1 && !parent) throw new Error(`Seed organization parent ${parentId} does not exist`);

  const orgCode = values.orgCode ?? `org-${randomUUID()}`;
  const { id } = seededRow(
    await db
      .insert(organizations)
      .values({
        ...values,
        orgCode,
        orgName: values.orgName ?? orgCode,
        orgType: values.orgType ?? OrganizationType.Department,
        parentId,
        path: "",
        level: getChildOrganizationLevel(parent?.level ?? null),
      })
      .returning({ id: organizations.id }),
  );
  const organization = seededRow(
    await db
      .update(organizations)
      .set({ path: `${parent?.path ?? ""}/${id}` })
      .where(eq(organizations.id, id))
      .returning(),
  );

  const ancestors = parent
    ? await db
        .select({ ancestorId: organizationClosures.ancestorId, depth: organizationClosures.depth })
        .from(organizationClosures)
        .where(eq(organizationClosures.descendantId, parent.id))
    : [];
  await db
    .insert(organizationClosures)
    .values([
      { ancestorId: id, descendantId: id, depth: 0 },
      ...ancestors.map(({ ancestorId, depth }) => ({ ancestorId, descendantId: id, depth: depth + 1 })),
    ]);
  return organization;
}

async function insertOrgTree(
  db: DbClient,
  { children = [], ...values }: OrganizationTreeSeed,
  parentId: number,
): Promise<SeededOrganizationTree> {
  const organization = await insertOrganization(db, { ...values, parentId });
  const seededChildren: SeededOrganizationTree[] = [];
  for (const child of children) {
    seededChildren.push(await insertOrgTree(db, child, organization.id));
  }
  return { organization, children: seededChildren };
}

export async function seedPosition(db: DbClient, values: Partial<typeof positions.$inferInsert> = {}) {
  const posCode = values.posCode ?? `pos-${randomUUID()}`;
  return seededRow(
    await db
      .insert(positions)
      .values({ ...values, posCode, posName: values.posName ?? posCode })
      .returning(),
  );
}

export async function seedEmployment(db: DbClient, values: typeof employments.$inferInsert) {
  return seededRow(await db.insert(employments).values(values).returning());
}

export async function seedOrganizationResponsibilityType(
  db: DbClient,
  values: typeof organizationResponsibilityTypes.$inferInsert,
) {
  return seededRow(await db.insert(organizationResponsibilityTypes).values(values).returning());
}

export async function seedDefaultOrganizationResponsibilityTypes(db: DbClient) {
  await db
    .insert(organizationResponsibilityTypes)
    .values(defaultResponsibilityTypes)
    .onConflictDoNothing({ target: organizationResponsibilityTypes.code });
}

export async function seedRole(db: DbClient, values: RoleSeed = {}) {
  const roleType = values.roleType ?? (values.clientId == null ? RoleType.Global : RoleType.Client);
  const prefix = roleType === RoleType.Global ? GLOBAL_ROLE_PREFIX : "";
  const roleCode = values.roleCode ?? `${prefix}role-${randomUUID()}`;
  return seededRow(
    await db
      .insert(roles)
      .values({ ...values, roleType, roleCode, roleName: values.roleName ?? roleCode })
      .returning(),
  );
}

export async function seedRoleAssignment(db: DbClient, values: typeof roleAssignments.$inferInsert) {
  return seededRow(await db.insert(roleAssignments).values(values).returning());
}

export const testSsoPeppers: ClientSsoSecretPepperConfig = {
  activeKeyVersion: "v1",
  peppers: new Map([["v1", Buffer.alloc(32, 0xab)]]),
};

export function testSsoSlot(clientCode: string, secret: string, peppers = testSsoPeppers) {
  return {
    clientCode,
    credentialId: randomUUID(),
    slot: "current" as const,
    createdAt: new Date().toISOString(),
    ...hashClientSsoSecret(peppers, clientCode, secret),
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
  };
}

export async function seedClient(
  db: DbClient,
  {
    ssoSecret,
    ssoSecretPeppers,
    ...values
  }: Partial<typeof clients.$inferInsert> & { ssoSecret?: string; ssoSecretPeppers?: ClientSsoSecretPepperConfig } = {},
) {
  const clientCode = values.clientCode ?? `client-${randomUUID()}`;
  const client = seededRow(
    await db
      .insert(clients)
      .values({
        ...values,
        clientCode,
        clientName: values.clientName ?? clientCode,
        clientSecret: values.clientSecret ?? randomUUID(),
        extAttributes: values.extAttributes ?? {},
      })
      .returning(),
  );
  if (ssoSecret !== undefined)
    await db.insert(clientSsoSecrets).values(testSsoSlot(clientCode, ssoSecret, ssoSecretPeppers));
  return client;
}
