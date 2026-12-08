import { createSmsTransport, type SmsTransportOptions } from "@backend/identity/sms";
import { z } from "zod";

const SMSServiceResultSchema = z.object({
  resultCode: z.string(),
  resultInfo: z.string(),
  result: z.string(),
});

export interface CreateSmsClientDeps extends SmsTransportOptions {
  config: SmsTransportOptions["config"] & {
    timeoutMs?: number;
    successCode?: string;
  };
}

export function createSmsClient(deps: CreateSmsClientDeps) {
  const transport = createSmsTransport(deps);
  const { timeoutMs = 10_000, successCode = "0000" } = deps.config;

  return {
    async sendVerificationMessage(phoneNumber: string, message: string): Promise<boolean> {
      const signal = AbortSignal.timeout(timeoutMs);
      signal.throwIfAborted();
      const timeout = Promise.withResolvers<never>();
      const abort = () => timeout.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const send = async () => {
        const response = await transport.sendMessage(phoneNumber, message, signal);
        const result = SMSServiceResultSchema.safeParse(await response.json().catch(() => null));
        signal.throwIfAborted();
        return result.success && result.data.resultCode === successCode;
      };
      try {
        return await Promise.race([send(), timeout.promise]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}

export type SmsClient = ReturnType<typeof createSmsClient>;
