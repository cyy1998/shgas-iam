export interface LoginWithPasswordInput {
  username: string;
  password: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface PasswordLoginUser {
  id: number;
  subjectIdentifier: string;
  username: string;
  name?: string | null;
}
