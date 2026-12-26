import { createHmac } from 'node:crypto';

export function signedPayment(secret: string, eventId: string, orderId: string, amount: number, timestamp: number) {
  const body = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const signature = createHmac('sha256', secret).update(String(timestamp) + '.').update(body).digest('hex');
  return { body, header: 't=' + timestamp + ',v1=' + signature };
}

export function latency(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]!) : null;
  return { samples: sorted.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
}

export function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function createLimiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function limited<T>(call: () => Promise<T>): Promise<T> {
    if (active < limit) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await call();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
