/**
 * Password rules shown as a live checklist wherever a password is set.
 * The server enforces the same rules (server/src/utils/password-policy.ts), so
 * this file only decides what the form shows and whether it may submit.
 */
export const PASSWORD_RULES = [
  { key: 'pwRuleLength', test: (p: string) => p.length >= 8 },
  { key: 'pwRuleUpper', test: (p: string) => /[A-Z]/.test(p) },
  { key: 'pwRuleLower', test: (p: string) => /[a-z]/.test(p) },
  { key: 'pwRuleDigit', test: (p: string) => /[0-9]/.test(p) },
  { key: 'pwRuleSpecial', test: (p: string) => /[^A-Za-z0-9]/.test(p) },
] as const;

export const isStrongPassword = (password: string) => PASSWORD_RULES.every(rule => rule.test(password));
