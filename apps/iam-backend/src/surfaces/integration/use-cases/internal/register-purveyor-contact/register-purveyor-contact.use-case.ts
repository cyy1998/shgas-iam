import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { normalizeRegisteredIdentifier } from "@backend/directory/domain/user";
import { withAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { CustomError } from "@backend/platform/runtime/errors";
import type { InternalAuditActor } from "@backend/surfaces/integration/services/audit/audit.context";
import { buildInternalPurveyorContactRegisterAudit } from "@backend/surfaces/integration/services/audit/events/internal.audit";
import { UserType } from "@iam/contracts-core";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import type { RegisterPurveyorContactUseCaseDeps } from "./register-purveyor-contact.port";

interface RegisterPurveyorContactInput {
  username: string;
  mobile: string;
  name: string;
  orgCode: string;
}

export interface RegisterPurveyorContactOptions {
  actor: InternalAuditActor;
  requestContext?: AuditRequestContext;
}

class ConcurrentContactAppearedError extends Error {}
class ConcurrentContactDisappearedError extends Error {}

export function createRegisterPurveyorContactUseCase(deps: RegisterPurveyorContactUseCaseDeps) {
  async function execute(
    input: RegisterPurveyorContactInput,
    options: RegisterPurveyorContactOptions,
  ): Promise<boolean> {
    const mobile = normalizeRegisteredIdentifier(input.mobile);
    const existingUser = mobile === null ? null : await deps.userReader.getActiveUserByMobile(mobile);
    const registerExistingContact = async (mobile: string) =>
      await deps.uow.transaction(
        async (tx) => {
          await tx.userRepository.lockPurveyorContactMobile(mobile);
          const existingUser = await tx.userRepository.getUserByMobile(mobile);
          if (existingUser === null) throw new ConcurrentContactDisappearedError();

          const [position, organization] = await Promise.all([
            tx.positionRepository.getPositionByCode("P001"),
            tx.organizationRepository.getOrganizationByCode(input.orgCode),
          ]);
          if (organization === null) {
            throw new OrganizationNotFoundError("供应商尚未注册");
          }
          if (position === null) {
            throw new CustomError("系统基本信息缺失");
          }
          const existingEmployment = await tx.employmentRepository.getEmploymentByUserOrgPosId(
            existingUser.id,
            organization.id,
            position.id,
          );
          if (existingEmployment === null) {
            await tx.employmentRepository.setEmployment(existingUser.id, position.id, organization.id);
            await tx.userDocumentInvalidation.recordChanges([{ kind: "employment", userId: existingUser.id }]);
          }
          return { targetUserId: existingUser.id, existingContact: true };
        },
        { observability: options.requestContext },
      );

    const registerNewContact = async () => {
      const subjectIdentifier = deps.random.uuid();
      return await deps.subjectAccessLifecycle.run({
        subjectIdentifier,
        disposition: "awaiting_publication",
        mutate: async (receipt) =>
          await deps.uow.transaction(
            async (tx) =>
              await tx.subjectAccessMutation.runMutation(
                receipt,
                async () => {
                  if (mobile !== null) {
                    await tx.userRepository.lockPurveyorContactMobile(mobile);
                    const existingUser = await tx.userRepository.getUserByMobile(mobile);
                    if (existingUser !== null) throw new ConcurrentContactAppearedError();
                  }

                  const [position, organization] = await Promise.all([
                    tx.positionRepository.getPositionByCode("P001"),
                    tx.organizationRepository.getOrganizationByCode(input.orgCode),
                  ]);
                  if (organization === null) {
                    throw new OrganizationNotFoundError("供应商尚未注册");
                  }
                  if (position === null) {
                    throw new CustomError("系统基本信息缺失");
                  }

                  const user = await tx.userRepository.setUser({
                    username: input.username,
                    name: input.name,
                    mobile,
                    userType: UserType.External,
                    password: null,
                    subjectIdentifier,
                  });
                  await tx.employmentRepository.setEmployment(user.id, position.id, organization.id);
                  await tx.userDocumentInvalidation.recordChanges([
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

    await deps.auditLogWriter.recordAuditLog(
      withAuditRequestContext(
        options.requestContext,
        buildInternalPurveyorContactRegisterAudit(options.actor, {
          targetUserId: registration.targetUserId,
          username: input.username,
          name: input.name,
          mobile,
          orgCode: input.orgCode,
          existingContact: registration.existingContact,
        }),
      ),
    );
    if (deps.config.nodeEnv === "production" && mobile !== null) {
      await deps.mobileService.sendMessage(mobile, deps.mobileService.getPurveyorWelcomeMessage(input.name));
    }
    return true;
  }

  return { execute };
}

export type RegisterPurveyorContactUseCase = ReturnType<typeof createRegisterPurveyorContactUseCase>;
