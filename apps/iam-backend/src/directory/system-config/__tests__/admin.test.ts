import { expect, mock, test } from "bun:test";
import { createDrizzle } from "@backend/platform/db";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { createSourceUnitOfWork } from "@backend/platform/unit-of-work";
import { PositionStatus } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS, type UpdateSystemConfigSectionInput } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createSystemConfigAdmin } from "../admin";
import { testPostgresClient } from "./postgres-fixture";

const seededAt = "2026-12-09T08:00:00.000Z";
const updatedAt = "2026-12-09T09:00:00.000Z";
const seededTimestamp = "2026-12-09 08:00:00";
const context = { actorType: "admin", actorUserId: 100, requestId: "request-1" } as const;
const updateInput = {
  sectionKey: "account_policy",
  expectedVersion: 1,
  value: { generatedPasswordLength: 16 },
} as const satisfies UpdateSystemConfigSectionInput;

interface StoredSection {
  id: number;
  sectionKey: string;
  value: string;
  version: number;
  updateTime: string;
}

const accountPolicy: StoredSection = {
  id: 10,
  sectionKey: "account_policy",
  value: JSON.stringify({ generatedPasswordLength: 8 }),
  version: 1,
  updateTime: seededAt,
};

function encodeSection(row: StoredSection) {
  return [
    [String(row.id), 23],
    [row.sectionKey, 1043],
    [row.value, 3802],
    [String(row.version), 20],
    [seededTimestamp, 1114],
    [row.updateTime.slice(0, -1).replace("T", " "), 1114],
  ] as const;
}

function fixture(
  options: {
    sections?: StoredSection[];
    position?: { status: PositionStatus; isDelete: boolean };
    failAudit?: boolean;
  } = {},
) {
  let committed = options.sections ?? [accountPolicy];
  const auditWrites: (readonly unknown[])[] = [];
  const write = (query: string, params: readonly unknown[], rows: StoredSection[], audits: (readonly unknown[])[]) => {
    if (query.startsWith('insert into "system_config_section"')) {
      const [sectionKey, value] = params;
      if (typeof sectionKey !== "string" || typeof value !== "string") throw new Error("Invalid insert parameters");
      if (!rows.some((row) => row.sectionKey === sectionKey)) {
        rows.push({ id: rows.length + 1, sectionKey, value, version: 1, updateTime: seededAt });
      }
      return [];
    }
    if (query.startsWith('update "system_config_section"')) {
      const [value, version, updateTime, id] = params;
      if (typeof value !== "string" || !(updateTime instanceof Date || typeof updateTime === "string")) {
        throw new Error("Invalid update parameters");
      }
      const row = rows.find((current) => current.id === id);
      if (!row) return [];
      Object.assign(row, { value, version: Number(version), updateTime: new Date(updateTime).toISOString() });
      return [encodeSection(row)];
    }
    if (query.startsWith('insert into "audit_log"')) {
      if (options.failAudit) throw new Error("Audit write failed");
      audits.push(params);
      return [];
    }
    if (query.includes('from "position"')) {
      const position = options.position;
      if (
        !position ||
        !params.includes("P001") ||
        !params.includes(position.status) ||
        !params.includes(position.isDelete)
      )
        return [];
      return [
        [
          ["17", 23],
          ["P001", 1043],
          ["采购岗", 1043],
          [String(position.status), 23],
          [null, 1043],
          ["{}", 3802],
          ["f", 16],
          [seededTimestamp, 1114],
          [seededTimestamp, 1114],
        ] as const,
      ];
    }
    if (query.includes('from "system_config_section"') && query.endsWith("for update")) {
      return rows.filter((row) => row.sectionKey === params[0]).map(encodeSection);
    }
    throw new Error(`Unexpected query: ${query}`);
  };
  const client = testPostgresClient((query) => {
    if (!query.includes('from "system_config_section"') || query.includes("for update"))
      throw new Error(`Unexpected outside-transaction query: ${query}`);
    return committed.map(encodeSection);
  });
  const db = createDrizzle(
    Object.assign(client, {
      async begin<T>(callback: (txClient: typeof client) => Promise<T>) {
        const rows = committed.map((row) => ({ ...row }));
        const audits: (readonly unknown[])[] = [];
        const result = await callback(testPostgresClient((query, params) => write(query, params, rows, audits)));
        committed = rows;
        auditWrites.push(...audits);
        return result;
      },
    }),
  );
  const invalidations: { sectionKey: string; committedVersion: number | undefined; auditCount: number }[] = [];
  const warn = mock(() => {});
  const admin = createSystemConfigAdmin({
    db,
    uow: createSourceUnitOfWork(db, { warn }),
    clock: { nowDate: () => new Date(updatedAt) },
    async invalidateSection(sectionKey) {
      invalidations.push({
        sectionKey,
        committedVersion: committed.find((row) => row.sectionKey === sectionKey)?.version,
        auditCount: auditWrites.length,
      });
    },
  });
  return { admin, auditWrites, invalidations };
}

