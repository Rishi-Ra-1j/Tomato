import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  api, createOrder, orderPath, riderPath, terminal, track,
  type Actor, type Answer, type Offer, type Order, type Point, type Session, type Snapshot, type Status,
} from './api';
import './styles.css';

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const stages: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
const format = (value: string) => value.toLowerCase().replaceAll('_', ' ');
const questions = ['Where is my order?', 'Why is my order late?', 'When will my order arrive?'];
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong';
const short = (id: string) => '#' + id.slice(0, 7).toUpperCase();

function Pill({ value }: { value: string }) {
  return <span className={'pill ' + value.toLowerCase()}>{format(value)}</span>;
}

function Metric({ label, value, icon, note }: { label: string; value: ReactNode; icon: string; note: string }) {
  return <article className="metric"><span className="metric-icon" aria-hidden="true">{icon}</span>
    <div><p>{label}</p><strong>{value}</strong><small>{note}</small></div></article>;
}

function Map({ restaurant, customer, rider }: { restaurant: Point; customer: Point; rider?: Point | null }) {
  const entries = [
    { name: 'Restaurant', point: restaurant, kind: 'restaurant' },
    { name: 'Customer', point: customer, kind: 'customer' },
    ...(rider ? [{ name: 'Rider', point: rider, kind: 'rider' }] : []),
  ];
  const lats = entries.map(({ point }) => point.lat);
  const lngs = entries.map(({ point }) => point.lng);
  const x = (p: Point) => 20 + 60 * (p.lng - Math.min(...lngs)) / (Math.max(...lngs) - Math.min(...lngs) || 1);
  const y = (p: Point) => 80 - 60 * (p.lat - Math.min(...lats)) / (Math.max(...lats) - Math.min(...lats) || 1);
  return <div className="map" aria-label="Schematic positions">
    {entries.map(({ name, point, kind }) => <span key={kind} className={'map-pin ' + kind}
      style={{ left: x(point) + '%', top: y(point) + '%' }}><i /><b>{name}</b></span>)}
    <span className="map-caption">Coordinate schematic</span>
  </div>;
}

