/* ==========================================================
   Dashboard: Orders (live), Insights (history + analytics), Tables & QR (+ Wi-Fi).
   Orders and Insights need the pilot backend (Supabase). Tables & QR works in both modes.
   ========================================================== */

import { uploadMedia, resolveMedia } from '../assets/js/store.js';
import { CONFIG } from '../assets/js/config.js';
import { placeLabel as venuePlace, orderKind, hasRooms, hasTables, venueType, roomId } from '../assets/js/venue.js';

const QR_LIB = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pref = {
  get(k) { try { return localStorage.getItem(`qrdash:${k}`); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`qrdash:${k}`, v); } catch { /* private mode */ } },
};

let ctx; // { sb, slug, menu: () => menu, fmt, toast, setDirty, mode, onOrdersChange }
const orders = new Map(); // id -> order (today + anything still open)
const requests = new Map(); // id -> open table service request (call waiter, bill, water, cutlery)
const SVC_LABEL = { waiter: 'Call waiter', bill: 'Asks for the bill', water: 'Asks for water', cutlery: 'Asks for cutlery' };
let channel = null;
let live = 'off'; // off | connecting | live | error
let pollTimer = null;
let ringTimer = null;
let audio = null;
let wakeLock = null;
const baseTitle = () => `${ctx.menu().name} · Dashboard`;

/* ---------- Time helpers (India time for "today") ---------- */
const IST = 'Asia/Kolkata';
const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: IST }); // YYYY-MM-DD
const hourOf = (d) => Number(new Date(d).toLocaleString('en-GB', { timeZone: IST, hour: '2-digit', hour12: false }));
function startOfDayIST(offsetDays = 0) {
  const key = dayKey(Date.now() - offsetDays * 864e5);
  return new Date(`${key}T00:00:00+05:30`);
}
const timeStr = (d) => new Date(d).toLocaleTimeString('en-IN', { timeZone: IST, hour: 'numeric', minute: '2-digit' });
const ago = (d) => {
  const m = Math.round((Date.now() - new Date(d)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
};
const extrasText = (i) => (i.extras?.length ? i.extras.map((e) => e.name).join(', ') : '');
const itemText = (i) => `${i.qty} × ${i.name}${i.extras?.length ? ` + ${extrasText(i)}` : ''}`;
const itemsText = (o) => o.items.map(itemText).join(', ');
const isWa = (o) => o.source === 'whatsapp';
const placeText = (o) => (isWa(o) ? 'WhatsApp delivery' : o.table_no ? placeLabel(o.table_no) : 'Takeaway');
const isTakeaway = (o) => kindOf(o) === 'takeaway'; // sent from the main QR without a table or room number
const sourceText = (o) => ({ whatsapp: 'WhatsApp', room: 'Room', table: 'Table', takeaway: 'Takeaway' })[kindOf(o)];
const PAY_METHOD = { upi: 'Paying by UPI: check WhatsApp for the screenshot', cod: 'Pay on delivery' };

/* ==========================================================
   Live orders (runs app-wide in live mode so alerts fire on any tab)
   ========================================================== */
export async function startOrders(c) {
  ctx = c;
  if (ctx.mode !== 'live' || channel || !ctx.can('orders')) return; // no access to orders: no board, no alerts
  await refetchOrders();
  checkPush().then(changed);
  live = 'connecting';
  channel = ctx.sb
    .channel(`orders:${ctx.slug}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter: `slug=eq.${ctx.slug}` }, (p) => {
      if (p.eventType === 'INSERT') { orders.set(p.new.id, p.new); onNewOrder(p.new); }
      else if (p.eventType === 'UPDATE') {
        const was = orders.get(p.new.id);
        orders.set(p.new.id, p.new);
        if (p.new.pay === 'upi_claimed' && was && was.pay !== 'upi_claimed') onPayClaim(p.new);
      }
      changed();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'service_requests', filter: `slug=eq.${ctx.slug}` }, (p) => {
      if (p.eventType === 'INSERT' && p.new.status === 'new') { requests.set(p.new.id, p.new); onNewRequest(p.new); }
      else if (p.eventType === 'UPDATE') { if (p.new.status === 'new') requests.set(p.new.id, p.new); else requests.delete(p.new.id); }
      changed();
    })
    .subscribe((status) => {
      live = status === 'SUBSCRIBED' ? 'live' : status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' ? 'error' : live;
      changed();
    });
  // Safety net in case a realtime message is missed (phone sleeps, network blips).
  pollTimer = setInterval(async () => {
    const before = new Set([...orders.values()].filter((o) => o.status === 'new').map((o) => o.id));
    const beforeReq = new Set(requests.keys());
    await refetchOrders();
    for (const o of orders.values()) if (o.status === 'new' && !before.has(o.id) && Date.now() - new Date(o.created_at) < 15 * 60e3) onNewOrder(o);
    for (const r of requests.values()) if (!beforeReq.has(r.id)) onNewRequest(r);
    changed();
  }, 30000);
  ringTimer = setInterval(() => { if (newCount()) ring(); }, 15000); // keep ringing until someone accepts
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { refetchOrders().then(changed); requestWakeLock(); } });
  // Any tap or key unlocks sound (browsers block audio until the user interacts). Not once-only: turning sound back on
  // later, or the phone suspending audio in the background, needs another unlock.
  ['pointerdown', 'keydown', 'touchend'].forEach((ev) => document.addEventListener(ev, unlockAudio, { passive: true }));
}

async function refetchOrders() {
  const since = startOfDayIST().toISOString();
  const { data, error } = await ctx.sb
    .from('orders').select('*').eq('slug', ctx.slug)
    .or(`created_at.gte.${since},status.in.(new,accepted,ready)`)
    .order('created_at', { ascending: false }).limit(500);
  if (error) { live = 'error'; return; }
  orders.clear();
  for (const o of data) orders.set(o.id, o);
  // Open table service requests from the last 2 hours (needs service-requests.sql; skipped quietly without it).
  const { data: reqs, error: e2 } = await ctx.sb
    .from('service_requests').select('*').eq('slug', ctx.slug).eq('status', 'new')
    .gte('created_at', new Date(Date.now() - 2 * 3600e3).toISOString()).order('created_at', { ascending: true }).limit(100);
  if (!e2) { requests.clear(); for (const r of reqs) requests.set(r.id, r); }
}

const newCount = () => [...orders.values()].filter((o) => o.status === 'new').length + requests.size;

function changed() {
  const n = newCount();
  document.title = n ? `(${n}) ${requests.size ? 'Table needs you' : 'New order'} · ${baseTitle()}` : baseTitle();
  const tab = $('.tab[data-view="orders"]');
  if (tab) tab.innerHTML = `Orders${n ? `<span class="tab-badge">${n}</span>` : ''}`;
  ctx.onOrdersChange?.();
}

// "7" reads "Table 7"; "room111" or "Room 104" keeps its own name.
const placeLabel = (t) => venuePlace(t, ctx.menu());
const kindOf = (o) => orderKind(o, ctx.menu());
const KIND_LABEL = { table: 'Restaurant', room: 'Rooms', takeaway: 'Takeaway', whatsapp: 'WhatsApp' };
// Which kinds of order this place can get, for the Restaurant / Rooms / Takeaway / WhatsApp filter.
function orderKinds(m, list = []) {
  const k = new Set(list.map(kindOf));
  if (hasTables(m) && m.ordering?.enabled) k.add('table');
  if (hasRooms(m) && m.ordering?.enabled) k.add('room');
  if (m.whatsappOrdering?.enabled) k.add('whatsapp');
  return ['table', 'room', 'takeaway', 'whatsapp'].filter((x) => k.has(x));
}
let boardKind = '';
let doneOpen = false; // Completed today: stays as the owner left it across re-renders
const kindChips = (kinds, current, counts, attr) => (kinds.length < 2 ? '' : `
    <div class="kind-chips" role="group" aria-label="Show orders from">
      ${[['', 'All'], ...kinds.map((k) => [k, KIND_LABEL[k]])].map(([k, l]) => `<button class="seg${current === k ? ' on' : ''}" ${attr}="${k}" aria-pressed="${current === k}">${l}${counts ? ` <small>${counts[k || 'all'] || 0}</small>` : ''}</button>`).join('')}
    </div>`);

function onPayClaim(o) {
  const text = `Order #${o.number}${o.table_no ? ` (${placeLabel(o.table_no)})` : ''} says paid ${ctx.fmt(o.subtotal)} by UPI`;
  ctx.toast(`${text}. Check your UPI app, then tap Mark paid.`);
  ring();
  popAlert(text, 'Check your UPI app, then tap Mark paid.', `${o.id}-paid`);
}

/* A pop-up alert while the dashboard is open but not in front (another app, locked phone, another tab).
   Android Chrome and installed dashboards refuse `new Notification()` (it throws), so it goes through the service
   worker first, which also lets a server push for the same order replace it instead of stacking a second one. */
async function popAlert(title, body, tag) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (!document.hidden && document.hasFocus()) return; // they're looking at the board already
  const opts = { body, tag, renotify: true, requireInteraction: true, icon: 'icon-192.png', badge: 'icon-192.png',
    vibrate: [220, 120, 220, 120, 420], timestamp: Date.now(), data: { url: '/admin/' } };
  try {
    const reg = 'serviceWorker' in navigator && (await navigator.serviceWorker.getRegistration('./') || await swReg());
    if (reg) {
      const same = await reg.getNotifications?.({ tag }) || [];
      if (same.length) return; // the server push for this order already popped up
      return await reg.showNotification(title, opts);
    }
  } catch { /* fall through to the page notification */ }
  try { new Notification(title, opts); } catch { /* this browser only allows service-worker notifications */ }
}

function onNewOrder(o) {
  ring();
  popAlert(`New order #${o.number}${o.table_no ? ` · ${placeLabel(o.table_no)}` : ''}`,
    `${o.guest_name ? `${o.guest_name}: ` : ''}${itemsText(o)} · ${ctx.fmt(o.subtotal)}`, o.id);
  ctx.toast(`New order #${o.number}${o.table_no ? ` from ${placeLabel(o.table_no)}` : ''}`);
  if (pref.get('autoprint') === 'on') printKot(o);
}

function onNewRequest(r) {
  ring();
  const text = `${placeLabel(r.table_no)}: ${SVC_LABEL[r.kind] || r.kind}`;
  popAlert(text, ctx.menu().name, r.id);
  ctx.toast(text);
}

async function closeRequest(id) {
  const r = requests.get(id);
  requests.delete(id);
  changed();
  const { error } = await ctx.sb.from('service_requests').update({ status: 'done', done_at: new Date().toISOString() }).eq('id', id);
  if (error) { if (r) requests.set(id, r); changed(); ctx.toast(`Couldn't update it: ${error.message}`, true); }
}

/* Sound: browsers only allow audio after a tap, so the first click on the page unlocks it. */
function unlockAudio() {
  if (pref.get('sound') === 'off') return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state !== 'running') audio.resume();
  } catch { /* no audio */ }
}
function ring() {
  if (pref.get('sound') === 'off' || !audio) return;
  if (audio.state === 'suspended') audio.resume().catch(() => {}); // phones suspend audio when the screen sleeps
  const t0 = audio.currentTime + 0.03;
  [0, 0.22, 0.44].forEach((dt, i) => {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.value = i === 2 ? 1320 : 880;
    gain.gain.setValueAtTime(0.0001, t0 + dt);
    gain.gain.exponentialRampToValueAtTime(0.5, t0 + dt + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.2);
    osc.connect(gain).connect(audio.destination);
    osc.start(t0 + dt);
    osc.stop(t0 + dt + 0.22);
  });
}

