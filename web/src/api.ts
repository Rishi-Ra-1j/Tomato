export type Actor = { id: string; token: string };
export type Point = { lat: number; lng: number };
export type Rider = Actor & { capacity: number };
export type Session = {
  customer: Actor; restaurant: Actor; riders: Rider[]; restaurant_location: Point;
  offline_after_seconds: number; expires_at: string;
};
export type Item = { name: string; quantity: number; price: number };
export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export type Order = {
  id: string; status: Status; total: number; payment_status: 'PENDING' | 'PAID'; rider_id: string | null;
  items: Item[]; delivery_location: Point; created_at: string;
};
export type Offer = { order_id: string; offer_id: string; rider: Rider };
export type Snapshot = {
  status: Status; rider_id: string | null; rider_location: (Point & { last_seen_at: string }) | null;
  rider_online: boolean; eta_seconds: number | null; estimated_arrival_at: string | null;
};
export type Answer = { answer: string; source: 'ai' | 'fallback'; tools_used: string[] };

export const terminal = (status: Status) => status === 'DELIVERED' || status === 'CANCELLED';
export const orderPath = (id: string) => '/api/orders/' + id;
export const riderPath = (id: string) => '/api/riders/' + id;

export async function api<T>(path: string, actor?: Actor, body?: unknown, extra?: Record<string, string>, signal?: AbortSignal) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', signal,
    headers: {
      ...(actor && { Authorization: 'Bearer ' + actor.token }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }), ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error?.message ?? 'Request failed (' + response.status + ')');
  return data as T;
}

export async function createOrder(session: Session, item: Item, signal?: AbortSignal) {
  const location = session.restaurant_location;
  const result = await api<{ id: string }>('/api/orders', session.customer, {
    restaurant_id: session.restaurant.id, items: [item],
    delivery_location: { lat: location.lat + 0.007, lng: location.lng + 0.006 },
  }, { 'Idempotency-Key': crypto.randomUUID() }, signal);
  return api<Order>(orderPath(result.id), session.customer, undefined, undefined, signal);
}

export async function track(orderId: string, actor: Actor, signal: AbortSignal, update: (snapshot: Snapshot) => void) {
  const response = await fetch(orderPath(orderId) + '/track', {
    signal, headers: { Authorization: 'Bearer ' + actor.token, Accept: 'text/event-stream' },
  });
  if (!response.ok || !response.body) throw Error('Tracking is unavailable (' + response.status + ')');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const messages = buffer.split(/\r?\n\r?\n/);
      buffer = messages.pop() ?? '';
      for (const message of messages) {
        const data = message.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n');
        if (data) update(JSON.parse(data) as Snapshot);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
