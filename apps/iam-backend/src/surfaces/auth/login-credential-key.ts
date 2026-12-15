import {
  LOGIN_CREDENTIAL_ALG,
  type LoginCredentialKeyDescriptor,
  LoginCredentialKeyDescriptorSchema,
} from "@iam/contracts-auth/login-credential";
import smCrypto from "sm-crypto";
import type { Env } from "./env";

export function deriveLoginCredentialKey({
  activeKid,
  privateKeysByKid,
}: Pick<Env["loginCredential"], "activeKid" | "privateKeysByKid">): LoginCredentialKeyDescriptor {
  const privateKey = privateKeysByKid[activeKid];
  if (!Object.hasOwn(privateKeysByKid, activeKid) || privateKey === undefined) {
    throw new Error("现役登录加密 kid 不在 IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON 内");
  }
  if (!/^[0-9a-fA-F]{64}$/u.test(privateKey)) {
    throw new Error("现役登录加密私钥必须是 64 位十六进制字符串");
  }
  return LoginCredentialKeyDescriptorSchema.parse({
    kid: activeKid,
    alg: LOGIN_CREDENTIAL_ALG,
    publicKey: smCrypto.sm2.getPublicKeyFromPrivateKey(privateKey),
  });
}
