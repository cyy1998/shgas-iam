export const mobileNumberCases = [
  { input: "12000000000", normalized: null },
  { input: "23800000000", normalized: null },
  { input: "1380000000", normalized: null },
  { input: "138000000000", normalized: null },
  { input: "138 00000000", normalized: null },
  { input: "138００００００００", normalized: null },
  { input: "138****0000", normalized: null },
  { input: "13800000000", normalized: "13800000000" },
  { input: " 19900000000\t", normalized: "19900000000" },
];

export const newPasswordCases = [
  { password: "Abc1234", valid: false },
  { password: "abcdefgh", valid: false },
  { password: "12345678", valid: false },
  { password: "中文123456", valid: false },
  { password: "Abc１２３４５", valid: false },
  { password: "Abc12345", valid: true },
  { password: "Abc 1234", valid: true },
  { password: " Abc123 ", valid: true },
];
