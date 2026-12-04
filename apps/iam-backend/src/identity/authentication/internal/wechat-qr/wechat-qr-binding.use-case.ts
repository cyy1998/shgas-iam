import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { CustomError } from "@backend/platform/runtime/errors";
import {
  consumeTransactionRollbackConfirmation,
  type SourcePorts,
  type SourceTx,
  type UnitOfWorkPort,
} from "@backend/platform/unit-of-work";
import { CommonErrorCode } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { buildWechatBindingAudit } from "../auth.audit";
import type { CapService } from "../human-verification/cap.service";
import type { HumanRiskService } from "../human-verification/human-risk.service";
import {
  createHumanVerificationContext,
  type HumanVerificationContext,
} from "../human-verification/human-verification.type";
import { HumanVerificationAction } from "../human-verification/human-verification-action";
import { LoginFailedError } from "../login/login.error";
import type { LoginCredentialParser } from "../login/login-credential.parser";
import { runLoginProtectionOperation } from "../login/login-protection.helper";
import type { AuthenticationLoginRestriction } from "../login/login-restriction.type";
import { formatLoginFailureMessage, formatTemporaryLoginRestrictionMessage } from "../login/login-restriction-message";
import type { SmsChallengeService } from "../sms-challenge/sms-challenge.service";
import type { AuthorizedWechatQrBinding, WechatQrState } from "./wechat-qr.state";
import type { WechatQrDesktopContinuation } from "./wechat-qr-completion.use-case";
import type { WechatExternalIdentity } from "./wechat-qr-identity.type";

type WechatBindingAccount = { id: number; subjectIdentifier: string; username: string; name: string };
type CredentialAccount = WechatBindingAccount & { password: string | null };
type VerifiedWechatBindingAccount = WechatBindingAccount &
  ({ method: "password"; password: string } | { method: "mobile"; mobile: string });

interface WechatQrBindingDeps<Tx extends SourcePorts> {
  users: {
    getUserByUsername: (username: string) => Promise<CredentialAccount | null>;
    getUserByMobile: (mobile: string) => Promise<WechatBindingAccount | null>;
  };
  sms: Pick<SmsChallengeService, "issue" | "consume">;
  checkSendSource: (ip: string | undefined) => Promise<void>;
  verifyUserPassword: (user: { password: string | null }, password: string) => Promise<boolean>;
  uow: UnitOfWorkPort<Tx>;
  bindParticipants: (tx: SourceTx & Tx) => {
    userRepository: {
      lockUserById: (userId: number) => Promise<{ id: number } | null>;
      getUserById: (
        userId: number,
      ) => Promise<(CredentialAccount & { mobile: string | null; wxId: string | null }) | null>;
      setFirstWechatBinding: (userId: number, wxId: string) => Promise<"bound" | "conflict">;
      bindWechatExternalIdentity: (
        userId: number,
        identity: WechatExternalIdentity,
      ) => Promise<{ kind: "bound"; id: number } | { kind: "already_bound" | "binding_conflict" }>;
    };
    auditLogWriter: AuditLogWriter;
    userDocumentInvalidation: {
      recordChanges: (changes: readonly Extract<UserDocumentSourceChange, { kind: "user" }>[]) => Promise<void>;
    };
  };
  state: Pick<WechatQrState, "readDesktop" | "reserveBinding" | "finishBinding">;
  credentials: Pick<LoginCredentialParser, "parseWechatBindingPasswordCredential">;
  humanVerification: Pick<CapService, "ensureActionAllowed">;
  humanRisk: Pick<HumanRiskService, "recordLoginFailure">;
  loginRestriction: Pick<AuthenticationLoginRestriction, "getRestriction" | "recordFailure">;
  requireAccess: (subjectIdentifier: string) => Promise<void>;
  auditLogWriter: AuditLogWriter;
}

class BindingUnavailable extends CustomError {
  constructor(message: string) {
    super(message, { code: CommonErrorCode.InternalError, httpStatus: SERVICE_UNAVAILABLE });
  }
}

class BindingRejected extends Error {
  constructor(readonly reason: "account_changed" | "already_bound" | "binding_conflict") {
    super(reason);
  }
}

type SmsInput = { phoneNumber: string; capToken?: string; imageCaptchaProof?: string };
const invalidSmsMessage = "验证码错误，请核对短信；若已使用请重新获取";

