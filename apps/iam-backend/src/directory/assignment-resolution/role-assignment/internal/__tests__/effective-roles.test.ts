import { expect, test } from "bun:test";
import { groupEffectiveRoles } from "../effective-roles";

test("keeps empty requested employments and orders effective roles by code then id", () => {
  expect(
    groupEffectiveRoles(
      [2, 1],
      [
        { employmentId: 1, id: 3, roleCode: "write" },
        { employmentId: 1, id: 2, roleCode: "read" },
        { employmentId: 1, id: 1, roleCode: "read" },
        { employmentId: 3, id: 4, roleCode: "other" },
      ],
    ),
  ).toEqual(
    new Map([
      [2, []],
      [
        1,
        [
          { id: 1, roleCode: "read" },
          { id: 2, roleCode: "read" },
          { id: 3, roleCode: "write" },
        ],
      ],
    ]),
  );
});
