export interface LoginWithMobileInput {
  phoneNumber: string;
  code: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface MobileLoginUser {
  id: number;
  subjectIdentifier: string;
  name?: string | null;
}
