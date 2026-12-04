import { createSmsTransport } from "@backend/identity/sms";
import type { ClockPort } from "@backend/surfaces/auth/composition/runtime/types";
import { z } from "zod";

const SMSServiceResultSchema = z.object({
  resultCode: z.string(),
  resultInfo: z.string(),
  result: z.string(),
});

export interface CreateSmsClientDeps {
  clock: Pick<ClockPort, "now">;
  config: {
    smsUrl: string;
    signatureKey: string;
  };
  fetch?: typeof fetch;
}

export function createSmsClient(deps: CreateSmsClientDeps) {
  const transport = createSmsTransport(deps);

  return {
    async sendVerificationMessage(phoneNumber: string, message: string): Promise<boolean> {
      const signal = AbortSignal.timeout(10_000);
      signal.throwIfAborted();
      const timeout = Promise.withResolvers<never>();
      const abort = () => timeout.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const send = async () => {
        const response = await transport.sendMessage(phoneNumber, message, signal);
        const result = SMSServiceResultSchema.safeParse(await response.json().catch(() => null));
        signal.throwIfAborted();
        return result.success && result.data.resultCode === "0000";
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
