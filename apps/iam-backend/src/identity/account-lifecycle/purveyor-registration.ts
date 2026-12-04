import { maskMobileForAudit } from "@backend/directory/domain/audit";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { normalizeRegisteredIdentifier } from "@backend/directory/domain/user";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { bindPurveyorFacts, type getActivePurveyorContact } from "@backend/directory/user/purveyor-facts";
import type { SubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import type { DbTransaction } from "@backend/platform/db";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import { CustomError } from "@backend/platform/runtime/errors";
import type { SourceTx, SourceUnitOfWork, SqlSession } from "@backend/platform/unit-of-work";
import { UserType } from "@iam/contracts-core";
import type { AuditActor, AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";

interface RegisterPurveyorContactDeps {
  getActiveUserByMobile: (mobile: string) => ReturnType<typeof getActivePurveyorContact>;
  recordAuditLog: AuditLogWriter["recordAuditLog"];
  recordUserDocumentChanges: (tx: SourceTx, changes: readonly UserDocumentSourceChange[]) => Promise<void>;
  runSubjectAccess: SubjectAccessLifecycle["run"];
  sendWelcomeSms?: (mobile: string, name: string) => Promise<void>;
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

export function createRegisterPurveyorContactUseCase(
  deps: RegisterPurveyorContactDeps,
  bindFacts = bindPurveyorFacts,
  bindMutation = (db: SqlSession) => createSubjectAccessTransitionRepository(db as DbTransaction).runMutation,
) {
  async function execute(
    input: RegisterPurveyorContactInput,
    options: RegisterPurveyorContactOptions,
  ): Promise<boolean> {
    const mobile = normalizeRegisteredIdentifier(input.mobile);
    const existingUser = mobile === null ? null : await deps.getActiveUserByMobile(mobile);
    const registerExistingContact = async (mobile: string) =>
      await deps.uow.transaction(
        async (tx) => {
          const facts = bindFacts(tx.db);
          await facts.lockPurveyorContactMobile(mobile);
          const existingUser = await facts.getUserByMobile(mobile);
          if (existingUser === null) throw new ConcurrentContactDisappearedError();

          const [position, organization] = await Promise.all([
            facts.getPositionByCode("P001"),
            facts.getOrganizationByCode(input.orgCode),
          ]);
          if (organization === null) {
            throw new OrganizationNotFoundError("供应商尚未注册");
          }
          if (position === null) {
            throw new CustomError("系统基本信息缺失");
          }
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
      return await deps.runSubjectAccess({
        subjectIdentifier,
        disposition: "awaiting_publication",
        mutate: async (receipt) =>
          await deps.uow.transaction(
            async (tx) =>
              await bindMutation(tx.db)(
                receipt,
                async () => {
                  const facts = bindFacts(tx.db);
                  if (mobile !== null) {
                    await facts.lockPurveyorContactMobile(mobile);
                    const existingUser = await facts.getUserByMobile(mobile);
                    if (existingUser !== null) throw new ConcurrentContactAppearedError();
                  }

                  const [position, organization] = await Promise.all([
                    facts.getPositionByCode("P001"),
                    facts.getOrganizationByCode(input.orgCode),
                  ]);
                  if (organization === null) {
                    throw new OrganizationNotFoundError("供应商尚未注册");
                  }
                  if (position === null) {
                    throw new CustomError("系统基本信息缺失");
                  }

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
                  return { targetUserId: user.id, existingContact: false };
                },
                () => "enabled",
              ),
            { observability: options.requestContext },
          ),
        observability: {
          requestId: options.requestContext?.requestId ?? undefined,
          traceId: options.requestContext?.traceId ?? undefined,
        },
      });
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