async function requestWakeLock() {
  if (pref.get('awake') !== 'on' || !('wakeLock' in navigator) || document.hidden) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* not allowed right now */ }
}

async function setStatus(id, status) {
  const o = orders.get(id);
  const prev = o.status;
  o.status = status; // optimistic
  changed();
  const { data, error } = await ctx.sb.from('orders').update({ status }).eq('id', id).select('id');
  if (error || !data?.length) {
    o.status = prev; changed();
    ctx.toast(error ? `Couldn't update: ${error.message}` : 'Couldn\'t update this order. Refresh and try again.', true);
  }
}
async function setPunched(id, punched) {
  const o = orders.get(id);
  o.punched = punched;
  const { error } = await ctx.sb.from('orders').update({ punched }).eq('id', id);
  if (error) { o.punched = !punched; ctx.toast(`Couldn't update: ${error.message}`, true); }
  changed();
}

/* ---------- Opening notice: a message guests see when they open the menu (timings, busy, closed) ----------
   The switch and "Update notice" go live straight away; nothing else in the menu is published. */
const NOTICE_TYPES = [['info', 'Message / timings'], ['busy', 'We’re busy'], ['closed', 'Closed / offline']];
const NOTICE_HINT = {
  info: ['A note from us', 'New winter menu is here!'],
  busy: ['We’re very busy right now', 'Orders may take 30–40 minutes.'],
  closed: ['We’re closed right now', 'We open again tomorrow at 9 am.'],
};
let noticeDraft = null;
let noticeEditing = false; // the fields show only while editing; otherwise a one-line summary
const noticeHasContent = (n) => Boolean(n.title?.trim() || n.message?.trim() || n.timings?.trim() || n.kind !== 'info');
function noticeSummary(n) {
  const kind = (NOTICE_TYPES.find(([k]) => k === n.kind) || NOTICE_TYPES[0])[1];
  const words = [n.title, n.message].map((x) => (x || '').trim()).filter(Boolean).join(' · ') || NOTICE_HINT[n.kind]?.[0] || '';
  return `<b>${esc(kind)}</b>${words ? ` · ${esc(words)}` : ''}${n.pauseOrders ? ' · <span class="np-paused">ordering paused</span>' : ''}`;
}
function noticePanel(m) {
  noticeDraft ||= structuredClone(m.notice || { enabled: false, kind: 'info', title: '', message: '', timings: '', pauseOrders: false });
  const n = noticeDraft;
  const on = Boolean(m.notice?.enabled);
  const [hTitle, hMsg] = NOTICE_HINT[n.kind] || NOTICE_HINT.info;
  const head = `
      <div class="np-head">
        <div><h3>Opening notice ${on ? '<span class="pill live">Showing</span>' : ''}</h3>
          ${on || noticeEditing ? '' : '<p class="hint">A pop-up when guests open your menu: your timings, “we’re busy”, or “closed right now”.</p>'}</div>
        <label class="order-switch"><input type="checkbox" id="np-on" role="switch" ${on ? 'checked' : ''}><span class="os-track" aria-hidden="true"></span><span class="os-label">Notice <b>${on ? 'On' : 'Off'}</b></span></label>
      </div>`;
  if (!noticeEditing) {
    return `
    <section class="panel notice-panel${on ? ' is-on' : ' is-off'}">
      ${head}
      ${on ? `<div class="np-sum"><p>${noticeSummary(n)}</p><button class="btn ghost sm" id="np-edit">Edit</button></div>`
        : noticeHasContent(n) ? `<div class="np-sum muted"><p>Saved: ${noticeSummary(n)}</p><button class="btn ghost sm" id="np-edit">Edit</button></div>` : ''}
    </section>`;
  }
  return `
    <section class="panel notice-panel is-editing${on ? ' is-on' : ''}">
      ${head}
      <div class="np-kinds" role="radiogroup" aria-label="Notice type">
        ${NOTICE_TYPES.map(([k, l]) => `<label class="np-kind"><input type="radio" name="np-kind" value="${k}" ${n.kind === k ? 'checked' : ''}><span>${l}</span></label>`).join('')}
      </div>
      <div class="row2">
        <label class="field">Heading <small>optional</small><input class="input" id="np-title" maxlength="60" value="${esc(n.title || '')}" placeholder="${esc(hTitle)}"></label>
        <label class="field">Message <small>optional</small><input class="input" id="np-msg" maxlength="200" value="${esc(n.message || '')}" placeholder="${esc(hMsg)}"></label>
      </div>
      <label class="field">Timings <small>optional, one line each</small><textarea class="input" id="np-times" rows="2" maxlength="300" placeholder="Mon–Fri · 9 am – 11 pm&#10;Sat–Sun · 10 am – 12 am">${esc(n.timings || '')}</textarea></label>
      <label class="switch-row"><input type="checkbox" id="np-pause" ${n.pauseOrders ? 'checked' : ''}><span><b>Pause ordering while it’s on</b> <small>hides Add buttons; guests can still browse</small></span></label>
      <div class="np-foot"><button class="btn sm" id="np-save">${on ? 'Update notice' : 'Save and turn on'}</button><button class="btn ghost sm" id="np-cancel">Cancel</button><span class="hint" id="np-state"></span></div>
    </section>`;
}
function wireNoticePanel(el, m) {
  const n = noticeDraft;
  const q = (id) => el.querySelector(id);
  const publish = async (enabled) => {
    if (q('#np-save')) q('#np-save').disabled = true;
    q('#np-on').disabled = true;
    try {
      const next = { ...n, enabled, title: (n.title || '').trim(), message: (n.message || '').trim(), timings: (n.timings || '').trim() };
      if (await ctx.publishPart('notice', next)) {
        Object.assign(n, next);
        noticeEditing = false;
        ctx.toast(enabled ? 'Notice is live. Guests see it when they open the menu.' : 'Notice is off.');
      }
    } catch (x) { ctx.toast(`Couldn't update the notice: ${x.message || x}`, true); }
    renderOrders(el);
  };
  q('#np-on').onchange = (e) => {
    // Turning it on with nothing written yet: open the editor instead of showing guests an empty pop-up.
    if (e.target.checked && !noticeHasContent(n)) {
      e.target.checked = false;
      noticeEditing = true;
      renderOrders(el);
      el.querySelector('input[name=np-kind]:checked')?.focus();
      return;
    }
    publish(e.target.checked);
  };
  q('#np-edit')?.addEventListener('click', () => { noticeEditing = true; renderOrders(el); el.querySelector('#np-title')?.focus(); });
  if (!noticeEditing) return;
  const state = q('#np-state');
  const dirty = () => { state.textContent = m.notice?.enabled ? 'Not live yet: press Update notice.' : ''; };
  const bind = (id, key, prop) => q(id).addEventListener('input', (e) => { n[key] = prop ? e.target.checked : e.target.value; dirty(); });
  bind('#np-title', 'title'); bind('#np-msg', 'message'); bind('#np-times', 'timings'); bind('#np-pause', 'pauseOrders', true);
  el.querySelectorAll('input[name=np-kind]').forEach((r) => r.addEventListener('change', () => {
    n.kind = r.value;
    if (r.value === 'closed') n.pauseOrders = true;
    renderOrders(el);
    dirty();
  }));
  q('#np-save').onclick = () => publish(true);
  q('#np-cancel').onclick = () => {
    // Cancel throws away unsaved edits; the live notice (if any) stays as it is.
    noticeDraft = structuredClone(m.notice || { enabled: false, kind: 'info', title: '', message: '', timings: '', pauseOrders: false });
    noticeEditing = false;
    renderOrders(el);
  };
}

/* ---------- WhatsApp Ordering settings (the owner, or NomNom in Partners, switches it on; the owner fills these in) ---------- */
const UPI_RE = /^[\w.\-]{2,}@[a-zA-Z][\w.\-]*$/;

/* ---------- UPI payments for table orders (needs supabase/upi-payments.sql) ----------
   After ordering, the guest's UPI app opens with this UPI ID and the order total filled in, so the money goes
   straight to the restaurant. A UPI app doesn't tell the website the payment went through, so staff confirm it
   on the order card ("Mark paid"). Saved and live straight away, like the opening notice. */
