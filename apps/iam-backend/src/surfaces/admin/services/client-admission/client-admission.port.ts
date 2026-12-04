import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";

export interface ClientAdmissionEvaluatorPort {
  evaluate(input: ApplicationAdmissionInput): Promise<ApplicationAdmissionResult>;
}
