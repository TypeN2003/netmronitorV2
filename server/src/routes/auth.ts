import { mailerConfigured, sendMail } from '../services/mailer.js';
import { forgotByIp, loginByAccount, loginByIp, resetCodeByEmail, resetCodeByIp } from '../middleware/rate-limit.js';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { HttpError, requireAuth, type AuthedRequest } from '../middleware/auth.js';
import { generateToken } from '../utils/jwt.js';
import { otpCode, sha256, uid } from '../utils/id.js';
import { nowTimestamp } from '../utils/time.js';
import { serializeUser } from '../services/serialize.js';
import { DEFAULT_PERMISSIONS } from '../services/permissions.js';
import { writeLog } from '../services/logs.js';
import { getSettings } from '../services/settings.js';
import { notifySecurityEvent } from '../services/telegram.js';
import { strongPassword } from '../utils/password-policy.js';
import { randomInt } from 'node:crypto';
import { idleTimeoutMinutes, touchSession } from '../services/session-activity.js';

export const authRouter = Router();

const BCRYPT_ROUNDS = 10;
const OTP_TTL_MS = 15 * 60 * 1000;

const loginSchema = z.object({
  // Login accepts either the email or the display name, same as the demo build
  identifier: z.string().min(1, 'Email or username is required'),
  password: z.string().min(1, 'Password is required'),
});

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters'),
  email: z.string().trim().email('Enter a valid email address'),
  password: strongPassword,
  department: z.string().trim().optional(),
  // The 6-digit code mailed by /register/send-code. Optional only for the very first
  // account on a server without mail set up (see register below).
  code: z.string().trim().max(12).optional(),
});

// Sign-up e-mail verification (ทก. 2.3.6.1, user decision 2026-12-15)
const VERIFY_TTL_MS = 15 * 60 * 1000;
const VERIFY_RESEND_MS = 60 * 1000;
const VERIFY_MAX_ATTEMPTS = 5;

/** No active Admin yet = this server is being set up; the first account must stay possible without mail. */
const isBootstrap = async (): Promise<boolean> =>
  (await prisma.user.count({ where: { role: 'Admin', status: 'Active' } })) === 0;

// ---------------------------------------------------------------- POST /api/auth/login

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { identifier, password } = loginSchema.parse(req.body);
    const needle = identifier.trim().toLowerCase();
    const ipKey = req.ip ?? 'unknown';
    const accountKey = needle.slice(0, 120);
    // Blocked keys are refused before bcrypt runs, so a flood is also cheap for the server
    loginByIp.check(ipKey, res);
    loginByAccount.check(accountKey, res);

    // No case-insensitive unique lookup across two fields in the schema, so compare in JS
    const candidates = await prisma.user.findMany({
      // insensitive: "Non" and "non" are the same sign-in name (the JS pass below ranks the matches)
      where: {
        OR: [
          { email: { equals: needle, mode: 'insensitive' } },
          { name: { equals: identifier.trim(), mode: 'insensitive' } },
        ],
      },
    });
    const user =
      candidates.find(u => u.email.toLowerCase() === needle) ??
      candidates.find(u => u.name.toLowerCase() === needle) ??
      null;

    // Same message for unknown account and wrong password, so the endpoint cannot be
    // used to enumerate which emails exist.
    const invalid = new HttpError(401, 'Invalid email/username or password', 'BAD_CREDENTIALS');
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      loginByIp.fail(ipKey);
      loginByAccount.fail(accountKey);
      // Event log only (ทก. 2.3.11.2.2); the response stays the same for both cases
      await writeLog({
        facility: 'AUTH',
        severity: 'Warning',
        host: 'NetMonitor-Core',
        ip: req.ip ?? '',
        tag: '%AUTH-4-LOGIN_FAILED',
        message: `Failed sign-in for "${identifier.trim().slice(0, 80)}"`,
      });
      throw invalid;
    }
    if (user.status !== 'Active') {
      throw new HttpError(403, 'This account has been suspended by an administrator', 'SUSPENDED');
    }
    loginByAccount.reset(accountKey);

    const lastLogin = nowTimestamp();
    const updated = await prisma.user.update({ where: { id: user.id }, data: { lastLogin } });

    await writeLog({
      facility: 'AUTH',
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: req.ip ?? '',
      tag: '%AUTH-6-LOGIN',
      message: `${updated.name} (${updated.role}) signed in`,
    });

    // ทก. 2.3.11.2.1: tell the team the moment an account is used. The ทก. names
    // administrator accounts; the team chose to be told about every role.
    // Fire and forget, so a slow Telegram API never delays the sign-in.
    // (The setting kept its original column name, notifyAdminLogin.)
    if ((await getSettings()).notifyAdminLogin) {
      const rows: Array<[string, string]> = [
        ['บัญชี', `${updated.name} <${updated.email}>`],
        ['สิทธิ์', updated.role],
        ['IP ที่เข้าใช้', req.ip ?? '-'],
        ['เบราว์เซอร์', String(req.headers['user-agent'] ?? '-').slice(0, 160)],
        ['เวลา', lastLogin],
      ];
      // The heading names the role so an Admin sign-in stands out in the chat
      const heading = `ผู้ใช้เข้าสู่ระบบ (${updated.role})`;
      void notifySecurityEvent(heading, rows);
    }

    const token = generateToken({ sub: updated.id, role: updated.role, email: updated.email });
    touchSession(token);
    res.json({ token, user: serializeUser(updated) });
  })
);

