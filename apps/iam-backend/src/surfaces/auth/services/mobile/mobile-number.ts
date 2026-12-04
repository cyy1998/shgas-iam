export function isValidMobileNumber(phone: string): boolean {
  return /^1[3-9][0-9]{9}$/u.test(phone.trim());
}