let payEditing = false;
function payPanel(m) {
  const p = m.payments || {};
  const on = UPI_RE.test(p.upi || '');
  const suggest = !on && UPI_RE.test(m.whatsappOrdering?.upi || '') ? m.whatsappOrdering.upi : '';
  if (on && !payEditing) {
    return `
    <section class="panel pay-panel is-on">
      <div class="np-head"><div><h3>UPI payments <span class="pill live">On</span></h3>
        <p class="hint">Guests pay the order total to <b>${esc(p.upi)}</b>${p.name ? ` (${esc(p.name)})` : ''} from GPay, PhonePe or Paytm, with the amount filled in. Check the payment in your UPI app, then tap <b>Mark paid</b> on the order.</p></div>
        <button class="btn ghost sm" id="pay-edit">Edit</button></div>
    </section>`;
  }
  if (!payEditing) {
    return `
    <section class="panel pay-panel">
      <div class="np-head"><div><h3>UPI payments</h3>
        <p class="hint">Let guests pay their order by UPI, straight to your account. Free: no gateway, no fees.</p></div>
        <button class="btn sm" id="pay-edit">Set up</button></div>
    </section>`;
  }
  return `
    <section class="panel pay-panel is-editing">
      <h3>UPI payments</h3>
      <p class="hint">After ordering, guests tap <b>Pay</b> and GPay, PhonePe or Paytm opens with your UPI ID and the order total filled in.
        The money goes straight to your account. You check it arrived and tap <b>Mark paid</b> on the order.</p>
      <div class="row2">
        <label class="field">Your UPI ID <small>e.g. yourhotel@okicici</small>
          <input class="input" id="pay-upi" value="${esc(p.upi || suggest)}" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="yourhotel@okicici"></label>
        <label class="field">Name on the account <small>optional, shown in the UPI app</small>
          <input class="input" id="pay-name" maxlength="40" value="${esc(p.name || m.name || '')}" placeholder="${esc(m.name || '')}"></label>
      </div>
      <p class="hint">Use a <b>business</b> UPI ID (your bank's merchant account, PhonePe Business, Paytm for Business or Razorpay).
        UPI apps often block payments that a website starts towards a personal UPI ID.</p>
      <div class="np-foot"><button class="btn sm" id="pay-save">${on ? 'Update' : 'Save and turn on'}</button>
        <button class="btn ghost sm" id="pay-cancel">Cancel</button>
        ${on ? '<button class="icon-txt danger" id="pay-off">Turn off UPI payments</button>' : ''}</div>
      <p class="error" id="pay-err" role="alert"></p>
    </section>`;
}
function wirePayPanel(el, m) {
  const q = (id) => el.querySelector(id);
  q('#pay-edit')?.addEventListener('click', () => { payEditing = true; renderOrders(el); q('#pay-upi')?.focus(); });
  q('#pay-cancel')?.addEventListener('click', () => { payEditing = false; renderOrders(el); });
  const save = async (next, msg) => {
    try {
      if (await ctx.publishPart('payments', next, 'UPI payments')) { payEditing = false; ctx.toast(msg); }
    } catch (x) { ctx.toast(`Couldn't save: ${x.message || x}`, true); }
    renderOrders(el);
  };
  q('#pay-save')?.addEventListener('click', () => {
    const upi = q('#pay-upi').value.trim();
    const name = q('#pay-name').value.trim();
    if (!UPI_RE.test(upi)) { q('#pay-err').textContent = 'That UPI ID doesn\'t look right. It looks like name@bank, e.g. yourhotel@okicici.'; q('#pay-upi').focus(); return; }
    save({ ...(m.payments || {}), upi, name }, 'UPI payments are on: guests can pay their order by UPI.');
  });
  q('#pay-off')?.addEventListener('click', () => save({ ...(m.payments || {}), upi: '' }, 'UPI payments are off: guests pay at the counter.'));
}
async function setPay(id, pay) {
  const o = orders.get(id);
  const prev = o.pay;
  o.pay = pay; // optimistic
  changed();
  const { data, error } = await ctx.sb.from('orders').update({ pay }).eq('id', id).select('id');
  if (error || !data?.length) {
    o.pay = prev; changed();
    ctx.toast(error ? `Couldn't update: ${error.message}` : 'Couldn\'t update this order. Refresh and try again.', true);
  }
}
function payTag(o) {
  if (o.pay === 'paid') return '<span class="tag pay-paid">Paid by UPI ✓</span>';
  if (o.pay === 'upi_claimed') return '<span class="tag pay-claimed">Says paid by UPI: please check</span>';
  if (o.pay === 'upi_pending') return '<span class="tag pay-pending">Paying by UPI…</span>';
  return '';
}
function waPanel(m) {
  const w = m.whatsappOrdering;
  return `
    <section class="panel wa-panel">
      <h3>WhatsApp Ordering <span class="pill live">On</span> <small>for delivery and takeaway</small></h3>
      ${m.ordering?.enabled ? '<p class="banner">Table ordering is on, so guests order to this dashboard and nothing goes to WhatsApp. WhatsApp Ordering only works while table ordering is off.</p>' : ''}
      <p class="hint">Guests add dishes to their cart, enter their name, phone and delivery address, and the order opens in WhatsApp
        addressed to the number below. At checkout they can pay with your UPI QR. Every order also shows up on this board and
        in Insights. These details are saved with <b>Save &amp; publish</b>.</p>
      <div class="row2">
        <label class="field">WhatsApp number for orders <small>with country code, e.g. 91 98765 43210</small>
          <input class="input" id="wa-phone" type="tel" inputmode="tel" value="${esc(w.phone || '')}" autocomplete="off" placeholder="91 98765 43210"></label>
        <label class="field">UPI ID <small>${ctx.isOwner() ? 'guests get a QR with the order amount filled in' : 'only the owner can change this'}</small>
          <input class="input" id="wa-upi" ${ctx.isOwner() ? '' : 'disabled'} value="${esc(w.upi || '')}" autocomplete="off" spellcheck="false" placeholder="yourcafe@okhdfcbank"></label>
      </div>
      <div class="row2">
        <label class="field">Note for guests <small>optional, shown at checkout</small>
          <input class="input" id="wa-note" maxlength="160" value="${esc(w.note || '')}" placeholder="Delivery in 30–45 min within 5 km. Free delivery above ₹500."></label>
        <div class="field">Payment QR image <small>optional, e.g. your shop's printed QR</small>
          <div class="wa-qr-row">
            ${w.qr ? `<img class="wa-qr-img" src="${esc(w.qr)}" alt="Payment QR">` : ''}
            ${ctx.isOwner() ? `<label class="btn ghost sm">${w.qr ? 'Replace' : 'Upload'}<input type="file" id="wa-qr" accept="image/*" class="sr-only"></label>` : w.qr ? '' : '<span class="hint">None</span>'}
            ${w.qr && ctx.isOwner() ? '<button class="btn ghost sm" id="wa-qr-rm">Remove</button>' : ''}
          </div></div>
      </div>
      <p class="error" id="wa-err" role="alert"></p>
    </section>`;
}
function wireWaPanel(el, m) {
  const w = m.whatsappOrdering;
  const err = $('#wa-err', el);
  const check = () => {
    const digits = (w.phone || '').replace(/\D/g, '');
    err.textContent = !digits ? 'Add the WhatsApp number: guests can\'t order without it.'
      : digits.length < 10 ? 'That WhatsApp number looks too short.'
      : w.upi && !UPI_RE.test(w.upi) ? 'That UPI ID doesn\'t look right (it looks like name@bank).' : '';
  };
  const bind = (id, key) => $(id, el).addEventListener('input', (e) => { w[key] = e.target.value.trim(); check(); ctx.setDirty(true); });
  bind('#wa-phone', 'phone'); bind('#wa-upi', 'upi'); bind('#wa-note', 'note');
  check();
  if ($('#wa-qr', el)) $('#wa-qr', el).onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 5e6) { ctx.toast('That image is over 5 MB. Use a smaller screenshot of the QR.', true); return; }
    ctx.toast('Uploading the QR…');
    try {
      w.qr = await uploadMedia(ctx.slug, file, 'brand', ctx.mode === 'live' ? 'supabase' : 'local');
      ctx.setDirty(true);
      renderOrders(el);
    } catch (x) { ctx.toast(`Couldn't upload: ${x.message || x}`, true); }
  };
  $('#wa-qr-rm', el)?.addEventListener('click', () => { delete w.qr; ctx.setDirty(true); renderOrders(el); });
  const img = $('.wa-qr-img', el);
  if (img && w.qr?.startsWith('idb:')) resolveMedia(w.qr).then((u) => { img.src = u; }).catch(() => {});
}

