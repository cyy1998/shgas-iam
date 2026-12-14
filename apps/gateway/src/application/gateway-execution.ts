import { GatewayError } from "./gateway.error";

/** A service instance owns one apply at a time, including all of its remote reads. */
export function createGatewayExecution() {
  let busy = false;
  let blocked = false;
  return {
    block() {
      blocked = true;
    },
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (busy) throw new GatewayError("GATEWAY_BUSY", "Another apply is in progress");
      if (blocked) throw new GatewayError("GATEWAY_BLOCKED", "Publishing requires manual recovery and restart");
      busy = true;
      try {
        return await operation();
      } finally {
        busy = false;
      }
    },
  };
}
