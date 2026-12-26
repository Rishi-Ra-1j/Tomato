import { OrderStatus, PaymentStatus } from '@prisma/client';
import { createDelayClassifier, type DelayFacts } from '../src/support/delay';

const at = Date.parse('2026-01-01T12:00:00Z');
function ago(seconds: number) {
  return new Date(at - seconds * 1000);
}
const thresholds = {
  DELAY_PAYMENT_PENDING_SECONDS: 300,
  DELAY_RESTAURANT_SECONDS: 1800,
  DELAY_RIDER_UNAVAILABLE_SECONDS: 60,
  DELAY_PICKUP_SECONDS: 600,
  DELAY_DELIVERY_SECONDS: 300,
  RIDER_OFFLINE_THRESHOLD_SECONDS: 60,
};
const classify = createDelayClassifier(thresholds, () => at);
const facts: DelayFacts = {
  status: OrderStatus.PLACED, paymentStatus: PaymentStatus.PENDING, assigned: false,
  riderOnline: null, lastSeenAt: null, createdAt: ago(0), acceptedAt: null, readyAt: null,
  assignedAt: null, expectedArrivalAt: null,
};

test.each([
  ['PAYMENT_PENDING', OrderStatus.PLACED, 'createdAt', 'created_at', 300, false],
  ['RESTAURANT_DELAY', OrderStatus.ACCEPTED, 'acceptedAt', 'accepted_at', 1800, false],
  ['RIDER_UNAVAILABLE', OrderStatus.READY, 'readyAt', 'ready_at', 60, false],
  ['PICKUP_DELAY', OrderStatus.READY, 'assignedAt', 'assigned_at', 600, true],
  ['DELIVERY_DELAY', OrderStatus.PICKED_UP, 'expectedArrivalAt', 'expected_arrival_at', 300, true],
] as const)('classifies %s only after the strict boundary', (reason, status, field, apiField, seconds, assigned) => {
  const input = { ...facts, status, assigned, riderOnline: assigned ? true : null };
  expect(classify({ ...input, [field]: ago(seconds - 0.001) }).reason).toBe('NO_DELAY');
  expect(classify({ ...input, [field]: ago(seconds) }).reason).toBe('NO_DELAY');
  expect(classify({ ...input, [field]: ago(seconds + 0.001) })).toMatchObject({
    reason, evidence: {
      timestamp_field: apiField, timestamp: ago(seconds + 0.001).toISOString(),
      elapsed_seconds: seconds + 0.001, threshold_seconds: seconds,
    },
  });
});

test('confirmed offline takes precedence over both pickup and delivery delay', () => {
  const active = { ...facts, assigned: true, riderOnline: false, assignedAt: ago(601), expectedArrivalAt: ago(301) };
  expect(classify({ ...active, status: OrderStatus.READY, lastSeenAt: ago(60) })).toMatchObject({
    reason: 'RIDER_OFFLINE', evidence: { timestamp_field: 'rider_last_seen_at', elapsed_seconds: 60 },
  });
  expect(classify({ ...active, status: OrderStatus.PICKED_UP })).toMatchObject({
    reason: 'RIDER_OFFLINE', evidence: { timestamp: null, elapsed_seconds: null },
  });
});

test('preserves proven database delays during a Redis outage', () => {
  const active = { ...facts, assigned: true, riderOnline: null };
  expect(classify({ ...active, status: OrderStatus.READY, assignedAt: ago(601) }).reason).toBe('PICKUP_DELAY');
  expect(classify({ ...active, status: OrderStatus.PICKED_UP, expectedArrivalAt: ago(301) }).reason).toBe('DELIVERY_DELAY');
  expect(classify({ ...active, status: OrderStatus.READY, assignedAt: ago(600) }).reason).toBe('UNKNOWN');
});

test('missing lifecycle evidence or a missing arrival baseline yields unknown', () => {
  const pickedUp = { ...facts, status: OrderStatus.PICKED_UP, assigned: true, riderOnline: true };
  expect(classify(pickedUp)).toMatchObject({ reason: 'UNKNOWN', evidence: { timestamp_field: 'expected_arrival_at' } });
  expect(classify({ ...facts, status: OrderStatus.READY }).reason).toBe('UNKNOWN');
  expect(classify({ ...pickedUp, expectedArrivalAt: ago(-600) }).reason).toBe('NO_DELAY');
});

test.each([OrderStatus.DELIVERED, OrderStatus.CANCELLED])('terminal %s has no active delay', status => {
  expect(classify({ ...facts, status, assigned: true, riderOnline: false, expectedArrivalAt: ago(7000) }).reason).toBe('NO_DELAY');
});

test('a paid order awaiting acceptance is not delayed merely because it is old', () => {
  expect(classify({ ...facts, paymentStatus: PaymentStatus.PAID, createdAt: ago(1000) }).reason).toBe('NO_DELAY');
});
