import {
  formatActivePositionOption,
  formatEmploymentOption,
  formatEmploymentOptionWithoutId,
} from "@admin/domain/employment-options";
import { searchEmployments } from "@admin/services/employment";
import { searchPositions } from "@admin/services/position";
import { EmploymentStatus, PositionStatus } from "@iam/contracts-core";
import { message } from "antd";

type SelectRequestParams = {
  keyWords?: string;
};

async function requestEmploymentOptionsWithFormatter(
  params: SelectRequestParams,
  formatter: typeof formatEmploymentOption,
) {
  const text = params.keyWords?.trim();
  if (!text) return [];
  try {
    const res = await searchEmployments({
      pageNum: 1,
      pageSize: 20,
      conditions: {
        fuzzyConditions: { text },
        exactConditions: { statuses: [EmploymentStatus.Enable] },
      },
    });
    return res.result.map(formatter);
  } catch {
    message.error("任职选项加载失败，请重试");
    return [];
  }
}

export function requestEmploymentOptions(params: SelectRequestParams) {
  return requestEmploymentOptionsWithFormatter(params, formatEmploymentOption);
}

export function requestEmploymentOptionsWithoutId(params: SelectRequestParams) {
  return requestEmploymentOptionsWithFormatter(params, formatEmploymentOptionWithoutId);
}

export function searchActivePositions(keyword?: string) {
  const text = keyword?.trim();
  return searchPositions({
    pageNum: 1,
    pageSize: 50,
    conditions: {
      fuzzyConditions: text ? { text } : {},
      exactConditions: { statuses: [PositionStatus.Enable] },
    },
  });
}

export async function requestActivePositionOptions({ keyWords }: SelectRequestParams) {
  try {
    const result = await searchActivePositions(keyWords);
    return result.result.map(formatActivePositionOption);
  } catch {
    message.error("岗位选项加载失败，请重试");
    return [];
  }
}
