import { createHmac } from 'node:crypto';
import { createLimiter, latency, seededRandom, signedPayment } from '../scripts/simulator-utils';

test('latency uses nearest-rank percentiles and has no fabricated empty samples', () => {
  expect(latency([])).toEqual({ samples: 0, p50: null, p95: null, p99: null, max: null });
  expect(latency(Array.from({ length: 100 }, (_, index) => 100 - index)))
    .toEqual({ samples: 100, p50: 50, p95: 95, p99: 99, max: 100 });
});

test('the random seed reproduces movement inputs and payment signs the exact body', () => {
  const a = seededRandom(17);
  const b = seededRandom(17);
  expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  const { body, header } = signedPayment('test-fixture', 'event', 'order', 125.5, 42);
  expect(JSON.parse(body)).toEqual({ id: 'event', type: 'payment.succeeded', data: { order_id: 'order', amount: 125.5 } });
  expect(header).toBe('t=42,v1=' + createHmac('sha256', 'test-fixture').update('42.' + body).digest('hex'));
});

test('the request limiter caps concurrency and releases the slot when a call fails', async () => {
  const limit = createLimiter(2);
  let active = 0;
  let peak = 0;
  const settled = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => limit(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (!index) throw new Error('fixture');
    return index;
  })));
  expect(peak).toBe(2);
  expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(9);
});
