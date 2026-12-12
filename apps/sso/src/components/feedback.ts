import { serviceErrorMessage, smsSendErrorMessage, smsSubmissionErrorMessage } from "@sso/domain/feedback-policy";
import { message } from "antd";

function showError(text: string | undefined) {
  if (text !== undefined) message.error(text);
}

export function reportServiceError(error: unknown, fallback?: string) {
  showError(serviceErrorMessage(error, fallback));
}

export function reportSmsSendError(error: unknown) {
  showError(smsSendErrorMessage(error));
}

export function reportSmsSubmissionError(error: unknown, getNewCode: string) {
  showError(smsSubmissionErrorMessage(error, getNewCode));
}
