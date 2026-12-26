import { OrderStatus, PaymentStatus } from '@prisma/client';
import type { Config } from '../config';
import { isTerminal } from '../tracking/service';

export const delayReasons = [
  'PAYMENT_PENDING', 'RESTAURANT_DELAY', 'RIDER_UNAVAILABLE', 'RIDER_OFFLINE',
  'PICKUP_DELAY', 'DELIVERY_DELAY', 'NO_DELAY', 'UNKNOWN',
] as const;
export type DelayReason = typeof delayReasons[number];
type TimedReason = 'PAYMENT_PENDING' | 'RESTAURANT_DELAY' | 'RIDER_UNAVAILABLE' | 'PICKUP_DELAY' | 'DELIVERY_DELAY';
export type DelayFacts = {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  assigned: boolean;
  riderOnline: boolean | null;
  lastSeenAt: Date | null;
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  expectedArrivalAt: Date | null;
};

type Settings = Pick<Config,
  'DELAY_PAYMENT_PENDING_SECONDS' | 'DELAY_RESTAURANT_SECONDS' | 'DELAY_RIDER_UNAVAILABLE_SECONDS' |
  'DELAY_PICKUP_SECONDS' | 'DELAY_DELIVERY_SECONDS' | 'RIDER_OFFLINE_THRESHOLD_SECONDS'>;

export function createDelayClassifier(settings: Settings, clock = Date.now) {
  return function classify(facts: DelayFacts) {
    const now = clock();
    const result = (
      reason: DelayReason, explanation: string, timestampField: string | null = null,
      timestamp: Date | null = null, threshold: number | null = null,
    ) => ({
      reason,
      evidence: {
        status: facts.status,
        payment_status: facts.paymentStatus,
        assigned: facts.assigned,
        rider_online: facts.riderOnline,
        timestamp_field: timestampField,
        timestamp: timestamp?.toISOString() ?? null,
        elapsed_seconds: timestamp === null ? null : Math.max(0, (now - timestamp.getTime()) / 1000),
        threshold_seconds: threshold,
        explanation,
      },
    });

    const activeRider = facts.assigned && (facts.status === OrderStatus.READY || facts.status === OrderStatus.PICKED_UP);
    const timed = (
      reason: TimedReason, explanation: string, field: string, at: Date | null, threshold: number,
    ) => {
      if (!at) return result('UNKNOWN', 'Required lifecycle timestamp is unavailable', field, null, threshold);
      if (now - at.getTime() > threshold * 1000) return result(reason, explanation, field, at, threshold);
      if (activeRider && facts.riderOnline === null) {
        return result('UNKNOWN', 'Rider location availability could not be confirmed', field, at, threshold);
      }
      return result('NO_DELAY', 'The configured delay threshold has not been exceeded', field, at, threshold);
    };

    if (isTerminal(facts.status)) return result('NO_DELAY', 'There is no active delay on a terminal order');
    if (activeRider && facts.riderOnline === false) {
      return result(
        'RIDER_OFFLINE', facts.lastSeenAt ? 'Last rider location is stale' : 'No rider location was found',
        'rider_last_seen_at', facts.lastSeenAt, settings.RIDER_OFFLINE_THRESHOLD_SECONDS,
      );
    }

    switch (facts.status) {
      case OrderStatus.PLACED:
        return facts.paymentStatus === PaymentStatus.PENDING
          ? timed('PAYMENT_PENDING', 'Payment remains pending', 'created_at', facts.createdAt, settings.DELAY_PAYMENT_PENDING_SECONDS)
          : result('NO_DELAY', 'No configured delay condition applies to the paid order before restaurant acceptance');
      case OrderStatus.ACCEPTED:
        return timed('RESTAURANT_DELAY', 'The restaurant has not marked the order ready',
          'accepted_at', facts.acceptedAt, settings.DELAY_RESTAURANT_SECONDS);
      case OrderStatus.READY:
        return facts.assigned
          ? timed('PICKUP_DELAY', 'The assigned rider has not picked up the order',
            'assigned_at', facts.assignedAt, settings.DELAY_PICKUP_SECONDS)
          : timed('RIDER_UNAVAILABLE', 'The ready order is waiting for rider assignment',
            'ready_at', facts.readyAt, settings.DELAY_RIDER_UNAVAILABLE_SECONDS);
      case OrderStatus.PICKED_UP:
        return facts.assigned
          ? timed('DELIVERY_DELAY', 'The order is beyond its expected arrival baseline',
            'expected_arrival_at', facts.expectedArrivalAt, settings.DELAY_DELIVERY_SECONDS)
          : result('UNKNOWN', 'A picked-up order has no rider assignment');
      default:
        return result('UNKNOWN', 'The order phase is unavailable');
    }
  };
}

export type DelayClassification = ReturnType<ReturnType<typeof createDelayClassifier>>;
