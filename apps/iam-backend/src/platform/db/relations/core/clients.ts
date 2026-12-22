import type { RelationsConfig, RelationsHelper } from "../types";

export function clientsRelations(r: RelationsHelper) {
  return {
    clientSsoSecrets: { client: r.one.clients({ from: r.clientSsoSecrets.clientCode, to: r.clients.clientCode }) },
    clients: {
      ssoSecrets: r.many.clientSsoSecrets(),
      clientSessions: r.many.clientSessions(),
      roles: r.many.roles({
        from: r.clients.id,
        to: r.roles.clientId,
      }),
    },
  } satisfies RelationsConfig;
}
