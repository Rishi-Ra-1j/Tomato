import express from 'express';
import type { Request } from 'express';
import { HttpError } from './errors';

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export const rawJson = express.json({
  limit: '100kb',
  inflate: false,
  verify(request, _response, body, encoding) {
    if (encoding !== 'utf-8') throw new HttpError(400, 'INVALID_BODY', 'JSON must use UTF-8');
    (request as RawBodyRequest).rawBody = Buffer.from(body);
  },
});