/* ---------- Orders view ---------- */
export function renderOrders(el) {
  const m = ctx.menu();
  if (ctx.mode !== 'live') {
    el.innerHTML = '<p class="banner"><strong>Orders need the pilot backend.</strong> Connect Supabase (see supabase/README.md) to take orders from tables.</p>';
    return;
  }
  const all = [...orders.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const kinds = orderKinds(m, all);
  if (boardKind && !kinds.includes(boardKind)) boardKind = '';
  const open = all.filter((o) => ['new', 'accepted', 'ready'].includes(o.status));
  const counts = { all: open.length, ...Object.fromEntries(kinds.map((k) => [k, open.filter((o) => kindOf(o) === k).length])) };
  const list = boardKind ? all.filter((o) => kindOf(o) === boardKind) : all;
  const vt = venueType(m);
  const orderingWord = vt === 'hotel' ? 'Room ordering' : vt === 'hotel_restaurant' ? 'Table & room ordering' : 'Table ordering';
  const orderingWhere = vt === 'hotel' ? 'from their room' : vt === 'hotel_restaurant' ? 'from their table or room' : 'from their table';
  const col = (status) => list.filter((o) => o.status === status).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const done = list.filter((o) => ['served', 'cancelled'].includes(o.status) && new Date(o.created_at) >= startOfDayIST());
  const unpunched = list.filter((o) => o.status !== 'cancelled' && !o.punched).length;
  const notif = 'Notification' in window ? Notification.permission : 'unsupported';
  const manage = ctx.can('settings'); // staff who only handle orders don't see the switches and set-up panels
  el.innerHTML = `
    <div class="orders-bar">
      ${manage ? `<label class="switch-row"><input type="checkbox" id="ord-enabled" ${m.ordering?.enabled ? 'checked' : ''}>
        <span><b>${orderingWord} ${m.ordering?.enabled ? 'on' : 'off'}</b> <small>${m.ordering?.enabled ? `guests can order ${orderingWhere}` : 'guests can only view the menu'}</small></span></label>
      <label class="switch-row"><input type="checkbox" id="svc-enabled" ${serviceEnabled(m) ? 'checked' : ''}>
        <span><b>${vt === 'hotel' ? 'Room service calls' : 'Table service'} ${serviceEnabled(m) ? 'on' : 'off'}</b> <small>${vt === 'hotel' ? 'call staff, housekeeping' : 'call waiter, bill, water'}</small></span></label>
      <label class="switch-row"><input type="checkbox" id="wa-enabled" ${m.whatsappOrdering?.enabled ? 'checked' : ''}>
        <span><b>WhatsApp ordering ${m.whatsappOrdering?.enabled ? 'on' : 'off'}</b> <small>delivery and takeaway orders by WhatsApp</small></span></label>` : `<span class="hint">${m.ordering?.enabled ? 'Guests can order now' : 'Guests can only view the menu now'}</span>`}
      <span class="live-dot ${live}">${{ live: 'Live', connecting: 'Connecting…', error: 'Reconnecting…', off: 'Off' }[live]}</span>
    </div>
    <div class="device-bar" role="group" aria-label="This device"><span class="db-label">This device</span>
      <button class="btn ghost sm" id="ord-autoprint" title="Prints a kitchen slip for every new order on this device">${pref.get('autoprint') === 'on' ? 'Auto-print on' : 'Auto-print off'}</button>
      <button class="btn ghost sm" id="ord-sound">${pref.get('sound') === 'off' ? 'Sound off' : 'Sound on'}</button>
      ${pushButton()}
      ${'wakeLock' in navigator ? `<button class="btn ghost sm" id="ord-awake">${pref.get('awake') === 'on' ? 'Screen stays on' : 'Keep screen on'}</button>` : ''}
      <button class="btn ghost sm" id="ord-export">Export today (CSV)</button>
    </div>
    ${pref.get('autoprint') === 'on' ? `<details class="autoprint-help" open><summary><b>Auto-print is on for this device.</b> Set up printing with no dialog</summary>
      <ol>
        <li>On the counter computer, make the slip printer the <b>default printer</b> (Windows: Settings → Printers; Mac: System Settings → Printers).</li>
        <li>Close Google Chrome completely, then open it with silent printing:
          <div class="ap-row"><button class="btn sm" id="ap-win">Download Windows launcher</button><span>double-click it to open the dashboard ready to print</span></div>
          <div class="ap-row"><button class="btn ghost sm" id="ap-mac">Copy Mac command</button><span>paste it into Terminal and press Return</span></div></li>
        <li>Sign in, open Orders, and keep that window open. Each new order now prints by itself.</li>
      </ol>
      <p class="hint">Android tablets and iPads always show the print dialog.</p></details>` : ''}
    ${manage ? noticePanel(m) : ''}
    ${ctx.isOwner() && (m.ordering?.enabled || m.payments?.upi) ? payPanel(m) : ''}
    ${manage && m.whatsappOrdering?.enabled ? waPanel(m) : ''}
    ${unpunched ? `<p class="banner punch-note"><strong>${unpunched} order${unpunched === 1 ? '' : 's'} not yet entered in your POS.</strong> Tick "Entered in POS" after punching each one in Petpooja.</p>` : ''}
    ${kindChips(kinds, boardKind, counts, 'data-bkind')}
    ${requests.size ? `<section class="svc-lane"><h3>${vt === 'hotel' ? 'Rooms' : vt === 'hotel_restaurant' ? 'Tables and rooms' : 'Tables'} asking for you <small>${requests.size}</small></h3>
      ${[...requests.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)).map((r) => `
        <div class="svc-req" data-req="${esc(r.id)}"><b>${esc(placeLabel(r.table_no))}</b><span>${esc(SVC_LABEL[r.kind] || r.kind)}</span>
          <span class="when">${esc(ago(r.created_at))}</span>${r.kind === 'bill' && ctx.openBill ? '<button class="btn ghost sm" data-req-bill>Make bill</button>' : ''}<button class="btn sm" data-req-done>Done</button></div>`).join('')}
    </section>` : ''}
    <div class="board">
      ${[['new', 'New'], ['accepted', 'Preparing'], ['ready', 'Ready to serve']].map(([s, l]) => `
        <section class="lane lane-${s}"><h3>${l} <small>${col(s).length}</small></h3>
          ${col(s).map(orderCard).join('') || '<p class="empty-note">Nothing here.</p>'}
        </section>`).join('')}
    </div>
    <details class="done-today"${doneOpen || done.some((o) => o.pay === 'upi_claimed') ? ' open' : ''}><summary>Completed today (${done.length})${done.some((o) => o.pay === 'upi_claimed') ? ` · <b class="warn">${done.filter((o) => o.pay === 'upi_claimed').length} say paid by UPI: check</b>` : ''}</summary>
      ${done.map(orderCard).join('') || '<p class="empty-note">No completed orders yet today.</p>'}
    </details>`;

  // The board re-renders on every new order; keep Completed today open or closed as the owner left it.
  $('.done-today', el)?.addEventListener('toggle', (e) => { doneOpen = e.target.open; });
  $('#ord-enabled', el)?.addEventListener('change', (e) => ctx.setOrdering(e.target.checked));
  el.querySelectorAll('[data-bkind]').forEach((b) => { b.onclick = () => { boardKind = b.dataset.bkind; renderOrders(el); }; });
  if (manage) $('#wa-enabled', el).onchange = async (e) => {
    const on = e.target.checked;
    const w = m.whatsappOrdering || {};
    try {
      if (await ctx.publishPart('whatsappOrdering', { ...w, enabled: on }, 'WhatsApp ordering')) {
        const digits = String(w.phone || '').replace(/\D/g, '');
        ctx.toast(!on ? 'WhatsApp ordering is off.'
          : digits.length < 10 ? 'WhatsApp ordering is on. Add your WhatsApp number below, then Save & publish, so guests can order.'
          : m.ordering?.enabled ? 'WhatsApp ordering is on. While table ordering is on, guests still order to this dashboard.'
          : `WhatsApp ordering is on: orders go to ${w.phone}.`);
      }
    } catch (err) { ctx.toast(`Couldn't update it: ${err.message || err}`, true); }
    renderOrders(el);
    if (on) el.querySelector('#wa-phone')?.focus();
  };
  if (manage) $('#svc-enabled', el).onchange = async (e) => {
    const on = e.target.checked;
    try {
      if (await ctx.publishPart('service', { ...(m.service || {}), enabled: on }, 'table service')) ctx.toast(on ? 'Table service is on: guests at a table can call staff.' : 'Table service is off.');
    } catch (err) { ctx.toast(`Couldn't update it: ${err.message || err}`, true); }
    renderOrders(el);
  };
  const adminUrl = `${location.origin}/admin/`;
  $('#ap-win', el)?.addEventListener('click', () => {
    const bat = `@echo off\r\nrem NomNom counter: opens the dashboard in Chrome with silent printing (close Chrome first).\r\nstart "" chrome --kiosk-printing --new-window "${adminUrl}"\r\n`;
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([bat], { type: 'application/octet-stream' })), download: 'NomNom counter.bat' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
  $('#ap-mac', el)?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`open -na "Google Chrome" --args --kiosk-printing --new-window "${adminUrl}"`); ctx.toast('Copied. Paste it into Terminal and press Return.'); }
    catch { ctx.toast('Copy failed. Select the command in the help text instead.', true); }
  });
  $('#ord-autoprint', el).onclick = () => {
    const on = pref.get('autoprint') !== 'on';
    pref.set('autoprint', on ? 'on' : 'off');
    ctx.toast(on ? 'New orders now print on this device. See the setup steps for printing with no dialog.' : 'Auto-print is off.');
    renderOrders(el);
  };
  if (manage && m.whatsappOrdering?.enabled) wireWaPanel(el, m);
  if (ctx.isOwner() && (m.ordering?.enabled || m.payments?.upi)) wirePayPanel(el, m);
  if (manage) wireNoticePanel(el, m);
  $('#ord-sound', el).onclick = () => {
    pref.set('sound', pref.get('sound') === 'off' ? 'on' : 'off');
    unlockAudio();
    if (pref.get('sound') !== 'off') ring();
    renderOrders(el);
  };
  $('#push-on', el)?.addEventListener('click', async (e) => { e.target.disabled = true; await turnOnPush(); renderOrders(el); });
  $('#push-off', el)?.addEventListener('click', async () => { await turnOffPush(); renderOrders(el); });
  $('#push-test', el)?.addEventListener('click', testPush);
  $('#push-android', el)?.addEventListener('click', () => ctx.toast('Android decides whether alerts pop up. Open Settings → Apps → NomNom (or Chrome) → Notifications, open the order alerts category and turn on “Pop on screen” and sound. Then tap Send test.'));
  $('#push-ios', el)?.addEventListener('click', () => ctx.toast('On iPhone or iPad: tap Share, then “Add to Home Screen”. Open NomNom from the Home Screen and turn on alerts there.'));
  $('#ord-notif', el)?.addEventListener('click', async () => { await Notification.requestPermission(); renderOrders(el); });
  $('#ord-awake', el)?.addEventListener('click', async () => {
    const on = pref.get('awake') !== 'on';
    pref.set('awake', on ? 'on' : 'off');
    if (on) await requestWakeLock(); else { await wakeLock?.release(); wakeLock = null; }
    renderOrders(el);
  });
  $('#ord-export', el).onclick = () => downloadCsv(list.filter((o) => new Date(o.created_at) >= startOfDayIST()), `${ctx.slug}-orders-${dayKey(Date.now())}.csv`);
  el.onclick = (e) => {
    const b = e.target.closest('[data-status]');
    if (b) return setStatus(b.closest('[data-order]').dataset.order, b.dataset.status);
    const pp = e.target.closest('[data-pay]');
    if (pp) return setPay(pp.closest('[data-order]').dataset.order, pp.dataset.pay || null);
    const d = e.target.closest('[data-req-done]');
    if (d) return closeRequest(d.closest('[data-req]').dataset.req);
    const rb = e.target.closest('[data-req-bill]');
    if (rb) { const q = requests.get(rb.closest('[data-req]').dataset.req); return ctx.openBill({ place: q.table_no }); }
    const mb = e.target.closest('[data-bill]');
    if (mb) return ctx.openBill({ orderId: mb.closest('[data-order]').dataset.order });
    const p = e.target.closest('[data-print]');
    if (p) return printKot(orders.get(p.closest('[data-order]').dataset.order));
  };
  el.onchange = (e) => {
    if (e.target.matches('[data-punched]')) setPunched(e.target.closest('[data-order]').dataset.order, e.target.checked);
  };
}

/* ---------- Push alerts: new orders and table requests reach this device even when the dashboard is closed ----------
   Chrome (computer and Android) and Edge: works in the browser. iPhone/iPad: only once the dashboard is added to the
   Home Screen and opened from there (Apple's rule). The send-push Supabase function delivers them. */
