import { Role } from '@prisma/client';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/tokens';
import { HttpError } from '../http/errors';
import { validate } from '../http/validation';
import type { DispatchService } from './service';

const uuid = z.string().uuid().transform(value => value.toLowerCase());

export function offerRoutes(dispatch: DispatchService, authenticate: RequestHandler) {
  const router = Router();
  const ownsRider: RequestHandler = (request, _response, next) => {
    const id = validate(uuid, request.params.id);
    if (id !== request.actor!.id.toLowerCase()) throw new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
    next();
  };

  router.get('/:id/offers', authenticate, requireRole(Role.RIDER), ownsRider, async (request, response) => {
    response.json({ offers: await dispatch.list(request.actor!.id) });
  });

  router.post('/:id/offers/:offerId/accept', authenticate, requireRole(Role.RIDER), ownsRider, async (request, response) => {
    response.json(await dispatch.accept(validate(uuid, request.params.offerId), request.actor!.id.toLowerCase()));
  });
  return router;
}