export function createWechatQrBindingUseCase<Tx extends SourcePorts>(deps: WechatQrBindingDeps<Tx>) {
  async function authorize(continuation: WechatQrDesktopContinuation, requestId: string) {
    if (continuation.root) return { kind: "ready" } as const;
    const { browser } = continuation;
    const request = await deps.state.readDesktop(browser, requestId);
    if (request?.status === "confirmed") return { kind: "ready" } as const;
    if (request?.status !== "binding_required") return { kind: "restart" } as const;
    if (request.bindingOwner) return { kind: "pending" } as const;
    return {
      kind: "authorized",
      binding: {
        browser,
        requestId,
        identity: request.identity,
        expiresAt: Math.min(request.expiresAt, continuation.expiresAt),
      },
    } as const;
  }

  function recordFailure(
    requestContext: AuditRequestContext,
    method: VerifiedWechatBindingAccount["method"],
    reason: string,
    user?: WechatBindingAccount,
    verified = false,
  ) {
    return deps.auditLogWriter.recordAuditLog({
      ...requestContext,
      ...buildWechatBindingAudit({ method, user, reason, verified }),
    });
  }

  async function assertUnrestricted(
    user: WechatBindingAccount,
    method: VerifiedWechatBindingAccount["method"],
    requestContext: AuditRequestContext,
    verified = false,
  ) {
    const restriction = await runLoginProtectionOperation({
      operation: () => deps.loginRestriction.getRestriction(user.id),
      auditUnavailable: () => recordFailure(requestContext, method, "login_protection_unavailable", user, verified),
    });
    if (restriction) {
      await recordFailure(requestContext, method, "too_many_login_failures", user, verified);
      throw new LoginFailedError(formatTemporaryLoginRestrictionMessage(restriction));
    }
  }

  async function rejectInvalidCredential(input: {
    action: HumanVerificationAction.WechatBindingPassword | HumanVerificationAction.WechatBindingSmsVerify;
    humanContext: HumanVerificationContext;
    requestContext: AuditRequestContext;
    account: WechatBindingAccount;
    method: VerifiedWechatBindingAccount["method"];
    reason: "invalid_password" | "invalid_verification_code";
    message: string;
  }): Promise<never> {
    const { action, humanContext, requestContext, account, method, reason, message } = input;
    await deps.humanRisk.recordLoginFailure(action, humanContext);
    const failure = await runLoginProtectionOperation({
      operation: () => deps.loginRestriction.recordFailure({ userId: account.id, triggerMethod: method }),
      auditUnavailable: () => recordFailure(requestContext, method, "login_protection_unavailable", account),
    });
    await recordFailure(requestContext, method, reason, account);
    if (method === "password") throw new LoginFailedError(formatLoginFailureMessage(message, failure));
    throw new LoginFailedError(
      failure.restriction ? formatTemporaryLoginRestrictionMessage(failure.restriction) : message,
    );
  }

  async function verifyPassword(
    binding: AuthorizedWechatQrBinding,
    input: { credential: string; capToken?: string; imageCaptchaProof?: string },
    requestContext: AuditRequestContext,
  ): Promise<VerifiedWechatBindingAccount> {
    const { username, password } = await deps.credentials.parseWechatBindingPasswordCredential(
      input.credential,
      binding,
    );
    const humanContext = {
      ...createHumanVerificationContext(requestContext, username),
      imageCaptchaProof: input.imageCaptchaProof,
      wechatQrRequestId: binding.requestId,
    };
    const action = HumanVerificationAction.WechatBindingPassword;
    await deps.humanVerification.ensureActionAllowed(action, input.capToken, humanContext);

    const account = await deps.users.getUserByUsername(username);
    if (!account) {
      await deps.humanRisk.recordLoginFailure(action, humanContext);
      await recordFailure(requestContext, "password", "user_lookup_failed");
      throw new LoginFailedError("用户名或密码错误");
    }
    await assertUnrestricted(account, "password", requestContext);
    if (!(await deps.verifyUserPassword(account, password)) || account.password === null) {
      return await rejectInvalidCredential({
        action,
        humanContext,
        requestContext,
        account,
        method: "password",
        reason: "invalid_password",
        message: "用户名或密码错误",
      });
    }
    return { ...account, method: "password", password: account.password };
  }

  function smsHumanContext(binding: AuthorizedWechatQrBinding, input: SmsInput, requestContext: AuditRequestContext) {
    return {
      ...createHumanVerificationContext(requestContext, input.phoneNumber),
      imageCaptchaProof: input.imageCaptchaProof,
      wechatQrRequestId: binding.requestId,
    };
  }

  async function sendSms(binding: AuthorizedWechatQrBinding, input: SmsInput, requestContext: AuditRequestContext) {
    await deps.humanVerification.ensureActionAllowed(
      HumanVerificationAction.WechatBindingSmsSend,
      input.capToken,
      smsHumanContext(binding, input, requestContext),
    );
    await deps.checkSendSource(requestContext.ip ?? undefined);
    const account = await deps.users.getUserByMobile(input.phoneNumber);
    if (!account) {
      await recordFailure(requestContext, "mobile", "user_lookup_failed");
      throw new LoginFailedError("请使用 IAM 已登记的手机号");
    }
    await assertUnrestricted(account, "mobile", requestContext);
    await assertAccess(account, "mobile", requestContext, false);
    const current = await deps.state.readDesktop(binding.browser, binding.requestId);
    if (current?.status === "confirmed") return { decision: "pending" } as const;
    if (current?.status !== "binding_required") return { decision: "restart" } as const;
    if (current.bindingOwner) return { decision: "pending" } as const;
    const { retryAfterSeconds } = await deps.sms.issue(
      { purpose: "wechat_bind", requestId: binding.requestId, userId: account.id, phone: input.phoneNumber },
      binding.expiresAt,
    );
    return { decision: "sent", retryAfterSeconds } as const;
  }

  async function verifySms(
    binding: AuthorizedWechatQrBinding,
    input: SmsInput & { code: string },
    requestContext: AuditRequestContext,
  ): Promise<VerifiedWechatBindingAccount> {
    const action = HumanVerificationAction.WechatBindingSmsVerify;
    const humanContext = smsHumanContext(binding, input, requestContext);
    await deps.humanVerification.ensureActionAllowed(action, input.capToken, humanContext);
    const account = await deps.users.getUserByMobile(input.phoneNumber);
    if (!account) {
      await deps.humanRisk.recordLoginFailure(action, humanContext);
      await recordFailure(requestContext, "mobile", "user_lookup_failed");
      throw new LoginFailedError(invalidSmsMessage);
    }
    await assertUnrestricted(account, "mobile", requestContext);
    const result = await deps.sms.consume(
      { purpose: "wechat_bind", requestId: binding.requestId, userId: account.id, phone: input.phoneNumber },
      input.code,
    );
    if (result !== "verified") {
      return await rejectInvalidCredential({
        action,
        humanContext,
        requestContext,
        account,
        method: "mobile",
        reason: "invalid_verification_code",
        message: invalidSmsMessage,
      });
    }
    return { ...account, method: "mobile", mobile: input.phoneNumber };
  }

  async function assertAccess(
    account: WechatBindingAccount,
    method: VerifiedWechatBindingAccount["method"],
    requestContext: AuditRequestContext,
    verified: boolean,
  ) {
    try {
      await deps.requireAccess(account.subjectIdentifier);
    } catch (error) {
      await recordFailure(requestContext, method, "subject_access_rejected", account, verified);
      throw error;
    }
  }

  async function bind(
    binding: AuthorizedWechatQrBinding,
    account: VerifiedWechatBindingAccount,
    requestContext: AuditRequestContext,
  ) {
    await assertUnrestricted(account, account.method, requestContext, true);
    await assertAccess(account, account.method, requestContext, true);
    const owner = await deps.state.reserveBinding(binding, {
      userId: account.id,
      subjectIdentifier: account.subjectIdentifier,
    });
    if (!owner) {
      const request = await deps.state.readDesktop(binding.browser, binding.requestId);
      if (request?.status === "confirmed") return "ready" as const;
      return request?.status === "binding_required" ? ("pending" as const) : ("restart" as const);
    }

    try {
      await deps.uow.transaction(
        async (tx) => {
          const { userRepository, auditLogWriter, userDocumentInvalidation } = deps.bindParticipants(tx);
          const locked = await userRepository.lockUserById(account.id);
          const current = locked && (await userRepository.getUserById(locked.id));
          if (
            !current ||
            current.subjectIdentifier !== account.subjectIdentifier ||
            (account.method === "password"
              ? current.password !== account.password || current.username !== account.username
              : current.mobile !== account.mobile)
          ) {
            throw new BindingRejected("account_changed");
          }
          const identity = binding.identity;
          let bindingId: number | undefined;
          if (identity.kind === "member") {
            if (current.wxId === identity.wxId) throw new BindingRejected("already_bound");
            if (
              current.wxId !== null ||
              (await userRepository.setFirstWechatBinding(current.id, identity.wxId)) === "conflict"
            ) {
              throw new BindingRejected("binding_conflict");
            }
          } else {
            const result = await userRepository.bindWechatExternalIdentity(current.id, identity);
            if (result.kind !== "bound") throw new BindingRejected(result.kind);
            bindingId = result.id;
          }
          await auditLogWriter.recordAuditLog({
            ...requestContext,
            ...buildWechatBindingAudit({ user: current, method: account.method, verified: true, bindingId }),
          });
          if (identity.kind === "member") {
            await userDocumentInvalidation.recordChanges([{ kind: "user", userId: current.id }]);
          }
        },
        { observability: requestContext },
      );
    } catch (error) {
      const rolledBack = consumeTransactionRollbackConfirmation(error);
      const release = rolledBack && !(error instanceof BindingRejected && error.reason === "already_bound");
      // An unconfirmed transaction never transfers its submit right to a retry.
      const restored = await deps.state
        .finishBinding(binding, owner, release ? "release" : "restart")
        .catch(() => false);
      if (!rolledBack) throw new BindingUnavailable("暂时无法确认绑定结果，请重新扫码");
      if (!(error instanceof BindingRejected)) {
        throw new BindingUnavailable(restored ? "暂时无法绑定企业微信，请重试" : "暂时无法绑定企业微信，请重新扫码");
      }
      await recordFailure(requestContext, account.method, error.reason, account, true);
      if (error.reason === "already_bound") return "restart" as const;
      if (error.reason === "binding_conflict") throw new LoginFailedError("企业微信绑定冲突，请联系管理员");
      throw new LoginFailedError("账号状态已变化，请重新验证");
    }

    const published = await deps.state.finishBinding(binding, owner, "confirmed").catch(() => false);
    return published ? ("ready" as const) : ("restart" as const);
  }

  return { authorize, verifyPassword, sendSms, verifySms, bind };
}

export type WechatQrBindingUseCase = ReturnType<typeof createWechatQrBindingUseCase>;
