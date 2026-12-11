import { AuthzUnauthorizedError, CustomError } from "@backend/platform/runtime/errors";
import { CommonErrorCode } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE, UNAUTHORIZED } from "@iam/contracts-core/http";
import { isSubjectAccessUnavailableError, SUBJECT_ACCESS_DISABLED } from "@iam/contracts-core/subject-access";
import type { Context } from "hono";
import { isPositiveRetryAfterSeconds, SUBJECT_ACCESS_UNAVAILABLE_MESSAGE } from "./error-presentation";
import { mapRetryableUnavailableError } from "./retryable-unavailable";
import { expireSessionCookies } from "./session-cookie";

export class SubjectAccessSessionInvalidHttpError extends CustomError {
  constructor() {
    super("会话已失效", {
      code: CommonErrorCode.SessionInvalid,
      httpStatus: UNAUTHORIZED,
    });
    this.name = "SubjectAccessSessionInvalidHttpError";
  }
}

export class SubjectAccessUnavailableHttpError extends CustomError {
  public readonly retryAfterSeconds?: number;

  constructor(retryAfterSeconds?: number) {
    super(SUBJECT_ACCESS_UNAVAILABLE_MESSAGE, {
      code: CommonErrorCode.SubjectAccessUnavailable,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = "SubjectAccessUnavailableHttpError";
    if (retryAfterSeconds !== undefined && !isPositiveRetryAfterSeconds(retryAfterSeconds)) {
      throw new RangeError("Subject Access retryAfterSeconds must be a positive safe integer");
    }
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SubjectAccessHttpRunOptions {
  readonly clearCookiesOnInvalidSession?: readonly string[];
  readonly cookieSecure?: boolean;
  readonly retryAfterSeconds?: number;
}

export interface PublicSessionHttpRunOptions {
  readonly sourceCookies: readonly string[];
  readonly cookieSecure?: boolean;
  readonly retryAfterSeconds: number;
  readonly shouldPreserveCookie: (error: AuthzUnauthorizedError) => boolean;
}

export function createSubjectAccessHttpAdapter() {
  async function run<T>(
    context: Context,
    options: SubjectAccessHttpRunOptions,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof SubjectAccessSessionInvalidHttpError ||
        (error instanceof Error && "code" in error && error.code === SUBJECT_ACCESS_DISABLED)
      ) {
        expireSessionCookies(context, [...new Set(options.clearCookiesOnInvalidSession)].filter(isCookieName), {
          secure: options.cookieSecure,
        });
        throw error instanceof SubjectAccessSessionInvalidHttpError
          ? error
          : new SubjectAccessSessionInvalidHttpError();
      }
      if (isSubjectAccessUnavailableError(error)) {
        throw new SubjectAccessUnavailableHttpError(options.retryAfterSeconds);
      }
      throw error;
    }
  }

  async function runPublicSession<T>(
    context: Context,
    options: PublicSessionHttpRunOptions,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run(
        context,
        {
          clearCookiesOnInvalidSession: options.sourceCookies,
          cookieSecure: options.cookieSecure,
          retryAfterSeconds: options.retryAfterSeconds,
        },
        operation,
      );
    } catch (error) {
      if (
        error instanceof AuthzUnauthorizedError &&
        options.sourceCookies.length > 0 &&
        !options.shouldPreserveCookie(error)
      ) {
        expireSessionCookies(context, options.sourceCookies, { secure: options.cookieSecure });
      }
      throw mapRetryableUnavailableError(error, { retryAfterSeconds: options.retryAfterSeconds });
    }
  }

  return { run, runPublicSession };
}

function isCookieName(value: string) {
  return /^[!#$%&'*+\-.^\w`|~]+$/u.test(value);
}