let pushState = 'unknown'; // unknown | unsupported | ios-install | off | on | denied
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = () => /Android/i.test(navigator.userAgent);
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const b64ToBytes = (b) => Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b.length + 3) % 4)), (c) => c.charCodeAt(0));

async function swReg() {
  return navigator.serviceWorker.register('sw.js', { scope: './' });
}
export async function checkPush() {
  if (!CONFIG.vapidPublicKey || !('serviceWorker' in navigator)) { pushState = isIOS() && !standalone() ? 'ios-install' : 'unsupported'; return; }
  if (!('PushManager' in window) || !('Notification' in window)) { pushState = isIOS() && !standalone() ? 'ios-install' : 'unsupported'; return; }
  if (Notification.permission === 'denied') { pushState = 'denied'; return; }
  try {
    const reg = await navigator.serviceWorker.getRegistration('./');
    const sub = reg && await reg.pushManager.getSubscription();
    pushState = sub ? 'on' : 'off';
    if (sub) await saveSub(sub); // keep the server copy fresh (endpoints can change)
  } catch { pushState = 'off'; }
}
function pushButton() {
  return {
    on: `<button class="btn ghost sm" id="push-test">Alerts on · send test</button><button class="btn ghost sm" id="push-off">Turn off</button>${isAndroid() ? '<button class="btn ghost sm" id="push-android">Only hear a sound?</button>' : ''}`,
    off: '<button class="btn sm" id="push-on">Turn on alerts on this device</button>',
    'ios-install': '<button class="btn ghost sm" id="push-ios">Get alerts on this iPhone/iPad</button>',
    denied: '<span class="hint">Alerts are blocked in this browser’s settings</span>',
  }[pushState] || ('Notification' in window && Notification.permission === 'default' ? '<button class="btn ghost sm" id="ord-notif">Enable notifications</button>' : '');
}
async function saveSub(sub) {
  const j = sub.toJSON();
  const { data: { session } } = await ctx.sb.auth.getSession();
  const { error } = await ctx.sb.from('push_subscriptions').upsert({
    endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, slug: ctx.slug,
    user_id: session?.user?.id, user_agent: navigator.userAgent.slice(0, 200), updated_at: new Date().toISOString(),
  }, { onConflict: 'endpoint' });
  if (error) throw error;
}
async function turnOnPush() {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { pushState = perm === 'denied' ? 'denied' : 'off'; return ctx.toast('Alerts need permission. Allow notifications and try again.', true); }
    const reg = await swReg();
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(CONFIG.vapidPublicKey) });
    await saveSub(sub);
    pushState = 'on';
    ctx.toast('Alerts are on for this device. New orders and table requests will pop up even when the dashboard is closed.');
  } catch (err) { ctx.toast(`Couldn't turn on alerts: ${err.message || err}`, true); }
}
async function turnOffPush() {
  try {
    const reg = await navigator.serviceWorker.getRegistration('./');
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) { await ctx.sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint); await sub.unsubscribe(); }
    pushState = 'off';
    ctx.toast('Alerts are off for this device.');
  } catch (err) { ctx.toast(`Couldn't turn off alerts: ${err.message || err}`, true); }
}
async function testPush() {
  try {
    const { data, error } = await ctx.sb.functions.invoke('send-push', { body: { test: true, slug: ctx.slug } });
    if (error) throw error;
    ctx.toast(data?.sent ? 'Test alert sent. It should pop up in a few seconds.' : 'No alert was sent. Turn alerts off and on again.', !data?.sent);
  } catch (err) { ctx.toast(`Test failed: ${err.message || err}`, true); }
}

const serviceEnabled = (m) => m.service?.enabled ?? Boolean(m.ordering?.enabled);

const phoneText = (p) => (p ? String(p).replace(/(\d{5})(\d{5})/, '$1 $2') : '');
const guestLine = (o) => (o.guest_name || o.guest_phone
  ? `<p class="guest">${esc(o.guest_name || 'Guest')}${o.guest_phone ? ` · <a href="tel:+91${esc(o.guest_phone)}">${esc(phoneText(o.guest_phone))}</a>` : ''}</p>`
  : '');

function orderCard(o) {
  const next = { new: [['accepted', 'Accept', '']], accepted: [['ready', isWa(o) ? 'Ready to send' : 'Mark ready', '']], ready: [['served', isWa(o) ? 'Delivered' : isTakeaway(o) ? 'Collected' : 'Served', '']] }[o.status] || [];
  return `
    <article class="order-card st-${o.status}${o.pay ? ` pay-${o.pay}` : ''}" data-order="${esc(o.id)}">
      <header><b>#${esc(o.number)}</b>${placeText(o) ? `<span class="tbl${isWa(o) ? ' wa' : ''}">${esc(placeText(o))}</span>` : ''}
        <span class="when" title="${esc(timeStr(o.created_at))}">${esc(ago(o.created_at))}</span></header>
      ${guestLine(o)}
      ${o.address ? `<p class="addr"><b>Deliver to:</b> ${esc(o.address)}</p>` : ''}
      <ul>${o.items.map((i) => `<li><span class="q">${i.qty}×</span><span>${esc(i.name)}${i.extras?.length ? `<small class="ex">+ ${esc(extrasText(i))}</small>` : ''}</span></li>`).join('')}</ul>
      ${o.note ? `<p class="note">“${esc(o.note)}”</p>` : ''}
      ${isWa(o) ? `<p class="wa-hint">${esc(PAY_METHOD[o.pay_method] || 'Sent by WhatsApp')}. Confirm the order in your WhatsApp chat.</p>` : ''}
      ${o.status !== 'cancelled' && o.pay ? `<div class="pay-row">${payTag(o)}${o.pay === 'paid' ? '<button class="icon-txt" data-pay="upi_claimed">Undo</button>' : `<button class="btn sm ok" data-pay="paid">Mark paid</button>`}</div>` : ''}
      <footer>
        <span class="total">${esc(ctx.fmt(o.subtotal))}</span>
        ${o.status === 'cancelled' ? '<span class="tag">Cancelled</span>' : o.status === 'served' ? `<span class="tag">${isWa(o) ? 'Delivered' : isTakeaway(o) ? 'Collected' : 'Served'}</span>` : ''}
        <span class="spacer"></span>
        ${o.status !== 'cancelled' && ctx.openBill ? (o.bill_id ? '<span class="tag">Billed</span>' : '<button class="icon-txt" data-bill>Bill</button>') : ''}
        <button class="icon-txt" data-print>Print</button>
        ${['new', 'accepted'].includes(o.status) ? '<button class="icon-txt danger" data-status="cancelled">Cancel</button>' : ''}
        ${next.map(([s, l]) => `<button class="btn sm" data-status="${s}">${l}</button>`).join('')}
      </footer>
      ${o.status !== 'cancelled' ? `<label class="punch"><input type="checkbox" data-punched ${o.punched ? 'checked' : ''}> Entered in POS</label>` : ''}
    </article>`;
}

