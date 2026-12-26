import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { auditSimulation } from './simulator-audit';
import { createLimiter, latency, seededRandom, signedPayment } from './simulator-utils';

const int = (max: number, fallback: number, min = 1) => z.coerce.number().int().min(min).max(max).default(fallback);
const settings = z.object({
  SIM_BASE_URL: z.string().url().refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }).default('http://127.0.0.1:3000'),
  SIM_ORDERS: int(10000, 200),
  SIM_RIDERS: int(1000, 100),
  SIM_RESTAURANTS: int(1000, 10),
  SIM_CUSTOMERS: int(1000, 50),
  SIM_CAPACITY: int(1000, 2),
  SIM_LOCATION_MS: int(59000, 5000),
  SIM_TIMEOUT_MS: int(3600000, 120000),
  SIM_REQUEST_TIMEOUT_MS: int(60000, 8000),
  SIM_CONCURRENCY: int(200, 30),
  SIM_SEED: int(4294967295, 42, 0),
  SIM_LAT: z.coerce.number().min(-85).max(85).default(25.5941),
  SIM_LNG: z.coerce.number().min(-180).max(180).default(85.1376),
  SIM_PICKUP_MS: int(600000, 250, 0),
  SIM_DELIVERY_MS: int(600000, 500, 0),
  SIM_POLL_MS: int(60000, 400),
  SIM_EXPIRE_OFFER: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  SIM_COMPLETION_TARGET: z.coerce.number().gt(0).max(1).default(1),
});

type Actor = { id: string; token: string };
type Rider = Actor & { capacity: number };
type Offer = { offer_id: string; order_id: string };
type OrderResponse = { id: string; total: number; ready_at?: string; assigned_at?: string; status: string; rider_id: string | null };
type OrderRun = { id: string; total: number; readyAt?: string; riderId?: string; pickedUp?: boolean; delivered?: boolean };
class RequestFailure extends Error {
  constructor(readonly operation: string, readonly status: number, readonly code?: string) { super(operation); }
}