test("lists all six sections in order and exposes defaults for missing rows", async () => {
  const { admin } = fixture({ sections: [{ ...accountPolicy, value: JSON.stringify(updateInput.value), version: 2 }] });
  const records = await admin.listSections();
  expect(records.map(({ sectionKey }) => sectionKey)).toEqual([
    "login_restriction",
    "sms_challenge",
    "human_verification",
    "session",
    "account_policy",
    "purveyor_registration",
  ]);
  expect(records[2]).toEqual({
    sectionKey: "human_verification",
    value: SYSTEM_CONFIG_DEFAULTS.human_verification,
    defaultValue: SYSTEM_CONFIG_DEFAULTS.human_verification,
    version: 1,
    updateTime: null,
  });
  expect(records[4]).toEqual({
    sectionKey: "account_policy",
    value: updateInput.value,
    defaultValue: { generatedPasswordLength: 8 },
    version: 2,
    updateTime: seededAt,
  });
});

test("commits a versioned change and its audit diff before invalidating the cache", async () => {
  const { admin, auditWrites, invalidations } = fixture();
  const updated = await admin.updateSection(updateInput, context);
  expect(updated).toEqual({
    changed: true,
    result: {
      sectionKey: "account_policy",
      value: { generatedPasswordLength: 16 },
      defaultValue: { generatedPasswordLength: 8 },
      version: 2,
      updateTime: updatedAt,
    },
  });
  expect((await admin.listSections())[4]).toEqual(updated.result);
  expect(auditWrites).toHaveLength(1);
  expect(auditWrites[0]).toEqual(
    expect.arrayContaining(["system_config.update", "system_config", "account_policy", 100, "request-1"]),
  );
  expect(JSON.parse(String(auditWrites[0]?.at(-1)))).toEqual({
    sectionKey: "account_policy",
    previousVersion: 1,
    version: 2,
    changes: { generatedPasswordLength: { from: 8, to: 16 } },
  });
  expect(invalidations).toEqual([{ sectionKey: "account_policy", committedVersion: 2, auditCount: 1 }]);
});

test("retains the current version and timestamp when the submitted value is identical", async () => {
  const { admin, auditWrites, invalidations } = fixture();
  expect(await admin.updateSection({ ...updateInput, value: { generatedPasswordLength: 8 } }, context)).toEqual({
    changed: false,
    result: {
      sectionKey: "account_policy",
      value: { generatedPasswordLength: 8 },
      defaultValue: { generatedPasswordLength: 8 },
      version: 1,
      updateTime: seededAt,
    },
  });
  expect(auditWrites).toEqual([]);
  expect(invalidations).toEqual([]);
});

test("rejects a stale version with 409 even when the proposed value is unchanged", async () => {
  const { admin, auditWrites, invalidations } = fixture({ sections: [{ ...accountPolicy, version: 2 }] });
  const failure = await captureRejection(
    admin.updateSection({ ...updateInput, value: { generatedPasswordLength: 8 } }, context),
  );
  expect(failure).toMatchObject({ httpStatus: 409, code: "SYSTEM_CONFIG.VERSION_CONFLICT" });
  expect(auditWrites).toEqual([]);
  expect(invalidations).toEqual([]);
});

