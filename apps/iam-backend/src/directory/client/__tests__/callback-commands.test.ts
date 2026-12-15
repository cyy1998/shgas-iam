import { expect, test } from "bun:test";
import { ClientCallbackUsageError, parseClientCallbackChange } from "../callback-commands";

const change = {
  clientCode: "gds",
  callback: "https://GATEWAY.example.test:443",
  redirect: " https://app.example.test/* ",
};

test("回调增删使用同一份规范化地址和重定向模式", () => {
  expect(parseClientCallbackChange(change)).toEqual({
    clientCode: "gds",
    callback: "https://gateway.example.test/",
    redirect: "https://app.example.test/*",
  });
});

test("在连接维护资源之前拒绝非法回调、重定向和客户端编码", () => {
  for (const invalid of [
    { clientCode: "" },
    { callback: "https://user:token@example.test/" },
    { callback: "https://example.test/#" },
    { callback: "https://example.test/*" },
    { callback: "ftp://example.test/" },
    { redirect: "*" },
    { redirect: " " },
  ]) {
    expect(() => parseClientCallbackChange({ ...change, ...invalid })).toThrow(ClientCallbackUsageError);
  }
});