function printKot(o) {
  // A hidden frame instead of a pop-up, so it also works for automatic printing (pop-ups need a click).
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>KOT #${esc(o.number)}</title>
    <style>body{font:14px/1.4 monospace;margin:0;padding:10px;width:72mm}h1{font-size:18px;margin:0}
    .r{display:flex;justify-content:space-between}hr{border:0;border-top:1px dashed #000}@page{margin:0}</style></head><body>
    <h1>${esc(ctx.menu().name)}</h1><div class="r"><b>KOT #${esc(o.number)}</b><b>${esc(placeText(o))}</b></div>
    <div>${esc(new Date(o.created_at).toLocaleString('en-IN', { timeZone: IST }))}</div>
    ${o.guest_name || o.guest_phone ? `<div>${esc(o.guest_name || '')}${o.guest_phone ? ` · ${esc(phoneText(o.guest_phone))}` : ''}</div>` : ''}
    ${o.address ? `<div>Deliver to: ${esc(o.address)}</div>` : ''}<hr>
    ${o.items.map((i) => `<div class="r"><span>${i.qty} × ${esc(i.name)}</span><span>${esc(ctx.fmt(i.price * i.qty))}</span></div>${i.extras?.length ? `<div>&nbsp;&nbsp;+ ${esc(extrasText(i))}</div>` : ''}`).join('')}
    ${o.note ? `<hr><div>Note: ${esc(o.note)}</div>` : ''}<hr><div class="r"><b>Total</b><b>${esc(ctx.fmt(o.subtotal))}</b></div></body></html>`;
  const f = document.createElement('iframe');
  f.setAttribute('aria-hidden', 'true');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  f.srcdoc = html;
  f.onload = () => {
    try { f.contentWindow.focus(); f.contentWindow.print(); } catch { ctx.toast("Couldn't open printing on this device.", true); }
    setTimeout(() => f.remove(), 60000);
  };
  document.body.appendChild(f);
}

const PAY_CSV = { paid: 'UPI, confirmed', upi_claimed: 'UPI, not confirmed', upi_pending: 'UPI, not paid' };
function downloadCsv(list, filename) {
  const rows = [['Date', 'Time', 'Order #', 'Source', 'Table / room', 'Name', 'Phone', 'Delivery address', 'Item', 'Extras', 'Qty', 'Price', 'Line total', 'Order total', 'Status', 'Payment', 'Entered in POS', 'Note']];
  for (const o of [...list].sort((a, b) => new Date(a.created_at) - new Date(b.created_at))) {
    for (const i of o.items) {
      rows.push([dayKey(o.created_at), timeStr(o.created_at), o.number, sourceText(o), o.table_no ? placeLabel(o.table_no) : '', o.guest_name || '', o.guest_phone || '', o.address || '',
        i.name, extrasText(i), i.qty, i.price, i.qty * i.price,
        o.subtotal, o.status, PAY_CSV[o.pay] || (isWa(o) ? { upi: 'UPI (WhatsApp)', cod: 'On delivery' }[o.pay_method] || '' : ''), o.punched ? 'Yes' : 'No', o.note || '']);
    }
  }
  const csv = rows.map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(',')).join('\n');
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })), download: filename });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ==========================================================
   Insights: history + analytics
   ========================================================== */
const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['all', 'All time']];
let range = 'today';
let insKind = '';

async function fetchRange(r) {
  let from;
  let to = null;
  if (r === 'today') from = startOfDayIST();
  else if (r === 'yesterday') { from = startOfDayIST(1); to = startOfDayIST(); }
  else if (r === 'all') {
    // From the day of the restaurant's first order (every order is kept, table, room and WhatsApp alike).
    const { data: first, error } = await ctx.sb.from('orders').select('created_at').eq('slug', ctx.slug).order('created_at', { ascending: true }).limit(1);
    if (error) throw error;
    const days = first?.length ? Math.floor((startOfDayIST() - new Date(first[0].created_at)) / 864e5) + 1 : 0;
    from = startOfDayIST(Math.max(0, days));
  } else from = startOfDayIST(Number(r) - 1);
  const all = [];
  for (let page = 0; page < 20; page++) {
    let q = ctx.sb.from('orders').select('*').eq('slug', ctx.slug).gte('created_at', from.toISOString());
    if (to) q = q.lt('created_at', to.toISOString());
    const { data, error } = await q.order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    if (error) throw error;
    all.push(...data);
    if (data.length < 1000) break;
  }
  return { list: all, from, to: to || new Date() };
}

export async function renderInsights(el) {
  if (ctx.mode !== 'live') {
    el.innerHTML = '<p class="banner"><strong>Insights need the pilot backend.</strong> They are built from the orders guests place.</p>';
    return;
  }
  el.innerHTML = `
    <div class="ins-bar" role="group" aria-label="Date range">
      ${RANGES.map(([v, l]) => `<button class="seg${v === range ? ' on' : ''}" data-range="${v}" aria-pressed="${v === range}">${l}</button>`).join('')}
      <span class="spacer"></span><button class="btn ghost sm" id="ins-export">Export (CSV)</button>
    </div>
    <div id="ins-body"><p class="empty-note">Loading…</p></div>`;
  const tok = (el.__load = (el.__load || 0) + 1); // a newer range or filter click wins over a slower older load
  const stale = () => el.__load !== tok;
  $$('[data-range]', el).forEach((b) => { b.onclick = () => { range = b.dataset.range; renderInsights(el); }; });
  let res;
  try { res = await fetchRange(range); } catch (e) { if (!stale()) $('#ins-body', el).innerHTML = `<p class="error">Couldn't load orders: ${esc(e.message)}</p>`; return; }
  if (stale()) return;
  const m = ctx.menu();
  const kinds = orderKinds(m, res.list);
  if (insKind && !kinds.includes(insKind)) insKind = '';
  const counts = { all: res.list.length, ...Object.fromEntries(kinds.map((k) => [k, res.list.filter((o) => kindOf(o) === k).length])) };
  const shown = { ...res, list: insKind ? res.list.filter((o) => kindOf(o) === insKind) : res.list };
  const visits = await visitCounts(res.from, res.to).catch(() => null);
  if (stale()) return;
  $('#ins-export', el).onclick = () => downloadCsv(shown.list, `${ctx.slug}-orders-${range}${insKind ? `-${insKind}` : ''}.csv`);
  $('#ins-body', el).innerHTML = kindChips(kinds, insKind, counts, 'data-ikind') + visitsHtml(visits, shown.list) + insightsHtml(shown) + orderListHtml(shown.list);
  el.querySelectorAll('[data-ikind]').forEach((b) => { b.onclick = () => { insKind = b.dataset.ikind; renderInsights(el); }; });
  bindTooltips($('#ins-body', el));
  $('#ol-more', el)?.addEventListener('click', () => {
    $('#ol-list', el).innerHTML = [...shown.list].reverse().map(orderRow).join(''); // same filter as the first rows
    $('#ol-more', el).remove();
  });
}

/* Menu opens in the period: from a QR code at the venue vs a shared link (needs scans-and-stats.sql). */
async function visitCounts(from, to) {
  const q = (kind) => ctx.sb.from('menu_visits').select('id', { count: 'exact', head: true }).eq('slug', ctx.slug).eq('kind', kind)
    .gte('created_at', from.toISOString()).lt('created_at', to.toISOString());
  const [a, b] = await Promise.all([q('qr'), q('link')]);
  return a.error ? null : { qr: a.count || 0, link: b.count || 0 };
}
function visitsHtml(v, list) {
  if (!v) return '';
  const ok = list.filter((o) => o.status !== 'cancelled').length;
  return `<div class="kpis visits">
      <div class="kpi"><span class="kpi-l">QR scans</span><span class="kpi-v">${v.qr}</span><span class="kpi-s">menu opened from a QR code</span></div>
      <div class="kpi"><span class="kpi-l">Shared link opens</span><span class="kpi-v">${v.link}</span><span class="kpi-s">WhatsApp, Instagram, Google…</span></div>
      <div class="kpi"><span class="kpi-l">Orders per 100 scans</span><span class="kpi-v">${v.qr ? (ok / v.qr * 100).toFixed(1) : '—'}</span><span class="kpi-s">how often a scan becomes an order</span></div>
    </div>`;
}

/* Every order in the chosen period, newest first, with the guest's details, so the owner can look any order up. */
const ST_LABEL = { new: 'New', accepted: 'Preparing', ready: 'Ready', served: 'Served', cancelled: 'Cancelled' };
const OL_FIRST = 60;
function orderRow(o) {
  const when = new Date(o.created_at).toLocaleString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const pay = o.pay === 'paid' ? 'Paid by UPI' : o.pay === 'upi_claimed' ? 'Says paid by UPI' : isWa(o) ? { upi: 'UPI (WhatsApp)', cod: 'Pay on delivery' }[o.pay_method] || '' : '';
  return `
    <article class="ol-row st-${esc(o.status)}">
      <div class="ol-top"><b>#${esc(o.number)}</b><span class="ol-when">${esc(when)}</span>
        ${placeText(o) ? `<span class="tbl${isWa(o) ? ' wa' : ''}">${esc(placeText(o))}</span>` : ''}
        <span class="spacer"></span><span class="ol-st">${esc(o.status === 'served' && isWa(o) ? 'Delivered' : o.status === 'served' && isTakeaway(o) ? 'Collected' : ST_LABEL[o.status] || o.status)}</span>
        <b class="ol-total">${esc(ctx.fmt(o.subtotal))}</b></div>
      ${o.guest_name || o.guest_phone ? `<p class="ol-guest">${esc(o.guest_name || 'Guest')}${o.guest_phone ? ` · <a href="tel:+91${esc(o.guest_phone)}">${esc(phoneText(o.guest_phone))}</a>` : ''}</p>` : ''}
      ${o.address ? `<p class="ol-guest"><b>Deliver to:</b> ${esc(o.address)}</p>` : ''}
      <p class="ol-items">${esc(itemsText(o))}</p>
      ${o.note || pay ? `<p class="ol-meta">${pay ? `<span>${esc(pay)}</span>` : ''}${o.note ? `<span>“${esc(o.note)}”</span>` : ''}</p>` : ''}
    </article>`;
}
function orderListHtml(list) {
  if (!list.length) return '';
  const newest = [...list].reverse();
  return `
    <section class="panel ins-orders">
      <h3>All orders <small>${list.length}</small></h3>
      <p class="hint">Every order in this period (table, room, takeaway and WhatsApp) with the guest's name, phone and items. Orders are kept for good: pick All time to see them all, or Export (CSV) for a spreadsheet.</p>
      <div id="ol-list">${newest.slice(0, OL_FIRST).map(orderRow).join('')}</div>
      ${list.length > OL_FIRST ? `<button class="btn ghost sm" id="ol-more">Show all ${list.length} orders</button>` : ''}
    </section>`;
}

function insightsHtml({ list, from, to }) {
  const m = ctx.menu();
  const ok = list.filter((o) => o.status !== 'cancelled');
  const cancelled = list.length - ok.length;
  const revenue = ok.reduce((a, o) => a + Number(o.subtotal), 0);
  const lines = ok.flatMap((o) => o.items);
  const units = lines.reduce((a, i) => a + i.qty, 0);
  if (!list.length) return '<div class="empty-ins"><p>No orders in this period yet.</p><p class="hint">Turn on table ordering or WhatsApp ordering in the Orders tab. Every order guests place shows up here.</p></div>';

  // Video impact
  const vidLines = lines.filter((i) => i.video);
  const vidUnits = vidLines.reduce((a, i) => a + i.qty, 0);
  const vidRevenue = vidLines.reduce((a, i) => a + i.qty * i.price, 0);
  const menuVid = m.dishes.filter((d) => d.video).length;
  const menuPhoto = m.dishes.length - menuVid;
  const perVid = menuVid ? vidUnits / menuVid : 0;
  const perPhoto = menuPhoto ? (units - vidUnits) / menuPhoto : 0;
  const lift = perPhoto ? perVid / perPhoto : 0;

  // Prep speed: median minutes from order to ready
  const prepMins = ok.filter((o) => o.ready_at).map((o) => (new Date(o.ready_at) - new Date(o.created_at)) / 60000).sort((a, b) => a - b);
  const medPrep = prepMins.length ? prepMins[Math.floor(prepMins.length / 2)] : null;
  const unpunched = ok.filter((o) => !o.punched).length;

  // Series
  const multiDay = (to - from) > 36 * 3600e3;
  let series;
  if (multiDay) {
    const days = [];
    for (let t = new Date(from); t < to; t = new Date(t.getTime() + 864e5)) days.push(dayKey(t));
    const byDay = new Map(days.map((d) => [d, 0]));
    for (const o of ok) byDay.set(dayKey(o.created_at), (byDay.get(dayKey(o.created_at)) || 0) + Number(o.subtotal));
    series = { title: 'Revenue by day', rows: [...byDay].map(([d, v]) => ({ label: new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }), value: v, tip: ctx.fmt(v) })) };
  } else {
    const byHour = new Map();
    for (const o of ok) byHour.set(hourOf(o.created_at), (byHour.get(hourOf(o.created_at)) || 0) + Number(o.subtotal));
    const hrs = [...byHour.keys()];
    const lo = Math.min(8, ...hrs);
    const hi = Math.max(22, ...hrs);
    series = { title: 'Revenue by hour', rows: Array.from({ length: hi - lo + 1 }, (_, i) => ({ label: hourLabel(lo + i), value: byHour.get(lo + i) || 0, tip: ctx.fmt(byHour.get(lo + i) || 0) })) };
  }
  const hours = new Map();
  for (const o of ok) hours.set(hourOf(o.created_at), (hours.get(hourOf(o.created_at)) || 0) + 1);
  const hrsK = [...hours.keys()];
  const hLo = Math.min(8, ...hrsK);
  const hHi = Math.max(22, ...hrsK);
  const busy = Array.from({ length: hHi - hLo + 1 }, (_, i) => ({ label: hourLabel(hLo + i), value: hours.get(hLo + i) || 0, tip: `${hours.get(hLo + i) || 0} orders` }));

  // Items
  const byItem = new Map();
  for (const i of lines) {
    const e = byItem.get(i.id) || { name: i.name, video: i.video, qty: 0, rev: 0, category: i.category };
    e.qty += i.qty; e.rev += i.qty * i.price;
    byItem.set(i.id, e);
  }
  const top = [...byItem.values()].sort((a, b) => b.qty - a.qty || b.rev - a.rev).slice(0, 10);
  const sold = new Set(byItem.keys());
  const neverOrdered = m.dishes.filter((d) => d.available !== false && !sold.has(d.id));
  const byCat = new Map();
  for (const i of lines) byCat.set(i.category || 'Other', (byCat.get(i.category || 'Other') || 0) + i.qty * i.price);
  const cats = [...byCat].sort((a, b) => b[1] - a[1]).map(([c, v]) => ({ label: c, value: v, tip: ctx.fmt(v) }));
  const byTable = new Map();
  for (const o of ok) if (o.table_no) byTable.set(o.table_no, (byTable.get(o.table_no) || 0) + 1);
  const tables = [...byTable].sort((a, b) => b[1] - a[1]).slice(0, 8);

  const kpi = (label, value, sub = '') => `<div class="kpi"><span class="kpi-l">${label}</span><span class="kpi-v">${value}</span>${sub ? `<span class="kpi-s">${sub}</span>` : ''}</div>`;
  return `
    <div class="kpis">
      ${kpi('Revenue', esc(ctx.fmt(revenue)), cancelled ? `${cancelled} cancelled not counted` : '')}
      ${kpi('Orders', ok.length)}
      ${kpi('Average order', esc(ctx.fmt(ok.length ? revenue / ok.length : 0)))}
      ${kpi('Items sold', units)}
      ${kpi('Time to ready', medPrep == null ? '—' : `${Math.round(medPrep)} min`, medPrep == null ? 'Mark orders ready to measure' : 'median, order → ready')}
      ${kpi('Not in POS yet', unpunched, unpunched ? 'orders not marked "Entered in POS"' : 'all entered')}
    </div>

    <section class="panel video-impact">
      <h3>Video items</h3>
      <div class="vi-grid">
        ${kpi('Share of items sold', `${units ? Math.round((vidUnits / units) * 100) : 0}%`, `${vidUnits} of ${units} items had a video`)}
        ${kpi('Revenue from video items', esc(ctx.fmt(vidRevenue)), revenue ? `${Math.round((vidRevenue / revenue) * 100)}% of revenue` : '')}
        ${kpi('Sales per item', lift ? `${lift.toFixed(1)}×` : '—', lift ? `a video item sells ${lift >= 1 ? `${lift.toFixed(1)}× as much as` : 'less than'} a photo-only item, on average` : 'Needs sales of both kinds')}
      </div>
      <p class="hint">${menuVid} of ${m.dishes.length} menu items have a video.</p>
    </section>

    <section class="panel"><h3>${series.title}</h3>${barChart(series.rows, { money: true })}</section>
    <section class="panel"><h3>Busiest hours <small>orders placed</small></h3>${barChart(busy)}</section>

    <div class="two">
      <section class="panel"><h3>Top items</h3>
        <table class="tbl"><thead><tr><th>#</th><th>Item</th><th class="n">Sold</th><th class="n">Revenue</th></tr></thead>
        <tbody>${top.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.name)}${t.video ? ' <span class="tag vid">Video</span>' : ''}</td><td class="n">${t.qty}</td><td class="n">${esc(ctx.fmt(t.rev))}</td></tr>`).join('')}</tbody></table>
      </section>
      <section class="panel"><h3>Revenue by category</h3>${hbarChart(cats)}</section>
    </div>

    <div class="two">
      <section class="panel"><h3>Busiest tables</h3>
        ${tables.length ? `<table class="tbl"><thead><tr><th>Table</th><th class="n">Orders</th></tr></thead><tbody>${tables.map(([t, n]) => `<tr><td>${esc(t)}</td><td class="n">${n}</td></tr>`).join('')}</tbody></table>` : '<p class="hint">No table numbers yet.</p>'}
      </section>
      <section class="panel"><h3>Not ordered in this period <small>${neverOrdered.length} items</small></h3>
        <p class="hint">Candidates for a better photo, a video, a new description, or a spot in a featured list.</p>
        <p class="never">${neverOrdered.slice(0, 30).map((d) => `<span class="tag">${esc(d.name)}</span>`).join(' ')}${neverOrdered.length > 30 ? ` +${neverOrdered.length - 30} more` : ''}</p>
      </section>
    </div>

    <section class="panel"><h3>Order history <small>${list.length} orders</small></h3>
      <div class="tbl-wrap"><table class="tbl hist"><thead><tr><th>When</th><th>#</th><th>Table</th><th>Items</th><th class="n">Total</th><th>Status</th><th>POS</th></tr></thead>
      <tbody>${[...list].reverse().slice(0, 300).map((o) => `<tr class="${o.status === 'cancelled' ? 'muted' : ''}">
        <td>${esc(new Date(o.created_at).toLocaleString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}</td>
        <td>${o.number}</td><td>${esc(o.table_no || '—')}</td><td>${esc(itemsText(o))}</td><td class="n">${esc(ctx.fmt(o.subtotal))}</td>
        <td>${esc(o.status)}</td><td>${o.punched ? 'Yes' : '—'}</td></tr>`).join('')}</tbody></table></div>
      ${list.length > 300 ? '<p class="hint">Showing the latest 300. Export the CSV for the full list.</p>' : ''}
    </section>`;
}

const hourLabel = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'a' : 'p'}`;

