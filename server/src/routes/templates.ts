import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import {
  HttpError,
  authorOf,
  requireAuth,
  requireOperator,
  requirePermission,
  type AuthedRequest,
} from '../middleware/auth.js';
import { uid } from '../utils/id.js';
import { nowTimestamp } from '../utils/time.js';
import { serializeConfigTemplate } from '../services/serialize.js';
import { ensureBuiltinTemplates } from '../services/config-templates.js';
import { writeLog } from '../services/logs.js';

/**
 * Config templates (ทก. 2.3.8.3): starting configurations picked in the Config import
 * dialog. Same audience as Backup / Config import: Admin and Engineer.
 *
 * When the table is empty the built-in set is written back, so the dialog is never
 * left without a starting point.
 */
export const templatesRouter = Router();
templatesRouter.use(requireAuth, requireOperator);
const canEdit = requirePermission('canImportConfig');

const FORMATS = ['cisco_ios', 'fortios', 'json', 'generic'] as const;

const templateSchema = z.object({
  name: z.string().trim().min(1, 'Template name is required').max(160),
  description: z.string().trim().max(500).optional(),
  deviceType: z.string().trim().max(60).optional(),
  vendor: z.string().trim().max(120).optional(),
  format: z.enum(FORMATS).optional(),
  content: z.string().min(1, 'Template content is empty').max(500_000),
});

templatesRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    await ensureBuiltinTemplates();
    const templates = await prisma.configTemplate.findMany({ orderBy: { name: 'asc' } });
    res.json(templates.map(serializeConfigTemplate));
  })
);

templatesRouter.post(
  '/',
  canEdit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = templateSchema.parse(req.body);
    if (await prisma.configTemplate.findUnique({ where: { name: input.name } })) {
      throw new HttpError(409, 'A template with this name already exists', 'NAME_TAKEN');
    }
    const now = nowTimestamp();
    const template = await prisma.configTemplate.create({
      data: { id: uid('tpl'), ...input, createdBy: authorOf(req.user!), createdAt: now, updatedAt: now },
    });
    await writeLog({
      facility: 'CONFIG',
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%NETMON-6-TEMPLATE_SAVED',
      message: `${authorOf(req.user!)} created config template "${template.name}"`,
    });
    res.status(201).json(serializeConfigTemplate(template));
  })
);

templatesRouter.patch(
  '/:id',
  canEdit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = templateSchema.partial().parse(req.body);
    const existing = await prisma.configTemplate.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Template not found', 'NOT_FOUND');
    if (input.name && input.name !== existing.name && (await prisma.configTemplate.findUnique({ where: { name: input.name } }))) {
      throw new HttpError(409, 'A template with this name already exists', 'NAME_TAKEN');
    }
    const template = await prisma.configTemplate.update({
      where: { id: existing.id },
      data: { ...input, updatedAt: nowTimestamp() },
    });
    await writeLog({
      facility: 'CONFIG',
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%NETMON-6-TEMPLATE_SAVED',
      message: `${authorOf(req.user!)} edited config template "${template.name}"`,
    });
    res.json(serializeConfigTemplate(template));
  })
);

templatesRouter.delete(
  '/:id',
  canEdit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const existing = await prisma.configTemplate.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Template not found', 'NOT_FOUND');
    await prisma.configTemplate.delete({ where: { id: existing.id } });
    await writeLog({
      facility: 'CONFIG',
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%NETMON-5-TEMPLATE_DELETED',
      message: `${authorOf(req.user!)} deleted config template "${existing.name}"`,
    });
    res.json({ success: true });
  })
);
