import type { NextFunction, Request, Response } from 'express';

/**
 * Baseline response headers (what `helmet` would add, without a new dependency).
 *
 * No Content-Security-Policy on purpose: the app loads Google Fonts and floor plans are
 * base64 images, so a policy needs testing in a real browser first. `frame-ancestors`
 * alone is safe and stops the app being embedded in someone else's page.
 */
export const securityHeaders = (_req: Request, res: Response, next: NextFunction): void => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Only meaningful over HTTPS (Funnel terminates TLS); browsers ignore it on plain HTTP
  res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
};
