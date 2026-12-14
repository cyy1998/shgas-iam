import { createAdminAccess } from "@admin/domain/access";
import { createContext, useContext } from "react";

export const AdminAccessContext = createContext(createAdminAccess({}));

export function useAccess() {
  return useContext(AdminAccessContext);
}
