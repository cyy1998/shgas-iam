import { describe, expect, test } from "bun:test";
import {
  type ClientCallbackChange,
  ClientCallbackUsageError,
  type createClientCallbackCommands,
} from "@backend/directory/client/callback-commands";
import { run } from "../client-callback";
import { createRecordingContext } from "./recording-context";

const env = {
  IAM_OPS_DATABASE_URL: "postgresql://iam:iam@127.0.0.1:5432/iam",
  IAM_OPS_REDIS_URL: "redis://127.0.0.1:6379/0",
};

function composition(commands: Partial<ReturnType<typeof createClientCallbackCommands>>) {
  const calls: Array<{ mode: string; change: ClientCallbackChange }> = [];
  const record = (mode: "add" | "remove") => async (change: ClientCallbackChange) => {
    calls.push({ mode, change });
    return { changed: true, callbackCount: 1, redirectCount: 1 };
  };
  return {
    calls,
    create: () => ({
      commands: {
        addCallback: commands.addCallback ?? record("add"),
        removeCallback: commands.removeCallback ?? record("remove"),
      },
      connect: async () => {},
      shutdown: async () => {},
    }),
  };
}

describe("ops client add-callback / remove-callback", () => {
  test("登记回调：透传完整参数并连接资源", async () => {
    const factory = composition({});
    const context = createRecordingContext(env);
    await run(
      [
        "add-callback",
        "--client",
        "gds",
        "--callback",
        "https://gw.example.test/sso/callback",
        "--redirect",
        "https://app.example.test/*",
      ],
      factory.create,
      context,
    );
    expect(context.exitCode).toBeUndefined();
    expect(factory.calls).toEqual([
      {
        mode: "add",
        change: {
          clientCode: "gds",
          callback: "https://gw.example.test/sso/callback",
          redirect: "https://app.example.test/*",
        },
      },
    ]);
  });

  test("下线回调：路由到 removeCallback", async () => {
    const factory = composition({});
    const context = createRecordingContext(env);
    await run(
      [
        "remove-callback",
        "--client",
        "gds",
        "--callback",
        "https://gw.example.test/sso/callback",
        "--redirect",
        "https://app.example.test/*",
      ],
      factory.create,
      context,
    );
    expect(context.exitCode).toBeUndefined();
    expect(factory.calls.map(({ mode }) => mode)).toEqual(["remove"]);
  });

  test.each([
    [["add-callback", "--client", "gds", "--callback", "https://x.test/cb"]],
    [["add-callback", "--callback", "https://x.test/cb", "--redirect", "https://x.test/*"]],
    [["remove-callback", "--client", "gds", "--redirect", "https://x.test/*"]],
    [["unknown-callback", "--client", "gds", "--callback", "https://x.test/cb", "--redirect", "https://x.test/*"]],
    [[]],
  ])("参数不完整或子命令未知时退出码 2：%j", async (args) => {
    const factory = composition({});
    const context = createRecordingContext(env);
    await run(args, factory.create, context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines.join("\n")).not.toHaveLength(0);
  });

  test("删除最后一条回调被拒绝时退出码 2 并呈现原因", async () => {
    const factory = composition({
      removeCallback: async () => {
        throw new ClientCallbackUsageError("移除后 callbackEndpoints 或 validRedirectUrls 将为空");
      },
    });
    const context = createRecordingContext(env);
    await run(
      ["remove-callback", "--client", "gds", "--callback", "https://x.test/cb", "--redirect", "https://x.test/*"],
      factory.create,
      context,
    );
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines[0]).toContain("callbackEndpoints");
  });

  test("缓存驱逐失败退出码 1，不回显 Redis 键中的凭据", async () => {
    const factory = composition({
      addCallback: async () => {
        throw new Error("DEL client-cache:v1:secret:private-key failed");
      },
    });
    const context = createRecordingContext(env);
    await run(
      ["add-callback", "--client", "gds", "--callback", "https://x.test/cb", "--redirect", "https://x.test/*"],
      factory.create,
      context,
    );
    expect(context.exitCode).toBe(1);
    expect(context.stderrLines[0]).toContain("client callback command failed");
    expect(context.stderrLines.join("")).not.toContain("private-key");
  });

  test("未知选项退出码 2", async () => {
    const factory = composition({});
    const context = createRecordingContext(env);
    await run(
      ["add-callback", "--client", "gds", "--callback", "https://x.test/cb", "--redirect", "r", "--bogus"],
      factory.create,
      context,
    );
    expect(context.exitCode).toBe(2);
  });
});
