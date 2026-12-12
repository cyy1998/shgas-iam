import { AuthErrorCode } from "@iam/contracts-auth";
import type { HumanVerificationAction } from "@sso/types/api";
import { HumanVerificationCancelled, ServiceError } from "./service-error";

type Operation<T> = (capToken?: string, imageCaptchaProof?: string) => Promise<T>;

type HumanVerificationOptions = {
  solveCap(action: HumanVerificationAction, signal?: AbortSignal): Promise<string>;
  promptImageCaptcha?: (ticket: string) => Promise<string | undefined>;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
};

export async function withHumanVerification<T>(
  action: HumanVerificationAction,
  operation: Operation<T>,
  options: HumanVerificationOptions,
): Promise<T> {
  const isCancelled = () => options.signal?.aborted || options.isCancelled?.();
  if (isCancelled()) throw new HumanVerificationCancelled();
  let ticket: string | undefined;
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== AuthErrorCode.HumanVerificationRequired) {
      throw error;
    }
    ticket = error.imageCaptchaTicket;
  }

  let capToken: string;
  if (isCancelled()) throw new HumanVerificationCancelled();
  try {
    capToken = await options.solveCap(action, options.signal);
  } catch {
    if (isCancelled()) throw new HumanVerificationCancelled();
    if (ticket && options.promptImageCaptcha) {
      const proof = await options.promptImageCaptcha(ticket);
      if (!proof || isCancelled()) throw new HumanVerificationCancelled();
      return await operation(undefined, proof);
    }
    throw new ServiceError("安全校验失败，请重试", AuthErrorCode.HumanVerificationRequired);
  }
  if (isCancelled()) throw new HumanVerificationCancelled();
  return await operation(capToken);
}
