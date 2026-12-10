import {
  listOrganizationResponsibilityTypes,
  type OrganizationResponsibilityTypeView,
} from "@admin/services/organization-responsibility";
import { useCallback, useEffect, useRef, useState } from "react";

export function useOrganizationResponsibilityTypes() {
  const [types, setTypes] = useState<OrganizationResponsibilityTypeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const reload = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await listOrganizationResponsibilityTypes();
      if (requestId === requestIdRef.current) setTypes(result);
    } catch (error) {
      if (requestId === requestIdRef.current) {
        setTypes([]);
        setError(error instanceof Error ? error.message : "加载责任类型目录失败");
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      requestIdRef.current += 1;
    };
  }, [reload]);

  return { types, loading, error, reload };
}
