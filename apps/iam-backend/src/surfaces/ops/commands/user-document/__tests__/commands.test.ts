import { describe, expect, test } from "bun:test";
import { parseUserDocumentRepairArgs } from "../user-document-repair";

describe("user-document commands", () => {
  test.each(
    [
      ["--retry-user-id", "1"],
      ["--retry-version", "1"],
      ["--retry-user-id", "0", "--retry-version", "1"],
      ["--retry-user-id", "1", "--retry-version", "01"],
      ["--retry-user-id", "1", "--retry-version", "1", "--subject-access-only"],
      ["--force", "--subject-access-only"],
      ["--force", "--retry-user-id", "1", "--retry-version", "1"],
    ].map((argv) => ({ argv })),
  )("rejects removed repair flags %j before creating resources", ({ argv }) => {
    expect(() => parseUserDocumentRepairArgs(argv)).toThrow();
  });
});
