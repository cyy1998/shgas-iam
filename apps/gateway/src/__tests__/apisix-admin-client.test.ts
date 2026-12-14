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

  it("unwraps APISIX list responses and derives missing IDs from keys", async () => {
    const client = new ApisixAdminClient({
      adminUrl: "http://127.0.0.1:9180/apisix/admin",
      adminKey: "secret-key",
      fetch: async () =>
        Response.json({
          total: 1,
          list: [{ key: "/apisix/routes/route-a", value: { uri: "/a/*" } }],
        }),
    });

    const routes = await client.list(getDefinition("routes"));
    expect(routes).toEqual([
      {
        id: "route-a",
        uri: "/a/*",
      },
    ]);
  });
});