// ---------------------------------------------------------------- POST /api/auth/register/send-code

/**
 * Mail a 6-digit code to the address someone wants to sign up with. The account is only
 * created by /register once that code comes back, which proves the mailbox is theirs.
 * The code is stored hashed and never returned in the response.
 */
authRouter.post(
  '/register/send-code',
  asyncHandler(async (req, res) => {
    const { email: rawEmail } = z.object({ email: z.string().trim().email('Enter a valid email address') }).parse(req.body);
    const email = rawEmail.toLowerCase();

    if (await prisma.user.findFirst({ where: { email } })) {
      throw new HttpError(409, 'This email is already registered', 'EMAIL_TAKEN');
    }

    if (!mailerConfigured()) {
      // First account on a fresh server: allowed without mail, otherwise nobody could ever become Admin
      if (await isBootstrap()) {
        res.json({ success: true, verificationRequired: false });
        return;
      }
      throw new HttpError(
        503,
        'Sign-up needs e-mail verification, but mail is not set up on this server. Ask an Admin to create your account.',
        'MAIL_NOT_CONFIGURED'
      );
    }

    const existing = await prisma.emailVerification.findUnique({ where: { email } });
    if (existing && Date.now() - Number(existing.sentAt) < VERIFY_RESEND_MS) {
      const wait = Math.ceil((VERIFY_RESEND_MS - (Date.now() - Number(existing.sentAt))) / 1000);
      throw new HttpError(429, `Please wait ${wait} seconds before asking for another code`, 'RESEND_TOO_SOON');
    }

    const code = String(randomInt(100000, 1000000));
    const now = Date.now();
    await prisma.emailVerification.deleteMany({ where: { email } });
    await prisma.emailVerification.create({
      data: { id: uid('ver'), email, codeHash: sha256(code), expiresAt: BigInt(now + VERIFY_TTL_MS), sentAt: BigInt(now) },
    });

    try {
      await sendMail(
        email,
        'NetMonitor: รหัสยืนยันอีเมล / e-mail verification code',
        `รหัสยืนยันอีเมลสำหรับสมัครใช้งาน NetMonitor (ใช้ได้ 15 นาที):\nYour NetMonitor sign-up verification code (valid 15 minutes):\n\n${code}\n\nถ้าคุณไม่ได้สมัคร ไม่ต้องทำอะไร / If you did not sign up, ignore this message.`
      );
    } catch (error) {
      // Let them try again straight away instead of waiting out the cooldown
      await prisma.emailVerification.deleteMany({ where: { email } });
      console.error('[mail] verification code not sent:', error instanceof Error ? error.message : error);
      throw new HttpError(502, 'The verification e-mail could not be sent. Check the address and try again.', 'MAIL_FAILED');
    }

    await writeLog({
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: req.ip ?? '',
      tag: '%AUTH-6-VERIFY_CODE_SENT',
      message: `Sign-up verification code sent to <${email}> (valid 15 minutes)`,
    });

    res.json({ success: true, verificationRequired: true });
  })
);

// ---------------------------------------------------------------- POST /api/auth/register

