import { expect, test } from "bun:test";
import { clearDocumentJobs } from "@backend/documents/jobs";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { truncateApplicationData } from "@backend/platform/db/reset";
import { captureRejection } from "@iam/test-support/assertions";
import { createOpsPostgresTestHarness, reserveOpsPostgresConnection } from "../../ops/support/postgres-test-harness";
import { waitFor } from "../../worker/support/worker-composition.fixture";

test("取消只终止本次维护的服务端语句，即使 URL 也指定 application_name", async () => {
  const harness = await createOpsPostgresTestHarness();
  const databaseUrl = new URL(harness.databaseUrl);
  databaseUrl.searchParams.set("application_name", "shared");
  const open = () =>
    createMaintenancePostgresResources({
      databaseUrl: databaseUrl.href,
      deadlineMs: 15_000,
      scope: "db-migrate",
    });
  const first = open();
  const second = open();
  try {
    expect(first.applicationName).not.toBe(second.applicationName);
    expect(Buffer.byteLength(first.applicationName)).toBeLessThanOrEqual(55);
    const canceled = captureRejection(first.db.$client`select pg_sleep(12)`);
    const other = captureRejection(second.db.$client`select pg_sleep(12)`);
    const active = async () =>
      (
        await harness.sql`
      select application_name from pg_stat_activity
      where datname=current_database() and state='active' and wait_event='PgSleep'
    `
      ).map((row) => row.application_name);
    await waitFor("both server statements", async () => (await active()).length === 2 || undefined);
    await first.close("SIGTERM");
    expect(await canceled).toMatchObject({ code: "57014" });
    expect(await active()).toEqual([second.applicationName]);
    await second.close("deadline");
    expect(await other).toMatchObject({ code: "57014" });
  } finally {
    await Promise.all([first.close("command-failed"), second.close("command-failed")]);
    await harness.close();
  }
}, 30_000);

test("阻塞中的 reset 中止后不再提交清空", async () => {
  const harness = await createOpsPostgresTestHarness();
  const controller = new AbortController();
  const blocker = await reserveOpsPostgresConnection(harness, []);
  try {
    await harness.sql`insert into position(post_code, post_name) values ('marker', 'marker')`;
    await blocker.sql.unsafe("begin");
    await blocker.sql.unsafe("lock table public.position in access share mode");
    const canceled = captureRejection(
      truncateApplicationData({ databaseUrl: harness.databaseUrl, signal: controller.signal }, clearDocumentJobs),
    );
    await waitFor("reset waiting for TRUNCATE", async () => {
      const [row] = await harness.sql`select pid from pg_stat_activity where datname=current_database()
        and application_name like 'iam-seed-reset-%' and wait_event_type='Lock'`;
      return row;
    });
    controller.abort();
    expect(await canceled).toBeInstanceOf(Error);
    await blocker.close();
    expect(await harness.sql`select post_code from position`).toHaveLength(1);
  } finally {
    controller.abort();
    await blocker.close();
    await harness.close();
  }
}, 30_000);
