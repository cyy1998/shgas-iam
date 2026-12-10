import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { listCustomAttributeDefinitions } from "@admin/services/custom-attribute";
import type { CustomAttributeDefinition, CustomAttributeEntityType } from "@iam/contracts-core/custom-attributes";
import { useCallback, useEffect, useState } from "react";

type State =
  | { status: "loading" }
  | { status: "error"; message?: string }
  | {
      status: "ready";
      definitions: CustomAttributeDefinition[];
    };

export function useCustomAttributeDefinitions(entityType: CustomAttributeEntityType, open: boolean) {
  const [state, setState] = useState<State>({ status: "loading" });
  const requests = useRequestSequence();

  const load = useCallback(() => {
    const request = requests.start();
    setState({ status: "loading" });
    if (!open) return;
    void listCustomAttributeDefinitions(entityType).then(
      (definitions) => {
        if (request.isCurrent()) setState({ status: "ready", definitions });
      },
      (err: unknown) => {
        if (request.isCurrent()) {
          setState({ status: "error", message: err instanceof Error ? err.message : undefined });
        }
      },
    );
  }, [entityType, open, requests]);

  useEffect(() => {
    load();
    return requests.invalidate;
  }, [load, requests]);

  return { state, reload: load };
}
