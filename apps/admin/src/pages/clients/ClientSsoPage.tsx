import { useParams } from "react-router";
import { ClientSsoSettings } from "./components/ClientSsoSettings";
import { useClientSectionDraft } from "./hooks/useClientSectionDraft";

export default function ClientSsoPage() {
  const { clientCode = "" } = useParams<{ clientCode: string }>();
  const { setDirty, setSecretPending, discardRevision } = useClientSectionDraft();

  return (
    <ClientSsoSettings
      key={`${clientCode}:${discardRevision}`}
      clientCode={clientCode}
      onDirtyChange={setDirty}
      onSecretPendingChange={setSecretPending}
    />
  );
}
