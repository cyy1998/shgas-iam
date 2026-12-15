import {
  createLoginCredential,
  type LoginCredentialKeyDescriptor,
  LoginCredentialKeyDescriptorSchema,
} from "@iam/contracts-auth/login-credential";
import { ServiceError } from "@sso/domain/service-error";
import { request } from "@sso/lib/request";

type PasswordLoginCredentialInput = {
  username: string;
  password: string;
  wechatQrRequestId?: string;
};

let cachedKey: Promise<LoginCredentialKeyDescriptor> | undefined;

export function resetLoginCredentialKeyCache() {
  cachedKey = undefined;
}

export async function createPasswordLoginCredential(input: PasswordLoginCredentialInput): Promise<string> {
  cachedKey ??= request<unknown>("/auth/login-credential-key", { skipAuthRedirect: true }).then((data) =>
    LoginCredentialKeyDescriptorSchema.parse(data),
  );
  const pending = cachedKey;
  try {
    const { kid, publicKey } = await pending;
    return createLoginCredential({ ...input, kid, publicKey });
  } catch (error) {
    if (cachedKey === pending) resetLoginCredentialKeyCache();
    throw error instanceof ServiceError ? error : new ServiceError("登录加密配置未就绪", 500);
  }
}
