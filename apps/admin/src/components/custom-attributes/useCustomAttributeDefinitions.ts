import { listCustomAttributeDefinitions } from "@admin/services/custom-attribute";
import type { CustomAttributeDefinition, CustomAttributeEntityType } from "@iam/contracts-core/custom-attributes";
import { useCallback, useEffect, useRef, useState } from "react";

type State =
  | { status: "loading" }
  | { status: "error"; message?: string }
  | {
      status: "ready";
      definitions: CustomAttributeDefinition[];
    };

export function useCustomAttributeDefinitions(entityType: CustomAttributeEntityType, open: boolean) {
  const [state, setState] = useState<State>({ status: "loading" });
  const requestIdRef = useRef(0);

  const load = useCallback(() => {
    const requestId = ++requestIdRef.current;
    setState({ status: "loading" });
    if (!open) return;
    void listCustomAttributeDefinitions(entityType).then(
      (definitions) => {
        if (requestId === requestIdRef.current) setState({ status: "ready", definitions });
      },
      (err: unknown) => {
        if (requestId === requestIdRef.current) {
          setState({ status: "error", message: err instanceof Error ? err.message : undefined });
        }
      },
    );
  }, [entityType, open]);

  useEffect(() => {
    load();
    return () => {
      requestIdRef.current += 1;
    };
  }, [load]);

  return { state, reload: load };
}
