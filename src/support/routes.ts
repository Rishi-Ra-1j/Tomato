import { Role } from '@prisma/client';
import { json, Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/tokens';
import type { Config } from '../config';
import { validate } from '../http/validation';
import type { SupportEvidence } from './evidence';
import type { SupportProvider } from './gemini';
import { createSupportWorkflow } from './workflow';

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const question = z.object({
  order_id: uuid,
  question: z.string().trim().min(1).max(1000),
}).strict();

export function supportRoutes(
  authenticate: RequestHandler, evidence: SupportEvidence, config: Config, provider?: SupportProvider,
  allowDemoSupport?: (customerId: string) => void,
) {
  const router = Router();
  const ask = createSupportWorkflow(evidence, config, provider);
  router.post('/support/ask', authenticate, requireRole(Role.CUSTOMER), json({ limit: '100kb' }), async (request, response) => {
    const input = validate(question, request.body);
    if (request.actor!.demo) allowDemoSupport?.(request.actor!.id);
    response.json(await ask({ orderId: input.order_id, customerId: request.actor!.id }, input.question));
  });
  router.get('/admin/orders/:id/delay', authenticate, requireRole(Role.ADMIN), async (request, response) => {
    const id = validate(uuid, request.params.id);
    const current = await evidence.read(id);
    response.json({ order_id: id, delay_reason: current.delay.reason, evidence: current.delay.evidence });
  });
  return router;
}
