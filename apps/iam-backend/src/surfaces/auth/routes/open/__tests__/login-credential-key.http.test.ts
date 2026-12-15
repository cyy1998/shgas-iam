import { expect, test } from "bun:test";
import { createOpenTestApp } from "./open-http.fixture";

test("anonymous key discovery returns only the active public descriptor without caching", async () => {
  const response = await createOpenTestApp().request("/auth/login-credential-key");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({
    code: 200,
    message: "success",
    data: {
      kid: "current",
      alg: "SM2-SM4-CBC",
      publicKey:
        "04112ddd8854e8262db2520bba112535844884c03348a45fcf4ee0f9a967979be52bd46caf43be697ae557ed2e4fa5b4dca8d2dbfa08c0f2f710c0f61591bb17dc",
    },
  });
});

test("OpenAPI documents the public key fields in the success envelope", async () => {
  const response = await createOpenTestApp().request("/auth/doc");
  expect(response.status).toBe(200);
  const document = await response.json();
  const operation = document.paths["/auth/login-credential-key"].get;
  const schema = operation.responses["200"].content["application/json"].schema;
  expect(schema.properties.data).toEqual({ $ref: "#/components/schemas/LoginCredentialKey" });
  const key = document.components.schemas.LoginCredentialKey;
  expect(Object.keys(key.properties).sort()).toEqual(["alg", "kid", "publicKey"]);
  expect(key.required.toSorted()).toEqual(["alg", "kid", "publicKey"]);
});
