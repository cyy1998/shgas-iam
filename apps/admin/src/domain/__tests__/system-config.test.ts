import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode, SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { expect, it } from "vitest";
import {
  affectedConfigFields,
  classifySystemConfigUpdateError,
  configChanges,
  transitionConfigForm,
  validateConfigUpdate,
} from "../system-config";

const section = {
  sectionKey: "purveyor_registration",
  value: SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
  defaultValue: SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
  version: 7,
  updateTime: null,
} as const;

it("distinguishes SMS template changes from other registration edits", () => {
  expect(configChanges(section, undefined)).toEqual({ dirty: false, smsTemplateEdited: false });
  expect(configChanges(section, section.value)).toEqual({ dirty: false, smsTemplateEdited: false });
  expect(configChanges(section, { ...section.value, defaultPositionCode: "other" })).toEqual({
    dirty: true,
    smsTemplateEdited: false,
  });
  for (const key of ["welcomeSignName", "portalUrl"]) {
    expect(configChanges(section, { ...section.value, [key]: "new" })).toEqual({
      dirty: true,
      smsTemplateEdited: true,
    });
  }
});

it("validates and normalizes the submitted values against the loaded version", () => {
  const value = { ...section.value, welcomeSignName: "  new  " };
  expect(validateConfigUpdate(section, value)).toEqual({
    success: true,
    data: { sectionKey: "purveyor_registration", expectedVersion: 7, value: { ...value, welcomeSignName: "new" } },
  });
  const result = validateConfigUpdate(section, { ...value, welcomeSignName: " " });
  expect(result).toEqual({ success: false, errors: new Map([["welcomeSignName", ["请输入此项"]]]) });
});

it("groups all SMS limit errors on the daily field and clears them when either limit changes", () => {
  const value = SYSTEM_CONFIG_DEFAULTS.sms_challenge;
  const result = validateConfigUpdate(
    { ...section, sectionKey: "sms_challenge", value, defaultValue: value },
    { ...value, dailyLimit: 0 },
  );
  expect(result).toEqual({
    success: false,
    errors: new Map([["dailyLimit", ["请输入不小于 1 的整数", "每日上限不能低于每小时上限"]]]),
  });
  expect(affectedConfigFields("sms_challenge", { hourlyLimit: 1 })).toEqual(new Set(["hourlyLimit", "dailyLimit"]));
  expect(affectedConfigFields("sms_challenge", { dailyLimit: 1 })).toEqual(new Set(["dailyLimit"]));
});

const editing = { section, revision: 0, status: { kind: "editing" } } as const;

it("reconciles the saved section even if the version is unchanged", () => {
  const saving = transitionConfigForm(editing, "save");
  const refreshed = transitionConfigForm(saving, { reconciled: section });
  expect(refreshed).toEqual({ ...editing, revision: 1 });
});

it.each(["conflict", "unconfirmed"] as const)("blocks another save through a failed %s reload", (reason) => {
  const saving = transitionConfigForm(editing, "save");
  expect(saving.status).toEqual({ kind: "saving" });
  const recovery = transitionConfigForm(saving, reason);
  expect(recovery.status).toEqual({ kind: "recovery", reason });
  expect(transitionConfigForm(recovery, "save")).toEqual(recovery);
  const reloading = transitionConfigForm(recovery, "reload");
  expect(reloading.status).toEqual({ kind: "reloading", reason });
  expect(transitionConfigForm(reloading, "reload-failed")).toEqual(recovery);
  const latest = { ...section, version: 8 };
  expect(transitionConfigForm(reloading, { reconciled: latest })).toEqual({
    ...editing,
    section: latest,
    revision: 1,
  });
});

it("prioritizes known service codes and allows correcting rejected edits", () => {
  expect(
    classifySystemConfigUpdateError({ serviceCode: DirectoryErrorCode.SystemConfigVersionConflict, httpStatus: 409 }),
  ).toBe("conflict");
  expect(classifySystemConfigUpdateError({ serviceCode: CommonErrorCode.BadRequest })).toBe("position-unavailable");
  expect(classifySystemConfigUpdateError({ httpStatus: 403 })).toBe("rejected");
  expect(classifySystemConfigUpdateError({ httpStatus: 500 })).toBe("unconfirmed");
  expect(classifySystemConfigUpdateError(undefined)).toBe("unconfirmed");
  expect(transitionConfigForm(transitionConfigForm(editing, "save"), "rejected")).toEqual(editing);
});
