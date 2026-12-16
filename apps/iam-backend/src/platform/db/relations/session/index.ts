import type { RelationsConfig, RelationsHelper } from "../types";

export function sessionRelations(r: RelationsHelper) {
  return {
    userSessions: {
      user: r.one.users({ from: r.userSessions.userId, to: r.users.id, optional: false }),
      clientSessions: r.many.clientSessions(),
      refreshTokenFamilies: r.many.refreshTokenFamilies(),
      accessTokens: r.many.accessTokens(),
      authorizationCodes: r.many.authorizationCodes(),
    },
    clientSessions: {
      userSession: r.one.userSessions({
        from: r.clientSessions.userSessionId,
        to: r.userSessions.id,
        optional: false,
      }),
      user: r.one.users({ from: r.clientSessions.userId, to: r.users.id, optional: false }),
      oidcClientSessionIssuers: r.many.oidcClientSessionIssuers(),
      client: r.one.clients({ from: r.clientSessions.clientCode, to: r.clients.clientCode }),
      refreshTokenFamilies: r.many.refreshTokenFamilies(),
      accessTokens: r.many.accessTokens(),
      authorizationCodes: r.many.authorizationCodes(),
    },
    oidcClientSessionIssuers: {
      clientSession: r.one.clientSessions({
        from: r.oidcClientSessionIssuers.clientSessionId,
        to: r.clientSessions.id,
        optional: false,
      }),
    },
    oidcBackchannelLogoutDeliveries: {},
    refreshTokenFamilies: {
      userSession: r.one.userSessions({
        from: r.refreshTokenFamilies.userSessionId,
        to: r.userSessions.id,
        optional: false,
      }),
      clientSession: r.one.clientSessions({
        from: r.refreshTokenFamilies.clientSessionId,
        to: r.clientSessions.id,
        optional: false,
      }),
      refreshTokens: r.many.refreshTokens(),
      accessTokens: r.many.accessTokens(),
      authorizationCodes: r.many.authorizationCodes(),
    },
    refreshTokens: {
      family: r.one.refreshTokenFamilies({
        from: r.refreshTokens.familyId,
        to: r.refreshTokenFamilies.id,
        optional: false,
      }),
    },
    accessTokens: {
      userSession: r.one.userSessions({
        from: r.accessTokens.userSessionId,
        to: r.userSessions.id,
        optional: false,
      }),
      clientSession: r.one.clientSessions({
        from: r.accessTokens.clientSessionId,
        to: r.clientSessions.id,
        optional: false,
      }),
      refreshFamily: r.one.refreshTokenFamilies({
        from: r.accessTokens.refreshFamilyId,
        to: r.refreshTokenFamilies.id,
      }),
    },
    authorizationCodes: {
      userSession: r.one.userSessions({
        from: r.authorizationCodes.userSessionId,
        to: r.userSessions.id,
        optional: false,
      }),
      clientSession: r.one.clientSessions({
        from: r.authorizationCodes.clientSessionId,
        to: r.clientSessions.id,
        optional: false,
      }),
      issuedRefreshFamily: r.one.refreshTokenFamilies({
        from: r.authorizationCodes.issuedRefreshFamilyId,
        to: r.refreshTokenFamilies.id,
      }),
    },
    loginFailureEvents: {
      user: r.one.users({ from: r.loginFailureEvents.userId, to: r.users.id, optional: false }),
    },
    loginRestrictions: {
      user: r.one.users({ from: r.loginRestrictions.userId, to: r.users.id, optional: false }),
    },
  } satisfies RelationsConfig;
}
