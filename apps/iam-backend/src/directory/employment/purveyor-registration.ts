import { maskMobileForAudit } from "@backend/directory/domain/audit";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { normalizeRegisteredIdentifier } from "@backend/directory/domain/user";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { bindPurveyorUserFacts } from "@backend/directory/user/purveyor-facts";
import type { SourceTx, SourceUnitOfWork, SqlSession } from "@backend/platform/db";
import type { AuditLogWriter } from "@backend/platform/runtime/audit";
import { CustomError } from "@backend/platform/runtime/errors";
import { UserType } from "@iam/contracts-core";
import type { AuditActor, AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";
import { createPurveyorEmploymentStore } from "./internal/relationship";

export function bindPurveyorFacts(db: SqlSession) {
  return { ...bindPurveyorUserFacts(db), ...createPurveyorEmploymentStore(db) };
}

interface RegisterPurveyorContactDeps {
  recordAuditLog: AuditLogWriter["recordAuditLog"];
  recordUserDocumentChanges: (tx: SourceTx, changes: readonly UserDocumentSourceChange[]) => Promise<void>;
  invalidateSubjectAccess: (subjectIdentifier: string) => Promise<void>;
  sendWelcomeSms?: (mobile: string, name: string) => Promise<void>;
  readDefaultPositionCode: () => Promise<string>;
  uuid: () => string;
  uow: SourceUnitOfWork;
}

interface RegisterPurveyorContactInput {
  username: string;
  mobile: string;
  name: string;
  orgCode: string;
}

export interface RegisterPurveyorContactOptions {
  actor: AuditActor;
  requestContext?: AuditRequestContext;
}

export function createRegisterPurveyorContactUseCase(deps: RegisterPurveyorContactDeps, bindFacts = bindPurveyorFacts) {
  async function execute(
    input: RegisterPurveyorContactInput,
    options: RegisterPurveyorContactOptions,
  ): Promise<boolean> {
    const defaultPositionCode = await deps.readDefaultPositionCode();
    const mobile = normalizeRegisteredIdentifier(input.mobile);
    const registration = await deps.uow.transaction(
      async (tx) => {
        const facts = bindFacts(tx.db);
        if (mobile !== null) await facts.lockPurveyorContactMobile(mobile);
        const existingUser = mobile === null ? null : await facts.getUserByMobile(mobile);

        const { organizationId, positionId } = await facts.getPlacement(input.orgCode, defaultPositionCode);
        if (organizationId === null) throw new OrganizationNotFoundError("供应商尚未注册");
        if (positionId === null) throw new CustomError("系统基本信息缺失");

        if (existingUser !== null) {
          const existingEmployment = await facts.getEmploymentByUserOrgPosId(
            existingUser.id,
            organizationId,
            positionId,
          );
          if (existingEmployment === null) {
            await facts.setEmployment(existingUser.id, positionId, organizationId);
            await deps.recordUserDocumentChanges(tx, [{ kind: "employment", userId: existingUser.id }]);
          }
          return { targetUserId: existingUser.id, existingContact: true };
        }

        const subjectIdentifier = deps.uuid();
        const user = await facts.setUser({
          username: input.username,
          name: input.name,
          mobile,
          userType: UserType.External,
          password: null,
          subjectIdentifier,
        });
        await facts.setEmployment(user.id, positionId, organizationId);
        await deps.recordUserDocumentChanges(tx, [
          { kind: "user", userId: user.id },
          { kind: "employment", userId: user.id },
        ]);
        tx.afterCommit.bestEffort("subject_access.invalidate", () => deps.invalidateSubjectAccess(subjectIdentifier));
        return { targetUserId: user.id, existingContact: false };
      },
      { observability: options.requestContext },
    );

    await deps.recordAuditLog({
      ...options.requestContext,
      ...buildInternalPurveyorContactRegisterAudit(options.actor, {
        targetUserId: registration.targetUserId,
        username: input.username,
        name: input.name,
        mobile,
        orgCode: input.orgCode,
        existingContact: registration.existingContact,
      }),
    });
    if (mobile !== null) await deps.sendWelcomeSms?.(mobile, input.name);
    return true;
  }

  return { execute };
}

export type RegisterPurveyorContactUseCase = ReturnType<typeof createRegisterPurveyorContactUseCase>;

function buildInternalPurveyorContactRegisterAudit(
  actor: AuditActor,
  input: {
    targetUserId: number | null;
    username: string;
    name: string;
    mobile: string | null;
    orgCode: string;
    existingContact: boolean;
  },
): AuditLogInput {
  return {
    action: "internal.purveyor_contact.register",
    outcome: "success",
    ...actor,
    targetType: "user",
    targetId: input.targetUserId,
    targetCode: input.username,
    details: {
      username: input.username,
      name: input.name,
      mobile: maskMobileForAudit(input.mobile),
      orgCode: input.orgCode,
      existingContact: input.existingContact,
    },
  };
}
