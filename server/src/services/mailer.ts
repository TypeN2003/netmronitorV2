import nodemailer from 'nodemailer';
import { env } from '../env.js';

/**
 * Plain-text account mail: password-reset codes and sign-up verification codes (ทก. 2.3.6.1).
 * Not a notification channel; alerts go to Telegram. Configured in server/.env.
 */
export const mailerConfigured = (): boolean =>
  Boolean(env.smtp.host && env.smtp.user && env.smtp.pass);

export const sendMail = async (to: string, subject: string, text: string): Promise<void> => {
  const transport = nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.port === 465,
    auth: { user: env.smtp.user, pass: env.smtp.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  await transport.sendMail({ from: env.smtp.from || env.smtp.user, to, subject, text });
};