/* Single-series bar charts (one hue, no legend; the title names the series). Hover/tap shows the value. */
export function barChart(rows, { money = false } = {}) {
  const W = 640;
  const H = 180;
  const pad = { l: 44, r: 8, t: 10, b: 24 };
  const max = Math.max(1, ...rows.map((r) => r.value));
  const step = money ? niceStep(max) : Math.max(1, Math.round(niceStep(max))); // counts step in whole numbers
  const top = Math.ceil(max / step) * step;
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const bw = iw / rows.length;
  const gap = Math.min(6, bw * 0.25);
  const ticks = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);
  const every = Math.ceil(rows.length / 12);
  const short = (v) => (money ? (v >= 1000 ? `₹${Math.round(v / 100) / 10}k` : `₹${Math.round(v)}`) : String(Math.round(v)));
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart">
    ${ticks.map((v) => { const y = pad.t + ih - (v / top) * ih; return `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}"/><text class="ax" x="${pad.l - 6}" y="${y + 4}" text-anchor="end">${short(v)}</text>`; }).join('')}
    ${rows.map((r, i) => {
      const h = (r.value / top) * ih;
      const x = pad.l + i * bw + gap / 2;
      const y = pad.t + ih - h;
      const w = Math.max(1, bw - gap);
      const rr = Math.min(4, w / 2, h);
      const path = h > 0 ? `M${x},${pad.t + ih} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${pad.t + ih} Z` : '';
      return `<g class="bar" data-tip="${esc(r.label)}: ${esc(r.tip)}">
        <rect class="hit" x="${pad.l + i * bw}" y="${pad.t}" width="${bw}" height="${ih}"/>
        ${path ? `<path d="${path}"/>` : ''}
        ${i % every === 0 ? `<text class="ax" x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${esc(r.label)}</text>` : ''}</g>`;
    }).join('')}
    <line class="base" x1="${pad.l}" x2="${W - pad.r}" y1="${pad.t + ih}" y2="${pad.t + ih}"/>
  </svg>`;
}

export function hbarChart(rows) {
  if (!rows.length) return '<p class="hint">No sales yet.</p>';
  const max = Math.max(1, ...rows.map((r) => r.value));
  return `<div class="hbars">${rows.map((r) => `
    <div class="hbar" data-tip="${esc(r.label)}: ${esc(r.tip)}"><span class="hb-l">${esc(r.label)}</span>
      <span class="hb-track"><span class="hb-fill" style="width:${Math.max(2, (r.value / max) * 100)}%"></span></span>
      <span class="hb-v">${esc(r.tip)}</span></div>`).join('')}</div>`;
}

function niceStep(max) {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) || p * 10;
}

export function bindTooltips(root) {
  let tip = $('.chart-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'chart-tip'; tip.hidden = true; document.body.append(tip); }
  const show = (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) { tip.hidden = true; return; }
    tip.textContent = t.dataset.tip;
    tip.hidden = false;
    const x = Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, e.clientX - tip.offsetWidth / 2));
    tip.style.left = `${x}px`;
    tip.style.top = `${e.clientY - tip.offsetHeight - 12}px`;
  };
  root.addEventListener('pointermove', show);
  root.addEventListener('pointerdown', show);
  root.addEventListener('pointerleave', () => { tip.hidden = true; });
}

/* ==========================================================
   Tables & QR codes (+ Wi-Fi join code)
   ========================================================== */
export function loadQrLib() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  return new Promise((resolve, reject) => {
    const s = Object.assign(document.createElement('script'), { src: QR_LIB, onload: () => resolve(window.qrcode), onerror: reject });
    document.head.append(s);
  });
}

export function qrSvg(text, size = 200) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const q = 2; // quiet zone in modules
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q},${r + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + q * 2} ${n + q * 2}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

const wifiEsc = (s) => String(s).replace(/([\\;,:"])/g, '\\$1');
const wifiString = (w) => `WIFI:T:${w.security === 'nopass' ? 'nopass' : w.security || 'WPA'};S:${wifiEsc(w.ssid)};${w.security === 'nopass' ? '' : `P:${wifiEsc(w.password || '')};`}${w.hidden ? 'H:true;' : ''};`;

/* Room numbers: "101-110, 201-205, Suite" → each listed (a bare count isn't used for rooms). */
function roomLabels(spec) {
  const out = [];
  for (const part of String(spec || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const r = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (r) for (let i = Number(r[1]); i <= Math.min(Number(r[2]), Number(r[1]) + 299); i++) out.push(String(i));
    else out.push(part.replace(/^room\s*/i, '').slice(0, 7));
  }
  return [...new Set(out)];
}

export function tableLabels(spec) {
  // "12" → 1..12 ; "1-8, Patio 1, Patio 2" → as listed
  const out = [];
  for (const part of String(spec || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) for (let i = Number(range[1]); i <= Math.min(Number(range[2]), Number(range[1]) + 199); i++) out.push(String(i));
    else if (/^\d+$/.test(part) && out.length === 0 && !String(spec).includes(',')) for (let i = 1; i <= Math.min(200, Number(part)); i++) out.push(String(i));
    else out.push(part.slice(0, 12));
  }
  return [...new Set(out)];
}

export async function renderTables(el) {
  const m = ctx.menu();
  m.tables ||= { spec: '10' };
  m.rooms ||= { spec: '' };
  const showTables = hasTables(m) || venueType(m) === 'delivery';
  const showRooms = hasRooms(m);
  m.wifi ||= null;
  const w = m.wifi || { ssid: '', password: '', security: 'WPA', hidden: false };
  const base = new URL('../', location.href);
  base.search = '';
  const menuUrl = (t) => `${base.href}?r=${encodeURIComponent(ctx.slug)}&t=${encodeURIComponent(t)}`;
  el.innerHTML = `
    <div class="tq-grid">
      ${showTables ? `<section class="panel">
        <h3>Tables</h3>
        <label class="field">Table numbers <small>a count ("12"), a range ("1-12"), or names separated by commas ("1-8, Patio 1, Patio 2")</small>
          <input class="input" id="tq-spec" value="${esc(m.tables.spec)}"></label>
        <p class="hint" id="tq-count"></p>
      </section>` : ''}
      ${showRooms ? `<section class="panel">
        <h3>Rooms</h3>
        <label class="field">Room numbers <small>a range ("101-120") or numbers separated by commas ("101-110, 201-210, Suite")</small>
          <input class="input" id="tq-rooms" value="${esc(m.rooms.spec)}" placeholder="e.g. 101-110, 201-210"></label>
        <p class="hint" id="tq-rcount"></p>
      </section>` : ''}
      <section class="panel">
        <h3>Guest Wi-Fi <small>optional</small></h3>
        <p class="hint">Adds a second code to each table card that joins the Wi-Fi when scanned with the phone camera, and a Wi-Fi button on the menu.
          Use a guest network: the password is printed on the cards and shown on the menu.</p>
        <div class="row2">
          <label class="field">Network name (SSID)<input class="input" id="wf-ssid" value="${esc(w.ssid)}" autocomplete="off"></label>
          <label class="field">Password<input class="input" id="wf-pass" value="${esc(w.password)}" autocomplete="off"></label>
        </div>
        <div class="row2">
          <label class="field">Security<select class="input" id="wf-sec">
            ${[['WPA', 'WPA / WPA2 / WPA3'], ['WEP', 'WEP'], ['nopass', 'None (open)']].map(([v, l]) => `<option value="${v}" ${w.security === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="field check"><input type="checkbox" id="wf-hidden" ${w.hidden ? 'checked' : ''}> Hidden network</label>
        </div>
      </section>
    </div>
    <div class="tq-actions">
      <button class="btn" id="tq-print">Print all table cards</button>
      <span class="hint">Changes to tables or Wi-Fi are saved with <b>Save &amp; publish</b>.</span>
    </div>
    <div class="cards" id="tq-cards"><p class="empty-note">Generating codes…</p></div>`;

  try { await loadQrLib(); } catch { $('#tq-cards', el).innerHTML = '<p class="error">Couldn\'t load the QR code generator. Check your connection.</p>'; return; }

  const draw = () => {
    const labels = showTables ? tableLabels(m.tables.spec) : [];
    const rooms = showRooms ? roomLabels(m.rooms.spec) : [];
    const wifi = m.wifi?.ssid ? m.wifi : null;
    if (showTables) $('#tq-count', el).textContent = `${labels.length} table card${labels.length === 1 ? '' : 's'}.`;
    if (showRooms) $('#tq-rcount', el).textContent = `${rooms.length} room card${rooms.length === 1 ? '' : 's'}.`;
    const cards = [...labels.map((t) => tableCard(t, menuUrl(t), wifi, placeLabel(t))), ...rooms.map((r) => tableCard(roomId(r), menuUrl(roomId(r)), wifi, `Room ${r}`))];
    $('#tq-cards', el).innerHTML = cards.join('') || `<p class="empty-note">Add ${showRooms && !showTables ? 'room' : 'table'} numbers above.</p>`;
  };
  const save = () => {
    if (showTables) m.tables = { spec: $('#tq-spec', el).value.trim() || '1' };
    if (showRooms) m.rooms = { spec: $('#tq-rooms', el).value.trim() };
    const ssid = $('#wf-ssid', el).value.trim();
    m.wifi = ssid ? { ssid, password: $('#wf-pass', el).value, security: $('#wf-sec', el).value, hidden: $('#wf-hidden', el).checked } : null;
    ctx.setDirty(true);
    draw();
  };
  let t;
  el.oninput = (e) => { if (e.target.closest('.tq-grid')) { clearTimeout(t); t = setTimeout(save, 300); } };
  el.onchange = (e) => { if (e.target.closest('.tq-grid')) save(); };
  el.onclick = (e) => {
    if (e.target.closest('#tq-print')) return printCards($$('.tcard', el));
    const one = e.target.closest('[data-print-card]');
    if (one) return printCards([one.closest('.tcard')]);
    const dl = e.target.closest('[data-png]');
    if (dl) downloadCardPng(dl.closest('.tcard'), dl.dataset.png);
  };
  draw();
}

function tableCard(t, url, wifi, label = `Table ${t}`) {
  const m = ctx.menu();
  const [word, ...rest] = label.split(' ');
  return `
    <article class="tcard" data-table="${esc(t)}" data-label="${esc(label)}">
      <div class="tc-inner">
        <div class="tc-head"><span class="tc-name">${esc(m.name)}</span><span class="tc-table">${rest.length ? `${esc(word)} <b>${esc(rest.join(' '))}</b>` : `<b>${esc(label)}</b>`}</span></div>
        <div class="tc-codes${wifi ? ' two' : ''}">
          ${wifi ? `<figure>${qrSvg(wifiString(wifi), 150)}<figcaption><b>1. Join Wi-Fi</b><span>${esc(wifi.ssid)}</span>${wifi.password && wifi.security !== 'nopass' ? `<span>Password: ${esc(wifi.password)}</span>` : ''}</figcaption></figure>` : ''}
          <figure>${qrSvg(url, wifi ? 150 : 190)}<figcaption><b>${wifi ? '2. ' : ''}Scan for the menu</b><span>Point your phone camera here</span></figcaption></figure>
        </div>
      </div>
      <div class="tc-tools no-print">
        <a href="${esc(url)}" target="_blank" rel="noopener" class="icon-txt">Open link</a>
        <button class="icon-txt" data-png="${esc(t)}">Download PNG</button>
        <button class="icon-txt" data-print-card>Print</button>
      </div>
    </article>`;
}

function printCards(cards) {
  const w = window.open('', '_blank');
  if (!w) return ctx.toast('Allow pop-ups to print the cards.', true);
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Table cards · ${esc(ctx.menu().name)}</title>
  <style>
    *{box-sizing:border-box;margin:0}body{font-family:Inter,system-ui,sans-serif;color:#111;background:#fff}
    .sheet{display:grid;grid-template-columns:1fr 1fr;gap:8mm;padding:10mm}
    .tc-inner{border:1.5px solid #111;border-radius:6mm;padding:7mm;break-inside:avoid;height:128mm;display:flex;flex-direction:column}
    .tc-head{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #ddd;padding-bottom:4mm}
    .tc-name{font:600 15pt Georgia,serif}.tc-table{font-size:11pt}.tc-table b{font-size:20pt}
    .tc-codes{flex:1;display:flex;justify-content:center;align-items:center;gap:6mm}
    figure{display:flex;flex-direction:column;align-items:center;gap:3mm;text-align:center}
    figure svg{width:46mm;height:46mm}.tc-codes:not(.two) figure svg{width:62mm;height:62mm}
    figcaption{display:flex;flex-direction:column;gap:1mm;font-size:9pt;color:#444}figcaption b{color:#111;font-size:11pt}
    @page{size:A4;margin:0}
  </style></head><body><div class="sheet">${cards.map((c) => `<div>${c.querySelector('.tc-inner').outerHTML}</div>`).join('')}</div>
  <script>window.onload=()=>setTimeout(()=>window.print(),200)<\/script></body></html>`);
  w.document.close();
}

async function downloadCardPng(card, t) {
  // Draw the card on a canvas: name, table, and the QR code(s) as images.
  const scale = 3;
  const W = 600;
  const H = 760;
  const c = Object.assign(document.createElement('canvas'), { width: W * scale, height: H * scale });
  const g = c.getContext('2d');
  g.scale(scale, scale);
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#111'; g.lineWidth = 3; g.beginPath(); g.roundRect(12, 12, W - 24, H - 24, 28); g.stroke();
  g.fillStyle = '#111'; g.font = '600 30px Georgia, serif'; g.fillText(ctx.menu().name, 44, 80);
  g.font = '500 22px system-ui, sans-serif'; g.textAlign = 'right'; g.fillText(card.dataset.label || `Table ${t}`, W - 44, 80); g.textAlign = 'left';
  const svgs = $$('figure svg', card);
  const caps = $$('figcaption', card).map((f) => [...f.children].map((x) => x.textContent));
  const size = svgs.length === 2 ? 230 : 380;
  const gap = 40;
  let x = (W - (svgs.length * size + (svgs.length - 1) * gap)) / 2;
  for (let i = 0; i < svgs.length; i++) {
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgs[i].outerHTML)}`;
    await img.decode();
    const y = svgs.length === 2 ? 200 : 140;
    g.drawImage(img, x, y, size, size);
    g.textAlign = 'center';
    caps[i].forEach((line, j) => {
      g.font = j === 0 ? '700 22px system-ui, sans-serif' : '400 17px system-ui, sans-serif';
      g.fillStyle = j === 0 ? '#111' : '#555';
      g.fillText(line, x + size / 2, y + size + 36 + j * 26);
    });
    g.textAlign = 'left';
    x += size + gap;
  }
  const a = Object.assign(document.createElement('a'), { href: c.toDataURL('image/png'), download: `${ctx.slug}-table-${t}.png` });
  a.click();
}
