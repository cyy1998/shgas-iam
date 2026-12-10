import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  listOrganizationResponsibilityTypes,
  type OrganizationResponsibilityTypeView,
} from "@admin/services/organization-responsibility";
import { useCallback, useEffect, useState } from "react";

export function useOrganizationResponsibilityTypes() {
  const [types, setTypes] = useState<OrganizationResponsibilityTypeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requests = useRequestSequence();

  const reload = useCallback(async () => {
    const request = requests.start();
    setLoading(true);
    setError(null);
    try {
      const result = await listOrganizationResponsibilityTypes();
      if (request.isCurrent()) setTypes(result);
    } catch (error) {
      if (request.isCurrent()) {
        setTypes([]);
        setError(error instanceof Error ? error.message : "加载责任类型目录失败");
      }
    } finally {
      if (request.isCurrent()) setLoading(false);
    }
  }, [requests]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { types, loading, error, reload };
}
