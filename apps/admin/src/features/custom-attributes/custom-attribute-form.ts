import type { CustomAttributeDefinition, CustomAttributePatch } from "@iam/contracts-core/custom-attributes";

export function getCustomAttributeFormPatch(
  form: { isFieldTouched: (name: ["customAttributes", string]) => boolean },
  definitions: readonly CustomAttributeDefinition[],
  values?: CustomAttributePatch,
): CustomAttributePatch | undefined {
  const patch = Object.fromEntries(
    definitions
      .filter(({ enabled, code }) => enabled && form.isFieldTouched(["customAttributes", code]))
      .map(({ code }) => {
        const value = values?.[code];
        if (Array.isArray(value)) {
          const items = value.filter((item) => item.trim() !== "");
          return [code, items.length > 0 ? items : null];
        }
        return [code, value === undefined || value === "" ? null : value];
      }),
  );
  return Object.keys(patch).length > 0 ? patch : undefined;
}
