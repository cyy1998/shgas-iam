import { type ClientOptionSource, formatClientOptions, formatPositionOption } from "@admin/domain/role-assignment";
import { searchActivePositions } from "@admin/features/employment/employment-select-options";
import { searchClients } from "@admin/services/client";

type SelectRequestParams = {
  keyWords?: string;
};

export async function requestClientOptions({ keyWords }: SelectRequestParams, selectedClient?: ClientOptionSource) {
  const text = keyWords?.trim();
  const res = await searchClients({
    pageNum: 1,
    pageSize: 20,
    conditions: {
      fuzzyConditions: text ? { text } : {},
      exactConditions: {},
    },
  });
  return formatClientOptions(res.result, selectedClient);
}

export async function requestPositionOptions({ keyWords }: SelectRequestParams) {
  const res = await searchActivePositions(keyWords);
  return res.result.map(formatPositionOption);
}
