import { Buffer } from "node:buffer";

// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control characters in credentials.
const ASCII_CONTROL_PATTERN = /[\x00-\x1F\x7F]/u;

function decodeFormComponent(value: string): string {
  return decodeURIComponent(value.replaceAll("+", " "));
}

export function parseHttpBasicAuthHeader(
  authorization: string,
  {
    formDecodeUsername = false,
    formDecodePassword = false,
  }: {
    formDecodeUsername?: boolean;
    formDecodePassword?: boolean;
  } = {},
): { username: string; password: string } | null {
  const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/iu.exec(authorization)?.[1];
  if (!encoded || encoded.length % 4 !== 0) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) return null;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const separator = decoded.indexOf(":");
    if (separator <= 0 || separator === decoded.length - 1) return null;
    const rawUsername = decoded.slice(0, separator);
    const rawPassword = decoded.slice(separator + 1);
    const username = formDecodeUsername ? decodeFormComponent(rawUsername) : rawUsername;
    const password = formDecodePassword ? decodeFormComponent(rawPassword) : rawPassword;
    if (ASCII_CONTROL_PATTERN.test(username) || ASCII_CONTROL_PATTERN.test(password)) return null;
    return { username, password };
  } catch {
    return null;
  }
}
