import { InvalidMobileError } from "@backend/directory/domain/user";
import { parseMobileNumber } from "@iam/contracts-auth";

export function requireMobileNumber(value: string): string {
  const phone = parseMobileNumber(value);
  if (!phone) throw new InvalidMobileError();
  return phone;
}
