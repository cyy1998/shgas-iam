import { expect, test } from "bun:test";
import {
  CustomAttributeCodeSchema,
  CustomAttributePatchSchema,
  PublishedCustomAttributesSchema,
} from "@iam/contracts-core/custom-attributes";

test("accepts the maximum code length and rejects codes outside the wire alphabet", () => {
  const code = `a${"0".repeat(62)}_`;
  expect(CustomAttributeCodeSchema.parse(code)).toBe(code);
  for (const invalid of [`${code}a`, "0start", "UpperCase", "has-dash", "__proto__"]) {
    expect(CustomAttributeCodeSchema.safeParse(invalid).success).toBe(false);
  }
});

test("accepts explicit clears on writes and omits empty published attributes", () => {
  const values = { office: "", remote: false, floor: 0, tags: [] };
  expect(CustomAttributePatchSchema.parse({ ...values, retired: null })).toEqual({ ...values, retired: null });
  expect(PublishedCustomAttributesSchema.parse(values)).toEqual(values);
  expect(PublishedCustomAttributesSchema.parse(undefined)).toBeUndefined();
  expect(PublishedCustomAttributesSchema.safeParse({}).success).toBe(false);
  expect(PublishedCustomAttributesSchema.safeParse({ retired: null }).success).toBe(false);
});

test.each([["invalid\0text"], ["\uD800"], [["invalid\0entry"]]])("rejects invalid attribute text %j", (value) => {
  expect(CustomAttributePatchSchema.safeParse({ attr: value }).success).toBe(false);
});
