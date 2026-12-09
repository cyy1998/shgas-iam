import { maskMobileForAudit } from "@backend/directory/domain/audit";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { normalizeRegisteredIdentifier } from "@backend/directory/domain/user";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { bindPurveyorFacts, type getActivePurveyorContact } from "@backend/directory/user/purveyor-facts";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { CustomError } from "@backend/platform/runtime/errors";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { UserType } from "@iam/contracts-core";
import type { AuditActor, AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";

interface RegisterPurveyorContactDeps {
  getActiveUserByMobile: (mobile: string) => ReturnType<typeof getActivePurveyorContact>;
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

class ConcurrentContactAppearedError extends Error {}
class ConcurrentContactDisappearedError extends Error {}

async function requirePurveyorPlacement(
  facts: Pick<ReturnType<typeof bindPurveyorFacts>, "getPositionByCode" | "getOrganizationByCode">,
  orgCode: string,
  positionCode: string,
) {
  const [position, organization] = await Promise.all([
    facts.getPositionByCode(positionCode),
    facts.getOrganizationByCode(orgCode),
  ]);
  if (organization === null) {
    throw new OrganizationNotFoundError("供应商尚未注册");
  }
  if (position === null) {
    throw new CustomError("系统基本信息缺失");
  }
  return { position, organization };
}

export function createRegisterPurveyorContactUseCase(deps: RegisterPurveyorContactDeps, bindFacts = bindPurveyorFacts) {
  async function execute(
    input: RegisterPurveyorContactInput,
    options: RegisterPurveyorContactOptions,
  ): Promise<boolean> {
    const defaultPositionCode = await deps.readDefaultPositionCode();
    const mobile = normalizeRegisteredIdentifier(input.mobile);
    const existingUser = mobile === null ? null : await deps.getActiveUserByMobile(mobile);
    const registerExistingContact = async (mobile: string) =>
      await deps.uow.transaction(
        async (tx) => {
          const facts = bindFacts(tx.db);
          await facts.lockPurveyorContactMobile(mobile);
          const existingUser = await facts.getUserByMobile(mobile);
          if (existingUser === null) throw new ConcurrentContactDisappearedError();

          const { position, organization } = await requirePurveyorPlacement(facts, input.orgCode, defaultPositionCode);
          const existingEmployment = await facts.getEmploymentByUserOrgPosId(
            existingUser.id,
            organization.id,
            position.id,
          );
          if (existingEmployment === null) {
            await facts.setEmployment(existingUser.id, position.id, organization.id);
            await deps.recordUserDocumentChanges(tx, [{ kind: "employment", userId: existingUser.id }]);
          }
          return { targetUserId: existingUser.id, existingContact: true };
        },
        { observability: options.requestContext },
      );

    const registerNewContact = async () => {
      const subjectIdentifier = deps.uuid();
      return await deps.uow.transaction(
        async (tx) => {
          const facts = bindFacts(tx.db);
          if (mobile !== null) {
            await facts.lockPurveyorContactMobile(mobile);
            const existingUser = await facts.getUserByMobile(mobile);
            if (existingUser !== null) throw new ConcurrentContactAppearedError();
          }

          const { position, organization } = await requirePurveyorPlacement(facts, input.orgCode, defaultPositionCode);

          const user = await facts.setUser({
            username: input.username,
            name: input.name,
            mobile,
            userType: UserType.External,
            password: null,
            subjectIdentifier,
          });
          await facts.setEmployment(user.id, position.id, organization.id);
          await deps.recordUserDocumentChanges(tx, [
            { kind: "user", userId: user.id },
            { kind: "employment", userId: user.id },
          ]);
          tx.afterCommit.bestEffort("subject_access.invalidate", () => deps.invalidateSubjectAccess(subjectIdentifier));
          return { targetUserId: user.id, existingContact: false };
        },
        { observability: options.requestContext },
      );
    };

    let registration: Awaited<ReturnType<typeof registerExistingContact>>;
    if (mobile === null) {
      registration = await registerNewContact();
    } else if (existingUser === null) {
      try {
        registration = await registerNewContact();
      } catch (error) {
        if (!(error instanceof ConcurrentContactAppearedError)) throw error;
        registration = await registerExistingContact(mobile);
      }
    } else {
      try {
        registration = await registerExistingContact(mobile);
      } catch (error) {
        if (!(error instanceof ConcurrentContactDisappearedError)) throw error;
        registration = await registerNewContact();
      }
    }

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