test("can update a missing section using its default version", async () => {
  const { admin } = fixture({ sections: [] });
  expect(await admin.updateSection(updateInput, context)).toMatchObject({
    changed: true,
    result: { value: { generatedPasswordLength: 16 }, version: 2 },
  });
});

test("rolls the config change back if the audit write fails", async () => {
  const { admin, auditWrites, invalidations } = fixture({ failAudit: true });
  const failure = await captureRejection(admin.updateSection(updateInput, context));
  expect(failure).toMatchObject({ cause: { message: "Audit write failed" } });
  expect((await admin.listSections())[4]).toMatchObject({ version: 1, value: { generatedPasswordLength: 8 } });
  expect(auditWrites).toEqual([]);
  expect(invalidations).toEqual([]);
});

test.each([
  ["missing", undefined],
  ["disabled", { status: PositionStatus.Disable, isDelete: false }],
  ["deleted", { status: PositionStatus.Enable, isDelete: true }],
] as const)("rejects a %s default registration position inside the transaction", async (_name, position) => {
  const { admin, auditWrites, invalidations } = fixture({ position });
  const failure = await captureRejection(
    admin.updateSection(
      {
        sectionKey: "purveyor_registration",
        expectedVersion: 1,
        value: SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
      },
      context,
    ),
  );
  expect(failure).toBeInstanceOf(BadRequestError);
  expect(failure).toMatchObject({ httpStatus: 400 });
  expect((await admin.listSections())[5]).toMatchObject({ version: 1, updateTime: null });
  expect(auditWrites).toEqual([]);
  expect(invalidations).toEqual([]);
});

test("accepts an enabled registration position and excludes URL credentials and parameters from the audit", async () => {
  const { admin, auditWrites } = fixture({ position: { status: PositionStatus.Enable, isDelete: false } });
  const portalUrl = "https://user:password@localhost/portal?token=example#fragment";
  expect(
    await admin.updateSection(
      {
        sectionKey: "purveyor_registration",
        expectedVersion: 1,
        value: { ...SYSTEM_CONFIG_DEFAULTS.purveyor_registration, portalUrl },
      },
      context,
    ),
  ).toMatchObject({ changed: true, result: { value: { portalUrl }, version: 2 } });
  expect(JSON.parse(String(auditWrites[0]?.at(-1)))).toMatchObject({
    changes: { portalUrl: { from: "https://tender.shgas.com.cn/tender-portal/", to: "https://localhost/portal" } },
  });
});

test("falls back to defaults when listing a corrupt row and allows repairing it via update", async () => {
  const { admin, auditWrites, invalidations } = fixture({
    position: { status: PositionStatus.Enable, isDelete: false },
    sections: [
      {
        id: 6,
        sectionKey: "purveyor_registration",
        value: JSON.stringify({ portalUrl: "not-a-valid-url", welcomeSignName: "", defaultPositionCode: "P001" }),
        version: 3,
        updateTime: seededAt,
      },
    ],
  });

  const listed = await admin.listSections();
  expect(listed[5]).toEqual({
    sectionKey: "purveyor_registration",
    value: SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
    defaultValue: SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
    version: 3,
    updateTime: seededAt,
  });

  const repaired = await admin.updateSection(
    {
      sectionKey: "purveyor_registration",
      expectedVersion: 3,
      value: SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
    },
    context,
  );
  expect(repaired).toMatchObject({
    changed: true,
    result: { value: SYSTEM_CONFIG_DEFAULTS.purveyor_registration, version: 4 },
  });
  expect(JSON.parse(String(auditWrites[0]?.at(-1)))).toMatchObject({
    previousVersion: 3,
    version: 4,
    changes: {
      portalUrl: { from: "[invalid-url]", to: SYSTEM_CONFIG_DEFAULTS.purveyor_registration.portalUrl },
    },
  });
  expect(invalidations).toEqual([{ sectionKey: "purveyor_registration", committedVersion: 4, auditCount: 1 }]);
});
