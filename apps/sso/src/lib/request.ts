import { AuthErrorCode, CONTINUATION_HANDLE_REGEX, IMAGE_CAPTCHA_TICKET_HEADER } from "@iam/contracts-auth";
import { CommonErrorCode, splitFirstPartySsoNavigation } from "@iam/contracts-core";
import { type ApiEnvelope, UNAUTHORIZED } from "@iam/contracts-core/http";
import { API_PREFIX, SSO_AUTHORIZE_URL, SSO_CLIENT_CODE } from "@sso/constants/config";
import { replaceBrowserLocation, replacePortalLocation } from "@sso/utils/navigation";
import { currentSearchParams } from "@sso/utils/url";
import { message } from "antd";

export class ServiceError extends Error {
  public code: number | string;
  constructor(
    msg: string,
    code: number | string,
    public readonly retryAfterSeconds?: number,
    public readonly imageCaptchaTicket?: string,
    public readonly httpStatus?: number,
  ) {
    super(msg);
    this.name = "ServiceError";
    this.code = code;
  }
}

type RequestInitExt = RequestInit & {
  skipAuthRedirect?: boolean;
  suppressErrorMessage?: boolean;
};

function preserveQuery(): string {
  const usp = currentSearchParams();
  const s = usp.toString();
  return s ? `?${s}` : "";
}

function gotoLogin() {
  const search = currentSearchParams();
  const oidcReturn = search.get("oidcReturn");
  const ssoReturn = search.get("ssoReturn");
  if (oidcReturn !== null && ssoReturn === null && CONTINUATION_HANDLE_REGEX.test(oidcReturn)) {
    replacePortalLocation(`/login?oidcReturn=${encodeURIComponent(oidcReturn)}`);
    return;
  }
  if (ssoReturn !== null && oidcReturn === null && CONTINUATION_HANDLE_REGEX.test(ssoReturn)) {
    replacePortalLocation(`/login?ssoReturn=${encodeURIComponent(ssoReturn)}`);
    return;
  }

  const navigation = splitFirstPartySsoNavigation(window.location.href);
  const query = new URLSearchParams({
    client: SSO_CLIENT_CODE,
    redirectUrl: navigation.redirectUrl,
  });
  if (navigation.state !== undefined) query.set("state", navigation.state);
  replaceBrowserLocation(`${SSO_AUTHORIZE_URL}?${query}`);
}

function gotoMaintenance() {
  replacePortalLocation(`/systemMaintenance${preserveQuery()}`);
}

function isCode(body: Pick<ApiEnvelope<unknown>, "code">, code: CommonErrorCode | AuthErrorCode) {
  return body.code === code;
}

async function readEnvelope<T>(res: Response): Promise<ApiEnvelope<T> | null> {
  return ((await res.clone().json()) as ApiEnvelope<T>) ?? null;
}

export function readRetryAfter(res: Response): number | undefined {
  const value = res.headers.get("Retry-After");
  if (!value || !/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

export async function request<T>(path: string, init: RequestInitExt = {}): Promise<T> {
  const url = path.startsWith("http") ? path : `${API_PREFIX}${path.startsWith("/") ? path : `/${path}`}`;

  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json;charset=utf-8",
      Client: SSO_CLIENT_CODE,
      ...(init.headers ?? {}),
    },
  });

  if (res.status === UNAUTHORIZED && res.headers.get("forbidden-reason") === "maintenance") {
    gotoMaintenance();
    return new Promise<T>(() => {});
  }

  if (res.status === UNAUTHORIZED && !init.skipAuthRedirect) {
    gotoLogin();
    return new Promise<T>(() => {});
  }

  if (!res.ok) {
    const errorBody = await readEnvelope<T>(res).catch(() => null);
    if (errorBody && isCode(errorBody, CommonErrorCode.Maintenance)) {
      gotoMaintenance();
      return new Promise<T>(() => {});
    }
    const msg = errorBody?.message || `网络错误 (${res.status})`;
    if (errorBody && isCode(errorBody, AuthErrorCode.HumanVerificationRequired)) {
      throw new ServiceError(msg, errorBody.code, undefined, res.headers.get(IMAGE_CAPTCHA_TICKET_HEADER) ?? undefined);
    }
    if (!init.suppressErrorMessage) message.error(msg);
    throw new ServiceError(msg, errorBody?.code ?? res.status, readRetryAfter(res), undefined, res.status);
  }

  const body = (await res.json()) as ApiEnvelope<T>;

  if (isCode(body, CommonErrorCode.Unauthorized) && !init.skipAuthRedirect) {
    gotoLogin();
    return new Promise<T>(() => {});
  }

  if (body.code !== 200) {
    const msg = body.message || "请求失败";
    if (isCode(body, AuthErrorCode.HumanVerificationRequired)) {
      throw new ServiceError(msg, body.code, undefined, res.headers.get(IMAGE_CAPTCHA_TICKET_HEADER) ?? undefined);
    }
    if (!init.suppressErrorMessage) message.error(msg);
    throw new ServiceError(msg, body.code);
  }

  return body.data;
}

export function requestRaw(path: string, init: RequestInitExt = {}): Promise<Response> {
  const url = path.startsWith("http") ? path : `${API_PREFIX}${path.startsWith("/") ? path : `/${path}`}`;
  return fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      Client: SSO_CLIENT_CODE,
      ...(init.headers ?? {}),
    },
  });
}
