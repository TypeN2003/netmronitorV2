import { z } from 'zod';

/**
 * Password policy for every place a password is set: sign-up, change password,
 * reset by e-mailed code, and an Admin creating or resetting an account
 * (ทก. 2.3.6.1, user decision 2026-12-15).
 *
 * Only applied when a password is set. Signing in is never checked against it, so
 * accounts created before the policy keep working until their password is changed.
 * The same rules live in src/utils/password-policy.ts for the live checklist.
 */
export const PASSWORD_RULES = [
  { code: 'length', test: (p: string) => p.length >= 8, message: 'at least 8 characters' },
  { code: 'upper', test: (p: string) => /[A-Z]/.test(p), message: 'an uppercase letter (A-Z)' },
  { code: 'lower', test: (p: string) => /[a-z]/.test(p), message: 'a lowercase letter (a-z)' },
  { code: 'digit', test: (p: string) => /[0-9]/.test(p), message: 'a number (0-9)' },
  { code: 'special', test: (p: string) => /[^A-Za-z0-9]/.test(p), message: 'a special character such as ! @ # $ % - _' },
] as const;

export const strongPassword = z
  .string()
  .max(128, 'Password must be at most 128 characters')
  .superRefine((value, ctx) => {
    const missing = PASSWORD_RULES.filter(rule => !rule.test(value)).map(rule => rule.message);
    if (missing.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Password needs ${missing.join(', ')}`,
      });
    }
  });
