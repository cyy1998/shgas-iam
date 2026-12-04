export interface AccountRecoveryUser {
  id: number;
  username: string;
  name?: string | null;
  subjectIdentifier: string;
  mobile: string | null;
}

export type BoundRecoveryAccount = AccountRecoveryUser & { mobile: string };
