import { OrderStatus, PaymentStatus } from '@prisma/client';
import { isTerminal } from '../tracking/service';
import type { DelayReason } from './delay';
import type { OrderEvidence } from './evidence';

export type AnswerFocus = 'status' | 'tracking' | 'delay';
const delayText: Record<DelayReason, string> = {
  PAYMENT_PENDING: 'Payment is taking longer than expected.',
  RESTAURANT_DELAY: 'The restaurant has been preparing your order longer than expected.',
  RIDER_UNAVAILABLE: 'Your order has been waiting for a rider longer than expected.',
  RIDER_OFFLINE: 'The assigned rider has no recent location update.',
  PICKUP_DELAY: 'Pickup is taking longer than expected.',
  DELIVERY_DELAY: 'Delivery has passed the original estimated arrival by more than the delay threshold.',
  NO_DELAY: 'No active delay has been detected.',
  UNKNOWN: 'There is not enough information to assess delays right now.',
};

export function renderAnswer(facts: OrderEvidence, focus: AnswerFocus = 'status'): string {
  const { status, payment_status: payment, dispatch_status: dispatch } = facts.status;
  const assigned = dispatch === 'ASSIGNED';
  const stages: Record<OrderStatus, string> = {
    PLACED: payment === PaymentStatus.PENDING
      ? 'Your order has been placed and is awaiting payment confirmation.'
      : 'Your payment is confirmed and the restaurant has yet to accept your order.',
    ACCEPTED: 'The restaurant is preparing your order.',
    READY: assigned
      ? 'Your order is ready and a rider has been assigned for pickup.'
      : 'Your order is ready and waiting for a rider.',
    PICKED_UP: 'The rider has picked up your order for delivery.',
    DELIVERED: 'Your order has been delivered.',
    CANCELLED: 'Your order was cancelled.',
  };
  if (isTerminal(status)) return stages[status];

  const eta = facts.tracking.eta_seconds;
  const tracking = eta === null
    ? 'An arrival estimate is currently unavailable.'
    : eta < 60 ? 'Estimated arrival is less than a minute away.'
      : `Estimated arrival is about ${Math.ceil(eta / 60)} minutes away.`;
  const delay = delayText[facts.delay.reason];
  const sentences = focus === 'tracking' ? [stages[status], tracking, delay]
    : focus === 'delay' ? [delay, stages[status], tracking]
      : [stages[status], delay, tracking];
  return sentences.join(' ');
}
