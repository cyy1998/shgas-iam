export const SMS_CODE_LENGTH = 6;
export const SMS_CODE_PATTERN = `[0-9]{${SMS_CODE_LENGTH}}`;
export const SMS_CODE_REGEX = new RegExp(`^${SMS_CODE_PATTERN}$`, "u");
