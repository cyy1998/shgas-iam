import { CustomError } from "@backend/platform/runtime/errors";
import { CommonErrorCode } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE, UNAUTHORIZED } from "@iam/contracts-core/http";
import { isSubjectAccessUnavailableError, SUBJECT_ACCESS_DISABLED } from "@iam/contracts-core/subject-access";
import type { Context } from "hono";
import { setCookie } from "hono/cookie";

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
    super("账号访问状态暂时不可用", {
      code: CommonErrorCode.SubjectAccessUnavailable,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = "SubjectAccessUnavailableHttpError";
    if (retryAfterSeconds !== undefined && (!Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds <= 0)) {
      throw new RangeError("Subject Access retryAfterSeconds must be a positive safe integer");
    }
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SubjectAccessHttpRunOptions {
  readonly clearCookiesOnInvalidSession?: readonly string[];
  readonly retryAfterSeconds?: number;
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
        for (const cookieName of new Set(options.clearCookiesOnInvalidSession ?? [])) {
          if (!isCookieName(cookieName)) continue;
          setCookie(context, cookieName, "", {
            expires: new Date(0),
            maxAge: 0,
            httpOnly: true,
            sameSite: "Lax",
            path: "/",
          });
        }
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

  return { run };
}

function isCookieName(value: string) {
  return /^[!#$%&'*+\-.^\w`|~]+$/u.test(value);
}
