import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts";

export interface ClientAdmissionEvaluatorPort {
  evaluate(input: ApplicationAdmissionInput): Promise<ApplicationAdmissionResult>;
}