authRouter.post(
  '/register',
  asyncHandler(async (req, res) => {
    const { name, email, password, department, code } = registerSchema.parse(req.body);

    const existingEmail = await prisma.user.findFirst({ where: { email: email.toLowerCase() } });
    if (existingEmail) throw new HttpError(409, 'This email is already registered', 'EMAIL_TAKEN');
    const existingName = await prisma.user.findFirst({ where: { name } });
    if (existingName) throw new HttpError(409, 'This username is already taken', 'NAME_TAKEN');

    // The address must be proven with the mailed code. The only exception is the first
    // account on a server that has no mail set up.
    const lowerEmail = email.toLowerCase();
    if (mailerConfigured()) {
      if (!code) throw new HttpError(400, 'Enter the verification code sent to your e-mail', 'CODE_REQUIRED');
      const pending = await prisma.emailVerification.findUnique({ where: { email: lowerEmail } });
      if (!pending) throw new HttpError(400, 'Ask for a verification code first', 'NO_CODE');
      if (Date.now() > Number(pending.expiresAt)) {
        await prisma.emailVerification.delete({ where: { id: pending.id } });
        throw new HttpError(400, 'The verification code has expired (15 minutes). Ask for a new one.', 'CODE_EXPIRED');
      }
      if (pending.attempts >= VERIFY_MAX_ATTEMPTS) {
        await prisma.emailVerification.delete({ where: { id: pending.id } });
        throw new HttpError(429, 'Too many wrong codes. Ask for a new one.', 'TOO_MANY_ATTEMPTS');
      }
      if (pending.codeHash !== sha256(code)) {
        await prisma.emailVerification.update({ where: { id: pending.id }, data: { attempts: { increment: 1 } } });
        const left = VERIFY_MAX_ATTEMPTS - pending.attempts - 1;
        throw new HttpError(400, `Wrong verification code (${left} tries left)`, 'CODE_INVALID');
      }
      await prisma.emailVerification.delete({ where: { id: pending.id } });
    } else if (!(await isBootstrap())) {
      throw new HttpError(
        503,
        'Sign-up needs e-mail verification, but mail is not set up on this server. Ask an Admin to create your account.',
        'MAIL_NOT_CONFIGURED'
      );
    }

    // Bootstrap policy: the first account, or the first one when no Admin is left, is an Admin.
    // Everyone else who signs up on their own starts as a read-only Viewer (user decision
    // 2026-12-15); an Admin raises the role on the Users page when it is needed.
    const adminCount = await prisma.user.count({ where: { role: 'Admin', status: 'Active' } });
    const role = adminCount === 0 ? 'Admin' : 'Viewer';

    const now = nowTimestamp();
    const user = await prisma.user.create({
      data: {
        id: uid('usr'),
        name,
        email: email.toLowerCase(),
        passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
        role,
        department: department?.trim() || 'Operations',
        status: 'Active',
        createdAt: now,
        lastLogin: now,
        ...DEFAULT_PERMISSIONS[role],
      },
    });

    await writeLog({
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: req.ip ?? '',
      tag: '%AUTH-5-REGISTER',
      message: `New account registered: ${user.name} <${user.email}> assigned role ${role}`,
    });

    res.status(201).json({
      token: generateToken({ sub: user.id, role: user.role, email: user.email }),
      user: serializeUser(user),
      assignedRole: role,
    });
  })
);

// ---------------------------------------------------------------- POST /api/auth/activity

/**
 * The browser calls this while someone is using the page (mouse, keyboard), at most every
 * 30 s. Being a POST, requireAuth records it as activity. Answers with the idle timeout so
 * the page can warn before it signs out.
 */
authRouter.post(
  '/activity',
  requireAuth,
  asyncHandler(async (_req, res) => {
    res.json({ idleTimeoutMinutes: await idleTimeoutMinutes() });
  })
);

// ---------------------------------------------------------------- GET /api/auth/me

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json({ user: serializeUser(req.user!) });
  })
);

// ---------------------------------------------------------------- POST /api/auth/change-password

authRouter.post(
  '/change-password',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res) => {
    const schema = z.object({
      currentPassword: z.string().min(1),
      newPassword: strongPassword,
    });
    const { currentPassword, newPassword } = schema.parse(req.body);
    const user = req.user!;

    // A stolen token must not be able to guess the current password without limit
    const guessKey = `pw:${user.id}`;
    loginByAccount.check(guessKey, res);
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
      loginByAccount.fail(guessKey);
      throw new HttpError(401, 'Current password is incorrect', 'BAD_CREDENTIALS');
    }
    loginByAccount.reset(guessKey);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await bcrypt.hash(newPassword, BCRYPT_ROUNDS) },
    });
    await writeLog({
      facility: 'AUTH',
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: req.ip ?? '',
      tag: '%AUTH-5-PASSWORD_CHANGED',
      message: `${user.name} (${user.role}) changed their password`,
    });
    res.json({ success: true });
  })
);

// ---------------------------------------------------------------- password reset

/**
 * Issue a one-time code and mail it to the account's own address.
 *
 * The code never appears in the response. The answer is the same whether or not the
 * account exists, and mail is sent without waiting so timing does not tell either.
 */