async function main() {
  const checked = settings.safeParse(process.env);
  if (!checked.success) throw new Error('Invalid simulator settings: ' + checked.error.issues.map(issue => issue.path.join('.')).join(', '));
  const config = checked.data;
  if (config.SIM_EXPIRE_OFFER && config.SIM_RIDERS < 2) throw new Error('Expiration scenario needs at least two riders');
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret?.trim()) throw new Error('PAYMENT_WEBHOOK_SECRET is required');

  const started = performance.now();
  const controller = new AbortController();
  const signal = controller.signal;
  const stop = setTimeout(() => controller.abort('timeout'), config.SIM_TIMEOUT_MS);
  const interrupt = () => controller.abort('SIGINT');
  process.once('SIGINT', interrupt);
  const limit = createLimiter(config.SIM_CONCURRENCY);
  const random = seededRandom(config.SIM_SEED);
  const runId = randomUUID();
  const requestTimes: number[] = [];
  const requestsByOperation: Record<string, number> = {};
  const unexpectedErrors: Record<string, number> = {};
  const expectedConflicts = { paymentReplay: 0, offerRace: 0, expiredAcceptance: 0 };
  const orders = new Map<string, OrderRun>();
  const dispatchTimes: number[] = [];
  let riders: Rider[] = [];
  let paid = 0, accepted = 0, ready = 0, pickedUp = 0, delivered = 0;
  let offersAccepted = 0, duplicateAssignments = 0, capacityViolations = 0, expiredAccepted = 0, paymentReplayViolations = 0;
  let locationSuccess = 0, locationFailed = 0;
  let intakeDone = false;
  let held: { rider: Rider; offer: Offer; rejected: boolean } | undefined;

  function record(error: unknown, operation: string) {
    if (signal.aborted) return;
    const label = error instanceof RequestFailure ? error.operation + ':' + error.status : operation;
    unexpectedErrors[label] = (unexpectedErrors[label] ?? 0) + 1;
  }
  function complete() {
    if (intakeDone && delivered >= Math.ceil(config.SIM_ORDERS * config.SIM_COMPLETION_TARGET)
      && (!config.SIM_EXPIRE_OFFER || held?.rejected)) controller.abort('completed');
  }
  function move(lat: number, lng: number) {
    return {
      lat: Math.max(-85.05, Math.min(85.05, lat)),
      lng: ((lng + 540) % 360) - 180,
    };
  }
  async function request<T>(
    operation: string, path: string, method = 'GET', token?: string, body?: string, headers = {}, retry = false,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await limit(async () => {
          signal.throwIfAborted();
          const at = performance.now();
          try {
            const result = await fetch(config.SIM_BASE_URL.replace(/\/$/, '') + path, {
              method, body, redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(config.SIM_REQUEST_TIMEOUT_MS)]),
              headers: { ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
            });
            const data = await result.json();
            if (!result.ok) throw new RequestFailure(operation, result.status, data?.error?.code);
            return data as T;
          } catch (error) {
            if (error instanceof RequestFailure) throw error;
            throw new RequestFailure(operation, 0);
          } finally {
            requestTimes.push(performance.now() - at);
            requestsByOperation[operation] = (requestsByOperation[operation] ?? 0) + 1;
          }
        });
      } catch (error) {
        if (!retry || attempt >= 1 || !(error instanceof RequestFailure) || (error.status !== 0 && error.status < 500)) throw error;
        await sleep(75, undefined, { signal });
      }
    }
  }
  function transition(orderId: string, actor: Actor, status: string) {
    return request<OrderResponse>(status, '/api/orders/' + orderId + '/status', 'POST', actor.token, JSON.stringify({ status }));
  }
  async function create(index: number, customer: Actor, restaurant: Actor, destination: {lat: number; lng: number}) {
    try {
      const entry = await request<OrderResponse>('create', '/api/orders', 'POST', customer.token,
        JSON.stringify({ restaurant_id: restaurant.id, items: [{ name: 'Simulator meal', quantity: 1, price: 125.5 }],
          delivery_location: destination }), { 'Idempotency-Key': runId + '-' + index }, true);
      const order: OrderRun = { id: entry.id, total: entry.total };
      orders.set(order.id, order);
      const event = signedPayment(secret!, runId + '-' + index, order.id, order.total, Math.floor(Date.now() / 1000));
      const pay = () => request('payment', '/api/payments/webhook', 'POST', undefined, event.body, { 'X-Signature': event.header });
      await pay();
      paid++;
      // A single explicit duplicate probes replay behavior without doubling the workload traffic.
      if (index === 0) {
        try {
          await pay();
          paymentReplayViolations++;
        } catch (error) {
          if (!(error instanceof RequestFailure) || error.status !== 409 || error.code !== 'PAYMENT_CONFLICT') throw error;
          expectedConflicts.paymentReplay++;
        }
      }
      await transition(order.id, restaurant, 'ACCEPTED');
      accepted++;
      const result = await transition(order.id, restaurant, 'READY');
      order.readyAt = result.ready_at;
      ready++;
    } catch (error) { record(error, 'intake'); }
  }
  async function locations(rider: Rider, phase: number) {
    let tick = 0;
    while (!signal.aborted) {
      const angle = phase + tick++ * 0.13;
      const point = move(config.SIM_LAT + Math.sin(angle) * .003, config.SIM_LNG + Math.cos(angle) * .003);
      const at = performance.now();
      try {
        await request('location', '/api/riders/' + rider.id + '/location', 'POST', rider.token, JSON.stringify(point));
        locationSuccess++;
      } catch (error) {
        if (!signal.aborted) locationFailed++;
        record(error, 'location');
      }
      await sleep(Math.max(1, config.SIM_LOCATION_MS - (performance.now() - at)), undefined, { signal });
    }
  }
  async function riderWork(rider: Rider) {
    const work = new Map<string, { order: OrderRun; due: number }>();
    const observed = new Set<string>();
    const acceptOffer = (offer: Offer) => request<{ order_id: string; rider_id: string; offer_id: string; status: string }>(
      'offer_accept', '/api/riders/' + rider.id + '/offers/' + offer.offer_id + '/accept', 'POST', rider.token,
      undefined, {}, true,
    );
    while (!signal.aborted) {
      for (const [id, job] of work) {
        if (performance.now() < job.due) continue;
        try {
          if (!job.order.pickedUp) {
            const row = await transition(id, rider, 'PICKED_UP');
            job.order.pickedUp = true;
            pickedUp++;
            const ms = Date.parse(row.assigned_at ?? '') - Date.parse(row.ready_at ?? job.order.readyAt ?? '');
            if (Number.isFinite(ms) && ms >= 0) dispatchTimes.push(ms);
            job.due = performance.now() + config.SIM_DELIVERY_MS;
          } else {
            await transition(id, rider, 'DELIVERED');
            job.order.delivered = true;
            delivered++;
            work.delete(id);
            complete();
          }
        } catch (error) {
          record(error, 'delivery');
          // Retain the unresolved slot in observed capacity, but avoid looping a failed mutation.
          job.due = Infinity;
        }
      }
      if (signal.aborted) break;
      try {
        const { offers } = await request<{ offers: Offer[] }>('offer_list', '/api/riders/' + rider.id + '/offers',
          'GET', rider.token, undefined, {}, true);
        if (held?.rider.id === rider.id && !held.rejected && !offers.some(offer => offer.offer_id === held?.offer.offer_id)) {
          try {
            await acceptOffer(held.offer);
            expiredAccepted++;
            controller.abort('expired offer accepted');
          } catch (error) {
            if (!(error instanceof RequestFailure) || error.status !== 409 || error.code !== 'OFFER_CONFLICT') throw error;
            held.rejected = true;
            expectedConflicts.expiredAcceptance++;
          }
        }
        for (const offer of offers) {
          const order = orders.get(offer.order_id);
          if (!order || observed.has(offer.offer_id)) continue;
          if (config.SIM_EXPIRE_OFFER && !held) held = { rider, offer, rejected: false };
          if (offer.offer_id === held?.offer.offer_id) continue;
          observed.add(offer.offer_id);
          try {
            const assigned = await acceptOffer(offer);
            if (assigned.order_id !== order.id || assigned.rider_id !== rider.id
              || assigned.offer_id !== offer.offer_id || assigned.status !== 'ACCEPTED') {
              record(new Error('assignment mismatch'), 'assignment_contract');
              continue;
            }
            if (order.riderId) {
              if (order.riderId !== rider.id) duplicateAssignments++;
              continue;
            }
            order.riderId = rider.id;
            offersAccepted++;
            work.set(order.id, { order, due: performance.now() + config.SIM_PICKUP_MS });
            if (work.size > rider.capacity) capacityViolations++;
          } catch (error) {
            if (error instanceof RequestFailure && error.status === 409 && error.code === 'OFFER_CONFLICT') expectedConflicts.offerRace++;
            else record(error, 'offer_accept');
          }
        }
      } catch (error) { record(error, 'offer_poll'); }
      complete();
      await sleep(config.SIM_POLL_MS, undefined, { signal });
    }
  }

  try {
    const actors = await request<{ riders: Rider[]; restaurants: Actor[]; customers: Actor[] }>(
      'provision', '/api/eval/actors', 'POST', undefined,
      JSON.stringify({ riders: config.SIM_RIDERS, restaurants: config.SIM_RESTAURANTS, customers: config.SIM_CUSTOMERS,
        rider_capacity: config.SIM_CAPACITY, near: { lat: config.SIM_LAT, lng: config.SIM_LNG } }),
    );
    riders = actors.riders;
    if (riders.length !== config.SIM_RIDERS || actors.customers.length !== config.SIM_CUSTOMERS
      || actors.restaurants.length !== config.SIM_RESTAURANTS || riders.some(rider => rider.capacity !== config.SIM_CAPACITY)) {
      throw new Error('Provisioned actor response does not match configuration');
    }
    const phases = riders.map(() => random() * Math.PI * 2);
    const jobs = Array.from({ length: config.SIM_ORDERS }, (_, index) => ({
      index,
      customer: actors.customers[Math.floor(random() * actors.customers.length)]!,
      restaurant: actors.restaurants[Math.floor(random() * actors.restaurants.length)]!,
      destination: move(config.SIM_LAT + (random() - .5) * .009, config.SIM_LNG + (random() - .5) * .009),
    }));
    let cursor = 0;
    const intake = Promise.all(Array.from({ length: Math.min(config.SIM_CONCURRENCY, jobs.length) }, async () => {
      while (!signal.aborted) {
        const next = jobs[cursor++];
        if (!next) break;
        await create(next.index, next.customer, next.restaurant, next.destination);
      }
    })).then(() => { intakeDone = true; complete(); });
    const background = [...riders.map((rider, index) => locations(rider, phases[index]!)), ...riders.map(riderWork)];
    await Promise.allSettled([intake, ...background.map(async loop => {
      try { await loop; } catch (error) { record(error, 'background'); }
    })]);
  } catch (error) {
    record(error, 'provision');
  } finally {
    clearTimeout(stop);
    process.off('SIGINT', interrupt);
  }
  const durationMs = Math.round(performance.now() - started);
  let databaseAudit: Awaited<ReturnType<typeof auditSimulation>> | { passed: false; error: string } | null = null;
  if (process.env.SIM_AUDIT_DATABASE_URL) {
    try {
      databaseAudit = await auditSimulation(process.env.SIM_AUDIT_DATABASE_URL, [...orders.keys()], riders.map(rider => rider.id));
      if (databaseAudit.delivered !== delivered || databaseAudit.paid !== paid) {
        databaseAudit = { ...databaseAudit, passed: false, error: 'Database and HTTP terminal/payment counts differ' };
      }
    } catch { databaseAudit = { passed: false, error: 'Audit query failed' }; }
  }
  const replacement = held && orders.get(held.offer.order_id)?.riderId;
  const expiration = config.SIM_EXPIRE_OFFER ? {
    observed: Number(Boolean(held?.rejected)),
    expiredAcceptanceRejected: held?.rejected ?? false,
    reassignedToDifferentRider: Boolean(held && replacement && replacement !== held.rider.id),
  } : null;
  const passed = signal.reason === 'completed' && Object.keys(unexpectedErrors).length === 0 && !duplicateAssignments
    && !capacityViolations && !expiredAccepted && !paymentReplayViolations && (!databaseAudit || databaseAudit.passed)
    && (!expiration || (expiration.expiredAcceptanceRejected && expiration.reassignedToDifferentRider));
  const report = {
    passed, configuration: config, durationMs, stopReason: signal.reason ?? 'error',
    orders: { requested: config.SIM_ORDERS, created: orders.size, paid, accepted, ready, assigned: offersAccepted,
      pickedUp, delivered, incomplete: config.SIM_ORDERS - delivered },
    locations: { successful: locationSuccess, failed: locationFailed },
    offersAccepted, observedExpirations: expiration?.observed ?? 0, expiration, expectedConflicts, unexpectedErrors,
    violationsDuringExecution: { duplicateAssignments, capacityViolations, expiredAccepted, paymentReplayViolations },
    dispatchLatencyMs: latency(dispatchTimes),
    http: { requests: requestTimes.length, byOperation: requestsByOperation, latencyMs: latency(requestTimes),
      requestsPerSecond: Math.round(requestTimes.length / Math.max(durationMs / 1000, .001) * 100) / 100 },
    databaseAudit,
  };
  console.error(`Simulator ${passed ? 'passed' : 'failed'}: ${delivered}/${config.SIM_ORDERS} delivered in ${durationMs} ms, ${requestTimes.length} HTTP attempts.`);
  console.log(JSON.stringify(report));
  if (!passed) process.exitCode = 1;
}

void main().catch(error => {
  console.error(error instanceof Error && /^(Invalid simulator settings|Expiration scenario|PAYMENT_WEBHOOK_SECRET)/.test(error.message)
    ? error.message : 'Simulator failed before producing a report');
  process.exitCode = 1;
});
