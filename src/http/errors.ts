import type { ErrorRequestHandler } from 'express';
import type { Logger } from 'pino';

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, _request, response, next) => {
    if (response.headersSent) {
      return next(error);
    }

    if (error instanceof HttpError) {
      response.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }

    const parserType = typeof error === 'object' && error !== null && 'type' in error ? error.type : null;
    if (parserType === 'entity.parse.failed' || parserType === 'entity.too.large' ||
        parserType === 'encoding.unsupported' || parserType === 'charset.unsupported' ||
        parserType === 'request.size.invalid' || parserType === 'request.aborted') {
      response.status(400).json({ error: { code: 'INVALID_BODY', message: 'Invalid JSON request body' } });
      return;
    }

    logger.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Unhandled request error');
    response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  };
}
