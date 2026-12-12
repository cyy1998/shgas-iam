import { ClientDelegationResolutionUnavailableError } from "../resolve";

const context = { orgCode: "ORG", clientId: 1, usernameCount: 2 };

// @ts-expect-error A persistence failure requires the original read error.
new ClientDelegationResolutionUnavailableError({ failureCategory: "persistence-failure", context });