function App() {
  const [session, setSession] = useState<Session>();
  const [orders, setOrders] = useState<Order[]>([]);
  const [selected, setSelected] = useState('');
  const [offers, setOffers] = useState<Offer[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [moving, setMoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [pollProblem, setPollProblem] = useState('');
  const [trackState, setTrackState] = useState('');
  const [meal, setMeal] = useState('Paneer tikka bowl');
  const [price, setPrice] = useState('249');
  const [question, setQuestion] = useState(questions[0]!);
  const [answer, setAnswer] = useState<{ order: string; question: string; result: Answer }>();
  const [asking, setAsking] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const actionLock = useRef(false);
  const supportLock = useRef(false);
  const order = orders.find(item => item.id === selected);
  const isTerminal = order ? terminal(order.status) : false;
  const riderName = (id: string | null) => !id ? 'Unassigned' : 'Rider ' + ((session?.riders.findIndex(rider => rider.id === id) ?? -1) + 1);

  function remember(value: Order) {
    setOrders(previous => [value, ...previous.filter(item => item.id !== value.id)]
      .sort((a, b) => b.created_at.localeCompare(a.created_at)));
  }

  async function run(work: () => Promise<void>) {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setProblem('');
    try { await work(); }
    catch (error) { if (!lifetime.current?.signal.aborted) setProblem(errorText(error)); }
    finally { actionLock.current = false; setBusy(false); }
  }

  function end(notice = '') {
    lifetime.current?.abort();
    setSession(undefined);
    setOrders([]);
    setSelected('');
    setSeen({});
    setOffers([]);
    setMoving(false);
    setAnswer(undefined);
    setProblem(notice);
    setPollProblem('');
  }

  function start() {
    void run(async () => {
      const controller = new AbortController();
      lifetime.current = controller;
      const next = await api<Session>('/api/demo/sessions', undefined, {}, undefined, controller.signal);
      setSession(next);
      setSeen(Object.fromEntries(next.riders.map(rider => [rider.id, Date.now()])));
      const first = await createOrder(next, { name: 'Smoky paneer rice bowl', quantity: 1, price: 269 }, controller.signal);
      remember(first);
      setSelected(first.id);
      await api('/api/demo/orders/' + first.id + '/pay', next.customer, {}, undefined, controller.signal);
      await api(orderPath(first.id) + '/status', next.restaurant, { status: 'ACCEPTED' }, undefined, controller.signal);
      remember(await api<Order>(orderPath(first.id), next.customer, undefined, undefined, controller.signal));
      const second = await createOrder(next, { name: 'Lemon herb chicken wrap', quantity: 2, price: 189 }, controller.signal);
      remember(second);
    });
  }

  useEffect(() => () => lifetime.current?.abort(), []);
  useEffect(() => {
    if (!session) return;
    const timer = window.setTimeout(() => end('Your demo session expired. Start a new session to continue.'),
      Math.max(0, Date.parse(session.expires_at) - Date.now()));
    return () => clearTimeout(timer);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let step = 0;
    async function tick() {
      if (!session) return;
      try {
        const results = await Promise.all(session.riders.map(async (rider, index) => {
          if (moving) {
            const origin = session.restaurant_location;
            const progress = (step % 12) / 12;
            const ping = await api<{ last_seen_at: string }>(riderPath(rider.id) + '/location', rider, {
              lat: origin.lat + 0.007 * progress + index * 0.0006,
              lng: origin.lng + 0.006 * progress + index * 0.0004,
            }, undefined, controller.signal);
            if (!controller.signal.aborted) {
              setSeen(previous => ({ ...previous, [rider.id]: Date.parse(ping.last_seen_at) }));
            }
          }
          const result = await api<{ offers: Omit<Offer, 'rider'>[] }>(riderPath(rider.id) + '/offers',
            rider, undefined, undefined, controller.signal);
          return result.offers.map(offer => ({ ...offer, rider }));
        }));
        if (!controller.signal.aborted) { setOffers(results.flat()); setPollProblem(''); }
      } catch (error) {
        if (!controller.signal.aborted) setPollProblem(errorText(error));
      } finally {
        step++;
        if (!controller.signal.aborted) timer = window.setTimeout(tick, 5000);
      }
    }
    void tick();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session, moving]);

  useEffect(() => {
    setSnapshot(undefined);
    if (!session || !selected) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function connect() {
      if (!session) return;
      setTrackState('Connecting');
      let finished = false;
      try {
        await track(selected, session.customer, controller.signal, next => {
          if (controller.signal.aborted) return;
          setSnapshot(next);
          finished = terminal(next.status);
          setTrackState(finished ? 'Complete' : 'Live');
          setOrders(previous => previous.map(item => item.id === selected
            ? { ...item, status: next.status, rider_id: next.rider_id } : item));
        });
      } catch (error) {
        if (!controller.signal.aborted) setTrackState(errorText(error));
      }
      if (!controller.signal.aborted && !finished && !isTerminal) timer = window.setTimeout(connect, 3000);
    }
    void connect();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session, selected]);

  function change(path: string, actor: Actor, body: unknown) {
    if (!session || !order) return;
    void run(async () => {
      const signal = lifetime.current?.signal;
      await api(path, actor, body, undefined, signal);
      remember(await api<Order>(orderPath(order.id), session.customer, undefined, undefined, signal));
    });
  }

  function submitOrder(event: FormEvent) {
    event.preventDefault();
    if (!session) return;
    void run(async () => {
      const value = await createOrder(session, { name: meal, quantity: 1, price: Number(price) }, lifetime.current?.signal);
      remember(value);
      setSelected(value.id);
    });
  }

  async function ask(event: FormEvent) {
    event.preventDefault();
    if (!session || !order || supportLock.current || !question.trim()) return;
    supportLock.current = true;
    setAsking(true);
    setProblem('');
    const controller = lifetime.current;
    const text = question.trim();
    try {
      const result = await api<Answer>('/api/support/ask', session.customer,
        { order_id: order.id, question: text }, undefined, controller?.signal);
      if (!controller?.signal.aborted) setAnswer({ order: order.id, question: text, result });
    } catch (error) {
      if (!controller?.signal.aborted) setProblem(errorText(error));
    } finally {
      supportLock.current = false;
      setAsking(false);
    }
  }

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!session) return;
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [session]);
  const active = orders.filter(item => !terminal(item.status));
  const delivered = orders.filter(item => item.status === 'DELIVERED');
  const capacity = session?.riders.reduce((sum, rider) => sum + rider.capacity, 0) ?? 0;
  const awaitingRider = new Set(active.filter(item => item.status === 'READY' && !item.rider_id).map(item => item.id));
  const reserved = new Set(offers.filter(offer => awaitingRider.has(offer.order_id)).map(offer => offer.order_id));
  const used = active.filter(item => item.rider_id).length + reserved.size;
  const online = session?.riders.filter(rider =>
    now - (seen[rider.id] ?? 0) < session.offline_after_seconds * 1000).length ?? 0;
  const assigned = session?.riders.find(rider => rider.id === order?.rider_id);
  const availableOffers = offers.filter(offer => offer.order_id === selected);
  const actionPath = order ? orderPath(order.id) + '/status' : '';

  return <div className="shell">
    <aside className="sidebar">
      <a className="brand" href="#overview"><span className="brand-mark" aria-hidden="true">●</span><span>Tomato<span className="live-word"> Live</span></span></a>
      <nav aria-label="Dashboard"><a href="#overview">Overview</a><a href="#orders">Orders</a><a href="#tracking">Live tracking</a><a href="#support">Support</a></nav>
      <a className="docs-link" href="/docs/">API documentation <span aria-hidden="true">↗</span></a>
    </aside>
    <main id="overview">
      <header className="top"><div><p className="eyebrow">DEMO WORKSPACE</p><h1>Delivery operations</h1>
        <p className="subtitle">Manage orders, dispatch riders, and follow deliveries in real time.</p></div>
        {session ? <button className="secondary" disabled={busy || asking} onClick={() => end()}>End demo</button>
          : <button className="primary" disabled={busy} onClick={start}>{busy ? 'Starting…' : 'Start demo'}</button>}
      </header>
      {problem && <p className="notice" role="alert">{problem}</p>}
      {pollProblem && <p className="notice" role="status">Rider updates: {pollProblem}</p>}
      <section className="metrics" aria-label="Demo session metrics">
        <Metric label="Total orders" value={orders.length} icon="▤" note="This session" />
        <Metric label="Active orders" value={active.length} icon="◷" note="Open lifecycle" />
        <Metric label="Delivered" value={delivered.length} icon="✓" note="Completed deliveries" />
        <Metric label="Online riders" value={session ? online + ' / ' + session.riders.length : '0'} icon="◉" note="Recent location pings" />
        <Metric label="Capacity used" value={used + ' / ' + capacity} icon="▦" note="Assignments and offers" />
      </section>
      {!session && <section className="panel welcome"><div className="empty-icon" aria-hidden="true">▤</div>
        <h2>No active demo session</h2><p>Start a demo to create two sample orders and two riders. Your session data appears here.</p></section>}
      <div className="columns">
        <section className="panel" id="orders">
          <div className="panel-heading"><div><h2>Recent orders</h2><p>Order activity in this session</p></div><span className="count">{orders.length}</span></div>
          {orders.length === 0 ? <p className="empty">No orders yet.</p> : <ul className="order-list">
            {orders.map(item => <li key={item.id}><button className={selected === item.id ? 'order selected' : 'order'}
              aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>
              <span><strong>{item.items[0]?.name ?? short(item.id)}</strong><small>{short(item.id)} · {money.format(item.total)}</small></span>
              <Pill value={item.status} />
            </button></li>)}</ul>}
          {session && <form className="create" onSubmit={submitOrder}><h3>New order</h3><div className="form-row">
            <label>Meal<input required maxLength={120} value={meal} onChange={event => setMeal(event.target.value)} /></label>
            <label>Price (₹)<input required type="number" min="0.01" max="9999" step="0.01" value={price} onChange={event => setPrice(event.target.value)} /></label>
            <button className="secondary" disabled={busy}>Create order</button></div></form>}
          {session && order && <div className="details"><h3>Order actions <span>{short(order.id)}</span></h3>
            <div className="meta"><span>Payment <Pill value={order.payment_status} /></span><span>{riderName(order.rider_id)}</span></div>
            <ul className="items">{order.items.map((item, index) => <li key={index}>{item.quantity} × {item.name}<span>{money.format(item.quantity * item.price)}</span></li>)}</ul>
            <div className="actions">
              {order.status === 'PLACED' && order.payment_status === 'PENDING' && <button className="primary" disabled={busy}
                onClick={() => change('/api/demo/orders/' + order.id + '/pay', session.customer, {})}>Simulate payment</button>}
              {order.status === 'PLACED' && order.payment_status === 'PAID' && <button className="primary" disabled={busy}
                onClick={() => change(actionPath, session.restaurant, { status: 'ACCEPTED' })}>Accept as restaurant</button>}
              {order.status === 'ACCEPTED' && <button className="primary" disabled={busy}
                onClick={() => change(actionPath, session.restaurant, { status: 'READY' })}>Mark food ready</button>}
              {order.status === 'READY' && !assigned && availableOffers.length === 0 && <p className="empty">Waiting for dispatch. Enable rider movement to keep riders online.</p>}
              {order.status === 'READY' && !assigned && availableOffers.map(offer => <button key={offer.offer_id} className="primary" disabled={busy}
                onClick={() => change(riderPath(offer.rider.id) + '/offers/' + offer.offer_id + '/accept', offer.rider, {})}>
                Accept offer as {riderName(offer.rider.id)}</button>)}
              {order.status === 'READY' && assigned && <button className="primary" disabled={busy}
                onClick={() => change(actionPath, assigned, { status: 'PICKED_UP' })}>Confirm pickup</button>}
              {order.status === 'PICKED_UP' && assigned && <button className="primary" disabled={busy}
                onClick={() => change(actionPath, assigned, { status: 'DELIVERED' })}>Confirm delivery</button>}
            </div>
          </div>}
        </section>
        <div className="stack">
          <section className="panel" id="tracking">
            <div className="panel-heading"><div><h2>Live tracking</h2><p>Authenticated order feed</p></div>{order && <Pill value={trackState || 'Connecting'} />}</div>
            {session && <label className="switch"><input type="checkbox" checked={moving} onChange={event => setMoving(event.target.checked)} /> Simulate rider movement</label>}
            {session && order ? <>
              <Map restaurant={session.restaurant_location} customer={order.delivery_location} rider={snapshot?.rider_location} />
              <div className="tracking-data"><div><small>Rider</small><strong>{riderName(snapshot?.rider_id ?? order.rider_id)}</strong>
                <span>{snapshot?.rider_id && !isTerminal ? (snapshot.rider_online ? 'Online' : 'Offline') : '—'}</span></div>
                <div><small>ETA</small><strong>{snapshot?.eta_seconds != null ? (isTerminal ? format(order.status) : Math.ceil(snapshot.eta_seconds / 60) + ' min') : 'Unavailable'}</strong></div>
                <div><small>Latest coordinates</small><strong>{snapshot?.rider_location
                  ? snapshot.rider_location.lat.toFixed(4) + ', ' + snapshot.rider_location.lng.toFixed(4) : '—'}</strong></div></div>
              <ol className="progress" aria-label="Order lifecycle">{stages.map((stage, index) => <li key={stage}
                className={index <= stages.indexOf(order.status) ? 'reached' : ''} aria-current={stage === order.status ? 'step' : undefined}>
                <i />{format(stage)}</li>)}</ol>
            </> : <p className="empty">Select a demo order to see its tracking feed.</p>}
          </section>
          <section className="panel" id="support">
            <div className="panel-heading"><div><h2>Customer support</h2><p>Ask about the selected order</p></div></div>
            {!order ? <p className="empty">Select a demo order to ask a question.</p> : <>
              <div className="suggestions">{questions.map(text => <button type="button" key={text} disabled={asking}
                onClick={() => setQuestion(text)}>{text}</button>)}</div>
              <form className="form-row ask" onSubmit={event => void ask(event)}>
                <label>Question<input value={question} required maxLength={1000} onChange={event => setQuestion(event.target.value)} /></label>
                <button className="primary" disabled={asking}>{asking ? 'Asking…' : 'Ask support'}</button>
              </form>
              {answer?.order === order.id && <div className="answer" role="status"><strong>{answer.question}</strong><p>{answer.result.answer}</p>
                <small>{answer.result.source === 'ai' ? 'AI' : 'Deterministic fallback'} · Tools: {answer.result.tools_used.join(', ') || 'None'}</small></div>}
            </>}
          </section>
        </div>
      </div>
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
