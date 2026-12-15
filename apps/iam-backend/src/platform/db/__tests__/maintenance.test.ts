import { describe, expect, test } from "bun:test";
import { maintenanceUrl } from "../maintenance";

describe("maintenanceUrl", () => {
  test("strips application_name and statement_timeout while preserving multi-host PostgreSQL URIs", () => {
    expect(
      maintenanceUrl(
        "postgresql://iam:p%40ss@pg-1.internal:5432,pg-2.internal:5433/iam_db?application_name=old&sslmode=require&statement_timeout=5000#frag",
      ),
    ).toBe("postgresql://iam:p%40ss@pg-1.internal:5432,pg-2.internal:5433/iam_db?sslmode=require#frag");
  });

  test("drops trailing question mark when only maintenance parameters were present", () => {
    expect(maintenanceUrl("postgresql://iam:pw@pg-1:5432,pg-2:5432/iam?application_name=a&statement_timeout=10")).toBe(
      "postgresql://iam:pw@pg-1:5432,pg-2:5432/iam",
    );
  });

  test("leaves URIs without query parameters unchanged", () => {
    const uri = "postgresql://iam:pw@pg-1:5432,pg-2:5433/iam";
    expect(maintenanceUrl(uri)).toBe(uri);
  });
});
