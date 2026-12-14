import { describe, expect, it } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { ApisixAdminClient, type FetchLike } from "../adapters/apisix/apisix-admin-client";
import { getDefinition } from "../domain/resources";

describe("apisix admin client", () => {
  it("supports fetch injection, API key header, and URL joining", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Response.json({ key: "/apisix/routes/route-a", value: { id: "route-a" } });
    };
    const client = new ApisixAdminClient({
      adminUrl: "http://127.0.0.1:9180/apisix/admin/",
      adminKey: "secret-key",
      fetch: fetchImpl,
    });

    await client.upsert("routes", "route-a", { id: "route-a" });

    const firstCall = calls.at(0);
    expect(firstCall).toBeDefined();
    if (!firstCall) throw new Error("expected APISIX request");
    expect(firstCall.url).toBe("http://127.0.0.1:9180/apisix/admin/routes/route-a");
    expect(firstCall.init.method).toBe("PUT");
    expect((firstCall.init.headers as Record<string, string>)["X-API-KEY"]).toBe("secret-key");
  });

  it("throws on non-2xx responses", async () => {
    const client = new ApisixAdminClient({
      adminUrl: "http://127.0.0.1:9180/apisix/admin",
      adminKey: "secret-key",
      fetch: async () => new Response("denied", { status: 403 }),
    });

    expect(await captureRejection(client.delete("routes", "route-a"))).toMatchObject({
      operation: "write",
      effect: "rejected",
      message: "APISIX rejected a configuration write",
    });
  });

  it("retains the cause of transport failures on the remote port", async () => {
    const cause = new Error("connection interrupted");
    const client = new ApisixAdminClient({
      adminUrl: "http://apisix.invalid/apisix/admin",
      fetch: async () => {
        throw cause;
      },
    });
    expect(await captureRejection(client.read())).toMatchObject({ operation: "read", reason: "unavailable", cause });
    expect(await captureRejection(client.upsert("routes", "route-a", {}))).toMatchObject({
      operation: "write",
      effect: "unknown",
      cause,
    });
  });

  it("counts unreadable records across pages and keeps only scope labels", async () => {
    const client = new ApisixAdminClient({
      adminUrl: "http://apisix.invalid/apisix/admin",
      pageSize: 10,
      fetch: async (url) => {
        const first = new URL(String(url)).searchParams.get("page") === "1";
        const list = first
          ? Array.from({ length: 10 }, (_, n) => ({
              key: `/apisix/consumers/user${n}`,
              value: n === 0 ? null : { username: `user${n}` },
            }))
          : [
              {
                key: "/apisix/consumers/legacy",
                value: {
                  username: "legacy",
                  id: "private",
                  labels: { env: "test", app: 1, extra: "private" },
                  secret: "private",
                },
              },
            ];
        return Response.json({ total: 11, list });
      },
    });
    const result = await client.list(getDefinition("consumers"));
    expect(result.resources).toHaveLength(9);
    expect(result.invalidItems).toEqual([
      { kind: "consumers", id: "user0" },
      { kind: "consumers", id: "legacy", labels: { env: "test" } },
    ]);
  });

  it("unwraps APISIX list responses across custom etcd prefixes and rejects malformed keys", async () => {
    const client = new ApisixAdminClient({
      adminUrl: "http://127.0.0.1:9180/apisix/admin",
      adminKey: "secret-key",
      fetch: async () =>
        Response.json({
          total: 1,
          list: [{ key: "/custom-apisix/routes/route-a", value: { uri: "/a/*" } }],
        }),
    });

    const { resources, invalidItems } = await client.list(getDefinition("routes"));
    expect(invalidItems).toEqual([]);
    expect(resources).toEqual([
      {
        id: "route-a",
        uri: "/a/*",
      },
    ]);

    for (const badKey of ["routes/route-a", "/apisix/routes/nested/id", "/apisix/routes/"]) {
      const broken = new ApisixAdminClient({
        adminUrl: "http://127.0.0.1:9180/apisix/admin",
        fetch: async () => Response.json({ total: 1, list: [{ key: badKey, value: { uri: "/a/*" } }] }),
      });
      expect(await captureRejection(broken.list(getDefinition("routes")))).toMatchObject({
        operation: "read",
        reason: "invalid",
      });
    }
  });
});
