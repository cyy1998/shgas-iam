import type { ReactNode } from "react";
import { SsoContext } from "./sso-context";
import { useSsoModel } from "./sso-model";

export function SsoProvider({ children }: { children: ReactNode }) {
  const model = useSsoModel();
  return <SsoContext value={model}>{children}</SsoContext>;
}