authRouter.post(
  '/forgot-password',
  asyncHandler(async (req, res) => {
    const { email } = z.object({ email: z.string().trim().email('Enter a valid email address') }).parse(req.body);
    // Each request can send a mail, so every call counts, not only failures
    forgotByIp.check(req.ip ?? 'unknown', res);
    forgotByIp.fail(req.ip ?? 'unknown');
    // Checked before the lookup, so this answer says nothing about the account
    if (!mailerConfigured()) {
      throw new HttpError(503, 'Password reset mail is not set up. Ask an Admin to reset your password.', 'MAIL_NOT_CONFIGURED');
    }
    const user = await prisma.user.findFirst({ where: { email: email.toLowerCase() } });
    if (!user) {
      res.json({ success: true });
      return;
    }

    const otp = otpCode();
    const expiresAt = Date.now() + OTP_TTL_MS;

    // Only one live code per account
    await prisma.passwordReset.deleteMany({ where: { userId: user.id } });
    await prisma.passwordReset.create({
      data: { id: uid('rst'), userId: user.id, otpHash: sha256(otp), expiresAt: BigInt(expiresAt) },
    });

    await writeLog({
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: req.ip ?? '',
      tag: '%AUTH-5-RESET_REQUESTED',
      message: `Password reset code issued for <${user.email}> (valid 15 minutes)`,
    });

    void sendMail(
      user.email,
      'NetMonitor: รหัสรีเซ็ตรหัสผ่าน / password reset code',
      `รหัสรีเซ็ตรหัสผ่านของคุณ (ใช้ได้ 15 นาที):\nYour password reset code (valid 15 minutes):\n\n${otp}\n\nถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร / If you did not ask for this, ignore this message.`
    ).catch(async error => {
      console.error('[mail] password reset not sent:', error instanceof Error ? error.message : error);
      await writeLog({
        severity: 'Warning',
        host: 'NetMonitor-Core',
        ip: '',
        tag: '%AUTH-4-RESET_MAIL_FAILED',
        message: `Password reset mail to <${user.email}> could not be sent`,
      }).catch(() => {});
    });

    res.json({ success: true });
  })
);

authRouter.post(
  '/reset-password',
  asyncHandler(async (req, res) => {
    const schema = z.object({
      email: z.string().trim().email(),
      otp: z.string().trim().min(1, 'Enter the code from the previous step'),
      newPassword: strongPassword,
    });
    const { email, otp, newPassword } = schema.parse(req.body);
    const ipKey = req.ip ?? 'unknown';
    const emailKey = email.toLowerCase();
    resetCodeByIp.check(ipKey, res);
    resetCodeByEmail.check(emailKey, res);

    const user = await prisma.user.findFirst({ where: { email: emailKey } });
    if (!user) throw new HttpError(404, 'No active password reset request found for this email', 'NO_REQUEST');

    const request = await prisma.passwordReset.findFirst({
      // MongoDB: a fresh row has no usedAt field at all, and Prisma's `usedAt: null` only
      // matches an explicit null, so without isSet:false no request was ever found
      where: { userId: user.id, OR: [{ usedAt: null }, { usedAt: { isSet: false } }] },
      orderBy: { expiresAt: 'desc' },
    });
    if (!request) {
      // Most often the code already worked (a second click, or an earlier attempt that
      // went through): say so, rather than claim no code was ever requested
      const used = await prisma.passwordReset.findFirst({ where: { userId: user.id, usedAt: { not: null } } });
      if (used) {
        throw new HttpError(
          400,
          'This code has already been used. If the password was just changed, sign in with the new one; otherwise request a new code.',
          'OTP_USED'
        );
      }
      throw new HttpError(404, 'No active password reset request found for this email', 'NO_REQUEST');
    }

    if (Date.now() > Number(request.expiresAt)) {
      await prisma.passwordReset.delete({ where: { id: request.id } });
      throw new HttpError(400, 'OTP code has expired (15-minute limit). Please request a new code.', 'OTP_EXPIRED');
    }

    if (request.otpHash !== sha256(otp.trim().toUpperCase())) {
      resetCodeByIp.fail(ipKey);
      resetCodeByEmail.fail(emailKey);
      throw new HttpError(400, 'Invalid or expired OTP code', 'OTP_INVALID');
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await bcrypt.hash(newPassword, BCRYPT_ROUNDS) },
    });
    await prisma.passwordReset.update({ where: { id: request.id } , data: { usedAt: nowTimestamp() } });

    await writeLog({
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: req.ip ?? '',
      tag: '%AUTH-5-PASSWORD_RESET',
      message: `Password reset completed for <${user.email}>`,
    });

    res.json({ success: true });
  })
);
