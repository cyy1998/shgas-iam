import { expect, spyOn, test } from "bun:test";
import process from "node:process";
import Redis from "ioredis";
import * as postgres from "postgres";
import { resetApiRedisTestDatabase } from "../support/fixture-lifecycle";
import { createOidcRpFixture } from "./oidc-rp.fixture";

test.each(["normal teardown", "second listener fails to bind"])(
  "OIDC RP closes acquired resources in dependency order when %s",
  async (scenario) => {
    const bindFailure = new Error("Injected second listener bind failure");
    const listening: string[] = [];
    const closed: string[] = [];
    const redisOwners = new WeakMap<Redis, string>();
    let resetting = false;
    const listen = Bun.serve;
    const connect = Redis.prototype.connect;
    const disconnect = Redis.prototype.disconnect;
    const openPostgres = postgres.default;
    const http = spyOn(Bun, "serve").mockImplementation((options) => {
      if (scenario === "second listener fails to bind" && listening.length === 1) throw bindFailure;
      const server = listen(options);
      listening.push(server.url.origin);
      const stop = server.stop.bind(server);
      server.stop = async (closeActiveConnections) => {
        await stop(closeActiveConnections);
        closed.push(server.url.origin);
      };
      return server;
    });
    const redisConnect = spyOn(Redis.prototype, "connect").mockImplementation(function (this: Redis, callback) {
      // The fixture connects before binding HTTP, and the runtime starts with the bound origins.
      if (!resetting && !redisOwners.has(this))
        redisOwners.set(this, listening.length === 0 ? "fixture Redis" : "runtime Redis");
      return connect.call(this, callback);
    });
    const redisDisconnect = spyOn(Redis.prototype, "disconnect").mockImplementation(function (this: Redis, reconnect) {
      disconnect.call(this, reconnect);
      const owner = redisOwners.get(this);
      if (owner) closed.push(owner);
    });
    const pg = spyOn(postgres, "default").mockImplementation(
      new Proxy(openPostgres, {
        apply(target, receiver, args) {
          const sql: ReturnType<typeof openPostgres> = Reflect.apply(target, receiver, args);
          if (args[0] === process.env.IAM_TEST_POSTGRES_URL) return sql;
          const owner = listening.length === 0 ? "fixture PostgreSQL" : "runtime PostgreSQL";
          const end = sql.end.bind(sql);
          sql.end = async (settings) => {
            await end(settings);
            closed.push(owner);
          };
          return sql;
        },
      }),
    );
    try {
      if (scenario === "second listener fails to bind") {
        let failure: unknown;
        try {
          await createOidcRpFixture("https://rp.example/callback");
        } catch (error) {
          failure = error;
        }
        expect(failure).toBe(bindFailure);
        expect(listening).toHaveLength(1);
        expect(closed).toEqual([...listening, "fixture Redis", "fixture PostgreSQL"]);
        return;
      }
      const { origins } = await createOidcRpFixture("https://rp.example/callback");
      for (const origin of Object.values(origins)) {
        const ready = await fetch(`${origin}/ready`);
        expect(ready.status).toBe(200);
        await ready.text();
      }
      resetting = true;
      await resetApiRedisTestDatabase();
      expect(closed.slice(0, 2).sort()).toEqual([origins.external, origins.internal].sort());
      expect(closed.slice(2, 6)).toEqual([
        "runtime Redis",
        "runtime PostgreSQL",
        "runtime Redis",
        "runtime PostgreSQL",
      ]);
      expect(closed.slice(6)).toEqual(["fixture Redis", "fixture PostgreSQL"]);
    } finally {
      http.mockRestore();
      redisConnect.mockRestore();
      redisDisconnect.mockRestore();
      pg.mockRestore();
      await resetApiRedisTestDatabase();
    }
  },
);
