/* ==========================================================
   Dashboard: Bills tab
   - Bill details (the owner fills them in once): legal name, address, GSTIN, tax rates, number series
   - Ready to bill: orders not on a bill yet, grouped by table or room; or start an empty bill
   - Make a bill: orders + extra lines, room charges, customer, discount, advance → a numbered GST bill
   - Bills of the month: view, print (A4 or 80 mm slip), download, mark paid, cancel, CSV for the accountant
   Needs supabase/bills.sql: issue_bill() gives the number and keeps the bill; it can't be changed afterwards.
   ========================================================== */
import { openDialog } from './dialog.js';
import { loadQrLib, qrSvg } from './ops.js';
import { placeLabel, isRoom, hasRooms, hasTables, venueType } from '../assets/js/venue.js';
import { compute, inWords, gstinError, stateList, STATES, stateTaxName, SAC, SCHEMES, docTitle, cleanPrefix, NEEDS_NAME, ROOM_LIMIT } from './gst.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const IST = 'Asia/Kolkata';
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plain = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (d) => new Date(d).toLocaleString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const dateOnly = (v) => (v ? new Date(`${v}T00:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric' }) : '');
const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: IST });
const PAY = [['unpaid', 'Not paid yet'], ['cash', 'Cash'], ['card', 'Card'], ['upi', 'UPI'], ['bank', 'Bank transfer'], ['other', 'Other']];
const payLabel = (k) => PAY.find(([x]) => x === k)?.[1] || k;
const needsSql = (m) => /bill_settings|issue_bill|public\.bills|bill_id|schema cache/i.test(m || '');
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));

let c; // { sb, slug, mode, menu, toast, owner, want }
let cfg = null; // bill details
let root;
let month = '';
let find = '';
let screen = 0; // bumps on every screen change; slow loads check it before drawing
const here = () => { const s = ++screen; return () => s === screen && root.isConnected; };

export async function renderBills(v, ctx) {
  c = ctx;
  root = v;
  if (c.mode !== 'live') { v.innerHTML = '<p class="banner"><strong>Bills need the pilot backend.</strong> Connect Supabase (see supabase/README.md) to make bills.</p>'; return; }
  v.innerHTML = '<p class="hint">Loading bills…</p>';
  const on = here();
  const { data, error } = await c.sb.from('bill_settings').select('data').eq('slug', c.slug).maybeSingle();
  if (!on()) return;
  if (error) { v.innerHTML = `<div class="panel"><h3>Bills</h3><p class="error">${needsSql(error.message) ? 'Bills aren\'t switched on yet. Please contact NomNom.' : esc(error.message)}</p></div>`; return; }
  cfg = data?.data?.legalName ? data.data : null;
  if (!cfg) return settingsScreen(true);
  if (c.want) return openWanted(c.want);
  return home();
}

/* ---------- Bill details ---------- */
function settingsScreen(first = false) {
  here();
  if (!c.owner) {
    root.innerHTML = '<div class="panel"><h3>Bills aren\'t set up yet</h3><p>Ask the owner to open the Bills tab and fill in the bill details (business name, address and GSTIN).</p></div>';
    return;
  }
  const m = c.menu();
  const s = cfg || { scheme: 'regular', tradeName: m.name, prefix: cleanPrefix(c.slug.replace(/-/g, '').slice(0, 3)), foodRate: 5, inclusive: false, roundOff: true, showLogo: Boolean(m.logo), phone: '', state: '07' };
  const rooms = hasRooms(m);
  root.innerHTML = `
    <form class="panel bill-set" novalidate>
      <h3>${first ? 'Set up your bills' : 'Bill details'}</h3>
      <p>These are printed on every bill. ${first ? 'Fill them in once; you can change them later for new bills.' : 'Changes apply to new bills only.'}</p>
      <fieldset class="field venue-pick three"><legend>Your GST registration</legend>
        ${SCHEMES.map(([k, l, d]) => `<label class="venue-opt"><input type="radio" name="scheme" value="${k}" ${(s.scheme || 'regular') === k ? 'checked' : ''}><span><b>${l}</b><small>You give a “${d}”</small></span></label>`).join('')}
      </fieldset>
      <div class="bs-grid">
        <label class="field" data-reg>GSTIN<input class="input" name="gstin" maxlength="15" value="${esc(s.gstin || '')}" placeholder="07AAAAA0000A1Z5" autocapitalize="characters" autocomplete="off" spellcheck="false"></label>
        <label class="field">Legal business name <small>as on your GST certificate or licence</small><input class="input" name="legalName" maxlength="120" value="${esc(s.legalName || '')}" placeholder="e.g. Sharma Foods Pvt Ltd"></label>
        <label class="field">Name on the bill <small>your restaurant or hotel</small><input class="input" name="tradeName" maxlength="80" value="${esc(s.tradeName || m.name || '')}"></label>
        <label class="field">State<select class="input" name="state">${stateList.map(([k, l]) => `<option value="${k}" ${String(s.state) === k ? 'selected' : ''}>${esc(l)} (${k})</option>`).join('')}</select></label>
        <label class="field wide">Address<textarea class="input" name="address" rows="2" maxlength="300" placeholder="Building, street, area, city, PIN code">${esc(s.address || '')}</textarea></label>
        <label class="field">Phone <small>optional</small><input class="input" name="phone" type="tel" maxlength="30" value="${esc(s.phone || '')}"></label>
        <label class="field">Email <small>optional</small><input class="input" name="email" type="email" maxlength="80" value="${esc(s.email || '')}"></label>
        <label class="field">FSSAI licence number <small>14 digits, required on food bills</small><input class="input" name="fssai" inputmode="numeric" maxlength="17" value="${esc(s.fssai || '')}"></label>
      </div>
      <div data-gst>
        <h4>Tax</h4>
        <div class="bs-grid">
          <label class="field">GST on food and drinks<select class="input" name="foodRate"><option value="5" ${Number(s.foodRate ?? 5) === 5 ? 'selected' : ''}>5% (2.5% CGST + 2.5% SGST)</option><option value="18" ${Number(s.foodRate) === 18 ? 'selected' : ''}>18% (hotel with rooms above ₹7,500)</option></select></label>
          <label class="field">VAT on alcohol, % <small>outside GST; leave empty if you don't serve any</small><input class="input" name="vat" inputmode="decimal" value="${esc(s.vat || '')}" placeholder="e.g. 25"></label>
        </div>
        <label class="switch-row"><input type="checkbox" name="inclusive" ${s.inclusive ? 'checked' : ''}><span><b>My menu prices already include GST</b> <small>the bill then works the tax out of the price instead of adding it on top</small></span></label>
        <p class="hint">Restaurants charge 5%. 18% is only for a restaurant inside a hotel that charged more than ₹7,500 a night for any room last year.
          ${rooms ? 'Room charges pick their own rate: 5% up to ₹7,500 a night, 18% above.' : ''} If you're unsure, ask your accountant.</p>
      </div>
      <h4>Bill numbers</h4>
      <div class="bs-grid">
        <label class="field">Prefix <small>up to 4 letters or digits</small><input class="input" name="prefix" maxlength="4" value="${esc(s.prefix || '')}" autocapitalize="characters" autocomplete="off"></label>
        <label class="field">Next number <small>only if you're continuing this year's series</small><input class="input" name="startNo" inputmode="numeric" maxlength="6" value="${esc(s.startFy === fyNow() ? s.startNo || '' : '')}" placeholder="1"></label>
      </div>
      <p class="hint" id="bs-eg"></p>
      <label class="switch-row"><input type="checkbox" name="roundOff" ${s.roundOff === false ? '' : 'checked'}><span><b>Round the total to the nearest rupee</b></span></label>
      ${m.logo ? `<label class="switch-row"><input type="checkbox" name="showLogo" ${s.showLogo ? 'checked' : ''}><span><b>Print your logo</b></span></label>` : ''}
      <label class="field">Line at the bottom <small>optional</small><input class="input" name="footer" maxlength="160" value="${esc(s.footer || '')}" placeholder="Thank you, visit again!"></label>
      <p class="error" id="bs-err" role="alert"></p>
      <div class="np-foot"><button class="btn" type="submit">${first ? 'Save and start billing' : 'Save bill details'}</button>${first ? '' : '<button class="btn ghost" type="button" data-back>Cancel</button>'}</div>
    </form>`;
  const f = $('form', root);
  const el = f.elements;
  const sync = () => {
    const reg = el.scheme.value !== 'none';
    $$('[data-reg]', f).forEach((x) => { x.hidden = !reg; });
    $$('[data-gst]', f).forEach((x) => { x.hidden = el.scheme.value !== 'regular'; });
    const g = el.gstin.value.trim().toUpperCase();
    el.state.disabled = reg && STATES[g.slice(0, 2)] !== undefined && g.length === 15;
    if (el.state.disabled) el.state.value = g.slice(0, 2);
    const p = cleanPrefix(el.prefix.value);
    $('#bs-eg', f).textContent = `Your next bill looks like ${p ? `${p}/` : ''}${fyNow()}/${String(Number(el.startNo.value) || 1).padStart(5, '0')}. Numbers start again every April. Two outlets with the same GSTIN need different prefixes.`;
  };
  f.oninput = sync;
  sync();
  $('[data-back]', f)?.addEventListener('click', home);
  f.onsubmit = async (e) => {
    e.preventDefault();
    const err = (msg, name) => { $('#bs-err', f).textContent = msg; if (name) el[name].focus(); };
    const scheme = el.scheme.value;
    const gstin = el.gstin.value.trim().toUpperCase();
    if (scheme !== 'none') { const g = gstinError(gstin); if (g) return err(g, 'gstin'); }
    if (!el.legalName.value.trim()) return err('Enter the legal business name.', 'legalName');
    if (!el.address.value.trim()) return err('Enter the address: it must be on every bill.', 'address');
    const fssai = el.fssai.value.replace(/\D/g, '');
    if (fssai && fssai.length !== 14) return err('An FSSAI licence number has 14 digits.', 'fssai');
    const vat = el.vat.value.trim() ? Number(el.vat.value) : 0;
    if (!(vat >= 0 && vat <= 100)) return err('Enter the VAT as a percentage, e.g. 25.', 'vat');
    const startNo = el.startNo.value.trim() ? Number(el.startNo.value) : 0;
    if (!Number.isInteger(startNo) || startNo < 0) return err('The next number must be a whole number.', 'startNo');
    const next = {
      scheme, gstin: scheme === 'none' ? '' : gstin, legalName: el.legalName.value.trim(), tradeName: el.tradeName.value.trim(),
      state: scheme === 'none' ? el.state.value : gstin.slice(0, 2), address: el.address.value.trim(), phone: el.phone.value.trim(), email: el.email.value.trim(), fssai,
      foodRate: Number(el.foodRate.value), vat, inclusive: scheme === 'regular' && el.inclusive.checked, prefix: cleanPrefix(el.prefix.value),
      ...(startNo ? { startNo, startFy: fyNow() } : {}), roundOff: el.roundOff.checked, showLogo: Boolean(el.showLogo?.checked), footer: el.footer.value.trim(),
    };
    const btn = $('button[type=submit]', f);
    btn.disabled = true;
    const { error } = await c.sb.from('bill_settings').upsert({ slug: c.slug, data: next, updated_at: new Date().toISOString() });
    btn.disabled = false;
    if (error) return err(`Couldn't save: ${error.message}`);
    cfg = next;
    c.toast('Bill details saved.');
    if (c.want) { const w = c.want; c.want = null; return openWanted(w); }
    home();
  };
}
function fyNow() {
  const [y, m] = dayKey(Date.now()).split('-').map(Number);
  const s = m < 4 ? y - 1 : y;
  return `${String(s % 100).padStart(2, '0')}${String((s + 1) % 100).padStart(2, '0')}`;
}

/* ---------- Ready to bill ---------- */
async function unbilled() {
  const { data, error } = await c.sb.from('orders').select('*').eq('slug', c.slug).is('bill_id', null).neq('status', 'cancelled')
    .gte('created_at', new Date(Date.now() - 30 * 864e5).toISOString()).order('created_at', { ascending: true }).limit(1000);
  if (error) throw error;
  return data;
}
const orderPlace = (o) => (o.source === 'whatsapp' ? 'WhatsApp delivery' : o.table_no ? placeLabel(o.table_no, c.menu()) : 'Takeaway');
/* A room's orders stay together for the stay: 2 days without an order starts a new group, so the last guest's don't land
   on this guest's bill. A table's are split into sittings (a gap of 2½ hours means new guests), and yesterday's drop off
   the list. Takeaway and WhatsApp orders are billed one by one. */
function groupOrders(list) {
  const m = c.menu();
  const groups = [];
  const last = new Map();
  for (const o of list) {
    const room = o.source !== 'whatsapp' && o.table_no && isRoom(o.table_no, m);
    if (!room && Date.now() - new Date(o.created_at) > 24 * 3600e3) continue;
    const key = o.source === 'whatsapp' || !o.table_no ? '' : String(o.table_no).toLowerCase();
    const g = key && last.get(key);
    if (g && new Date(o.created_at) - new Date(g.orders.at(-1).created_at) < (room ? 48 : 2.5) * 3600e3) g.orders.push(o);
    else { const n = { key, place: orderPlace(o), room, orders: [o] }; groups.push(n); if (key) last.set(key, n); }
  }
  return groups.reverse();
}
const sumOrders = (l) => l.reduce((a, o) => a + Number(o.subtotal || 0), 0);
const guestOf = (g) => g.orders.map((o) => o.guest_name).filter(Boolean).at(-1) || '';

/* ---------- Home: ready to bill + this month's bills ---------- */
const months = () => Array.from({ length: 15 }, (_, i) => { const [y, m] = dayKey(Date.now()).split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 - i, 1)); return d.toISOString().slice(0, 7); });
async function monthBills(key) {
  const [y, m] = key.split('-').map(Number);
  const from = new Date(`${key}-01T00:00:00+05:30`).toISOString();
  const to = new Date(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01T00:00:00+05:30`).toISOString();
  const out = [];
  for (let at = 0; ; at += 1000) {
    const { data, error } = await c.sb.from('bills').select('*').eq('slug', c.slug).gte('created_at', from).lt('created_at', to)
      .order('created_at', { ascending: false }).range(at, at + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}
async function home() {
  const on = here();
  month ||= months()[0];
  if (!root.querySelector('.bills-home')) root.innerHTML = '<p class="hint">Loading bills…</p>';
  let open;
  let bills;
  try { [open, bills] = await Promise.all([unbilled(), monthBills(month)]); } catch (e) {
    if (on()) { root.innerHTML = `<div class="panel"><p class="error">Couldn't load bills: ${esc(e.message)}</p><button class="btn sm" data-again>Try again</button></div>`; $('[data-again]', root).onclick = home; }
    return;
  }
  if (!on()) return;
  const groups = groupOrders(open);
  const live = bills.filter((b) => b.status !== 'cancelled');
  const sum = (k) => live.reduce((a, b) => a + Number(b.data?.totals?.[k] || 0), 0);
  const unpaid = live.filter((b) => b.pay === 'unpaid');
  const row = (b) => `
    <li class="bill-row${b.status === 'cancelled' ? ' off' : ''}" data-bill="${esc(b.id)}">
      <button type="button" class="br-open" data-view><b>${esc(b.number)}</b><span>${esc([b.place, b.customer].filter(Boolean).join(' · ') || 'Bill')}</span><small>${esc(when(b.created_at))}</small></button>
      <span class="pill ${b.status === 'cancelled' ? 'paused' : b.pay === 'unpaid' ? 'invited' : 'live'}">${b.status === 'cancelled' ? 'Cancelled' : esc(b.pay === 'unpaid' ? 'Not paid' : payLabel(b.pay))}</span>
      <b class="br-total">${money(b.total)}</b>
    </li>`;
  root.innerHTML = `
    <div class="bills-home">
      <div class="bills-top"><h2>Bills</h2><span class="spacer"></span>
        ${c.owner ? '<button class="btn ghost sm" data-act="settings">Bill details</button>' : ''}<button class="btn sm" data-act="new">+ New bill</button></div>
      <div class="panel"><h3>Ready to bill <small>${groups.length}</small></h3>
        ${groups.length ? `<div class="bill-groups">${groups.map((g, i) => `
          <button type="button" class="bill-group" data-group="${i}"><b>${esc(g.place)}</b><span>${esc(guestOf(g))}</span>
            <small>${g.orders.length} order${g.orders.length > 1 ? 's' : ''} · ${esc(when(g.orders.at(-1).created_at))}</small><strong>${money(sumOrders(g.orders))}</strong></button>`).join('')}</div>`
        : '<p class="hint">Orders from the menu that aren\'t on a bill yet show up here, by table or room. For anything else, use New bill.</p>'}
      </div>
      <div class="panel">
        <div class="bills-bar"><h3>Bills</h3><span class="spacer"></span>
          <label class="sr-only" for="bl-month">Month</label><select class="input" id="bl-month">${months().map((k) => `<option value="${k}" ${k === month ? 'selected' : ''}>${new Date(`${k}-15`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}</option>`).join('')}</select>
          <button class="btn ghost sm" data-act="csv" ${bills.length ? '' : 'disabled'}>Export (CSV)</button></div>
        <div class="kpis">
          <div class="kpi"><span class="kpi-l">Bills</span><span class="kpi-v">${live.length}</span>${bills.length - live.length ? `<span class="kpi-s">${bills.length - live.length} cancelled</span>` : ''}</div>
          <div class="kpi"><span class="kpi-l">Total</span><span class="kpi-v">${money(live.reduce((a, b) => a + Number(b.total), 0))}</span></div>
          <div class="kpi"><span class="kpi-l">GST</span><span class="kpi-v">${money(sum('cgst') + sum('sgst'))}</span><span class="kpi-s">on ${money(sum('gstValue'))}</span></div>
          <div class="kpi"><span class="kpi-l">Not paid yet</span><span class="kpi-v">${money(unpaid.reduce((a, b) => a + Number(b.data?.totals?.due ?? b.total), 0))}</span><span class="kpi-s">${unpaid.length} bill${unpaid.length === 1 ? '' : 's'}</span></div>
        </div>
        ${bills.length > 5 ? `<input class="input" type="search" id="bl-find" placeholder="Search number, name, table…" aria-label="Search bills" value="${esc(find)}">` : ''}
        <ul class="bill-list" id="bl-list"></ul>
      </div>
    </div>`;
  const draw = () => {
    const q = find.trim().toLowerCase();
    const shown = q ? bills.filter((b) => `${b.number} ${b.customer || ''} ${b.place || ''} ${b.data?.customer?.gstin || ''} ${b.data?.customer?.phone || ''}`.toLowerCase().includes(q)) : bills;
    $('#bl-list', root).innerHTML = shown.slice(0, 300).map(row).join('') || `<li class="empty-note">${q ? 'No bills match.' : 'No bills this month.'}</li>`;
  };
  draw();
  $('#bl-find', root)?.addEventListener('input', (e) => { find = e.target.value; draw(); });
  $('#bl-month', root).onchange = (e) => { month = e.target.value; find = ''; home(); };
  $('.bills-home', root).onclick = (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'settings') return settingsScreen();
    if (act === 'new') return editor(blank());
    if (act === 'csv') return exportCsv(bills);
    const g = e.target.closest('[data-group]');
    if (g) return editor(fromGroup(groups[g.dataset.group]));
    const b = e.target.closest('[data-view]');
    if (b) return viewBill(bills.find((x) => x.id === b.closest('[data-bill]').dataset.bill));
  };
}

async function openWanted(want) {
  const on = here();
  let list;
  try { list = await unbilled(); } catch (e) { c.toast(`Couldn't load the orders: ${e.message}`, true); return on() && home(); }
  if (!on()) return;
  const groups = groupOrders(list);
  if (want.orderId) {
    const g = groups.find((x) => x.orders.some((o) => o.id === want.orderId));
    if (g) return editor(fromGroup(g));
    const o = list.find((x) => x.id === want.orderId);
    if (o) return editor(fromGroup({ place: orderPlace(o), orders: [o] }));
    c.toast('That order is already on a bill.');
    return home();
  }
  const g = groups.find((x) => x.key === String(want.place || '').toLowerCase());
  if (g) return editor(fromGroup(g));
  c.toast('No unbilled orders from there. Add the items by hand.');
  return editor({ ...blank(), place: placeLabel(want.place, c.menu()) });
}

/* ---------- Make a bill ---------- */
const blank = () => ({ id: uuid(), place: '', orders: [], on: new Set(), lines: [], customer: {}, stay: {}, discount: { type: 'pct', value: '' }, service: '', advance: '', pay: 'unpaid', note: '' });
const orderLines = (o) => o.items.map((i) => ({ name: i.extras?.length ? `${i.name} + ${i.extras.map((x) => x.name).join(', ')}` : i.name, kind: 'food', qty: i.qty, price: i.price, gst: 'auto', from: o.id }));
function fromGroup(g) {
  const last = g.orders.at(-1);
  const d = { ...blank(), place: g.place, orders: g.orders, on: new Set(g.orders.map((o) => o.id)) };
  d.lines = g.orders.flatMap(orderLines);
  d.customer = { name: guestOf(g), phone: last.guest_phone || '', address: last.address || '' };
  if (g.orders.every((o) => o.pay === 'paid')) d.pay = 'upi';
  return d;
}
async function fromBill(b) { // a cancelled bill, started again: its lines as they were, still tied to its orders
  const x = b.data;
  let linked = [];
  if (x.order_ids?.length) {
    const { data } = await c.sb.from('orders').select('*').in('id', x.order_ids).is('bill_id', null).neq('status', 'cancelled');
    linked = data || [];
  }
  return { ...blank(), linked, place: b.place || '', lines: (x.lines || []).map((l) => ({ name: l.name, kind: l.kind, qty: l.qty, price: l.price, gst: l.gst ?? 'auto' })), customer: { ...(x.customer || {}) }, stay: { ...(x.stay || {}) },
    discount: { ...(x.discountAs || { type: 'pct', value: '' }) }, service: x.servicePct || '', advance: x.totals?.advance || '', note: x.note || '' };
}
const opts = (d) => ({ scheme: cfg.scheme, inclusive: cfg.inclusive, foodRate: cfg.foodRate, vat: cfg.vat, discount: d.discount, service: d.service, roundOff: cfg.roundOff, advance: d.advance });
const nightsOf = (s) => (s.checkIn && s.checkOut ? Math.max(0, Math.round((new Date(s.checkOut) - new Date(s.checkIn)) / 864e5)) : 0);

/** The bill as it is saved and printed (the server adds the number and the seller's details). */
function payload(d) {
  const t = compute(d.lines.filter((l) => String(l.name).trim()), opts(d));
  const roomPlace = /^room/i.test(d.place) && hasRooms(c.menu());
  // The same dish at the same price from two orders prints as one line.
  const merged = [];
  for (const l of t.lines) {
    const same = merged.find((x) => x.name === l.name && x.price === l.price && x.kind === l.kind && x.rate === l.rate && x.gst === l.gst);
    if (same) { same.qty = Math.round((same.qty + l.qty) * 1000) / 1000; same.amount = Math.round((same.amount + l.amount) * 100) / 100; same.net = Math.round((same.net + l.net) * 100) / 100; continue; }
    merged.push({ name: String(l.name).trim().slice(0, 160), kind: l.kind, sac: l.kind === 'liquor' ? '' : l.kind === 'food' && roomPlace ? SAC.roomservice : SAC[l.kind] || SAC.other, qty: l.qty, price: l.price, amount: l.amount, net: l.net, gst: l.gst, rate: l.rate });
  }
  const { lines, ...totals } = t;
  const cu = d.customer;
  const clean = Object.fromEntries(Object.entries({ name: cu.name, phone: cu.phone, address: cu.address, gstin: String(cu.gstin || '').toUpperCase(), state: cu.gstin ? String(cu.gstin).slice(0, 2) : cu.state }).map(([k, v]) => [k, String(v || '').trim()]).filter(([, v]) => v));
  return {
    title: docTitle(cfg.scheme), place: d.place.trim(), order_ids: [...d.on, ...(d.linked || []).map((o) => o.id)], order_nos: [...d.orders.filter((o) => d.on.has(o.id)), ...(d.linked || [])].map((o) => o.number),
    customer: clean, stay: d.stay.checkIn || d.stay.checkOut || d.stay.guests ? { ...d.stay, nights: nightsOf(d.stay) || undefined } : undefined,
    lines: merged, totals, inclusive: Boolean(cfg.inclusive), discountAs: d.discount, servicePct: Number(d.service) || 0, pay: d.pay, note: d.note.trim(),
  };
}

function editor(d) {
  here();
  const m = c.menu();
  const rooms = hasRooms(m);
  const regular = (cfg.scheme || 'regular') === 'regular';
  // Names and prices from the menu, offered while typing an item.
  const known = new Map();
  for (const x of m.dishes || []) {
    if (x.sizes?.length) for (const s of x.sizes) known.set(`${x.name} (${s.label})`, Number(s.price) || 0);
    else known.set(x.name, Number(x.price) || 0);
  }
  const TAX = [['auto', 'Usual GST'], ['0', 'No GST'], ['5', '5%'], ['18', '18%'], ['40', '40%'], ['liquor', 'Alcohol (VAT)']];
  const lineRow = (l, i) => `
    <li class="bl-line" data-line="${i}">
      <input class="input bl-name" data-k="name" list="bl-known" value="${esc(l.name)}" placeholder="${l.kind === 'room' ? 'Room charge' : 'Item'}" aria-label="Item" maxlength="160">
      <label class="bl-num"><span>${l.kind === 'room' ? 'Nights' : 'Qty'}</span><input class="input" data-k="qty" inputmode="decimal" value="${esc(l.qty)}"></label>
      <label class="bl-num"><span>${l.kind === 'room' ? 'Per night' : 'Price'}</span><input class="input" data-k="price" inputmode="decimal" value="${esc(l.price)}"></label>
      ${regular ? `<label class="bl-tax"><span>Tax</span><select class="input" data-k="tax">${TAX.filter(([k]) => l.kind !== 'room' || !['liquor', '40'].includes(k)).map(([k, t]) => `<option value="${k}" ${(l.kind === 'liquor' ? 'liquor' : String(l.gst ?? 'auto')) === k ? 'selected' : ''}>${k === 'auto' && l.kind === 'room' ? 'Room rate' : t}</option>`).join('')}</select></label>` : ''}
      <button type="button" class="icon-txt danger" data-rm aria-label="Remove ${esc(l.name || 'this line')}">Remove</button>
    </li>`;
  const cu = d.customer;
  root.innerHTML = `
    <div class="bills-top"><button class="btn ghost sm" data-act="home">← Bills</button><h2>New bill</h2></div>
    <div class="bill-edit">
      <form class="bill-form" novalidate autocomplete="off">
        <section class="panel">
          <label class="field">Table or room <small>optional</small><input class="input" name="place" maxlength="40" value="${esc(d.place)}" placeholder="${hasTables(m) ? 'e.g. Table 5' : 'e.g. Room 104'}"></label>
          ${d.orders.length ? `<fieldset class="field bill-orders"><legend>Orders on this bill</legend>${d.orders.map((o) => `
            <label class="perm"><input type="checkbox" data-order="${esc(o.id)}" ${d.on.has(o.id) ? 'checked' : ''}><span><b>#${esc(o.number)} · ${money(o.subtotal)}${o.pay === 'paid' ? ' · paid by UPI' : ''}</b><small>${esc(when(o.created_at))} · ${esc(o.items.map((i) => `${i.qty} × ${i.name}`).join(', '))}</small></span></label>`).join('')}</fieldset>` : ''}
        </section>
        <section class="panel">
          <h3>Items</h3>
          <datalist id="bl-known">${[...known.keys()].map((k) => `<option value="${esc(k)}">`).join('')}</datalist>
          <ul class="bl-lines">${d.lines.map(lineRow).join('') || '<li class="hint">Nothing on the bill yet.</li>'}</ul>
          <div class="bl-add"><button type="button" class="btn ghost sm" data-add="food">+ Add item</button>${rooms ? '<button type="button" class="btn ghost sm" data-add="room">+ Room charge</button>' : ''}<button type="button" class="btn ghost sm" data-add="other">+ Other charge</button></div>
          ${rooms ? `<p class="hint">Count an extra bed in the room's nightly price: GST depends on the full price per night (5% up to ₹${ROOM_LIMIT.toLocaleString('en-IN')}, 18% above).</p>` : ''}
        </section>
        ${rooms ? `<section class="panel"><h3>Stay <small>optional</small></h3><div class="bs-grid three">
          <label class="field">Check-in<input class="input" type="date" data-stay="checkIn" value="${esc(d.stay.checkIn || '')}"></label>
          <label class="field">Check-out<input class="input" type="date" data-stay="checkOut" value="${esc(d.stay.checkOut || '')}"></label>
          <label class="field">Guests<input class="input" inputmode="numeric" data-stay="guests" maxlength="3" value="${esc(d.stay.guests || '')}"></label></div></section>` : ''}
        <section class="panel">
          <h3>Customer <small>optional for bills under ₹50,000</small></h3>
          <div class="bs-grid">
            <label class="field">Name<input class="input" data-cu="name" maxlength="120" value="${esc(cu.name || '')}"></label>
            <label class="field">Phone<input class="input" type="tel" data-cu="phone" maxlength="20" value="${esc(cu.phone || '')}"></label>
            <label class="field wide">Address<input class="input" data-cu="address" maxlength="300" value="${esc(cu.address || '')}"></label>
            <label class="field">Customer's GSTIN <small>for a business bill</small><input class="input" data-cu="gstin" maxlength="15" value="${esc(cu.gstin || '')}" autocapitalize="characters" spellcheck="false"></label>
            <label class="field">State<select class="input" data-cu="state"><option value="">Choose</option>${stateList.map(([k, l]) => `<option value="${k}" ${cu.state === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
          </div>
        </section>
        <section class="panel">
          <h3>Discount and payment</h3>
          <div class="bs-grid">
            <div class="field">Discount<div class="bl-disc"><input class="input" data-d="discount" inputmode="decimal" value="${esc(d.discount.value || '')}" aria-label="Discount" placeholder="0"><select class="input" data-d="dtype" aria-label="Discount in"><option value="pct" ${d.discount.type === 'pct' ? 'selected' : ''}>%</option><option value="amt" ${d.discount.type === 'amt' ? 'selected' : ''}>₹</option></select></div></div>
            <label class="field">Service charge, % <small>only if the guest agrees</small><input class="input" data-d="service" inputmode="decimal" maxlength="4" value="${esc(d.service || '')}" placeholder="0"></label>
            <label class="field">Advance already paid, ₹<input class="input" data-d="advance" inputmode="decimal" value="${esc(d.advance || '')}" placeholder="0"></label>
            <label class="field">Payment<select class="input" data-d="pay">${PAY.map(([k, l]) => `<option value="${k}" ${d.pay === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
            <label class="field wide">Note on the bill <small>optional</small><input class="input" data-d="note" maxlength="200" value="${esc(d.note || '')}"></label>
          </div>
          <p class="hint">By law a service charge can't be added automatically or made compulsory: ask the guest first.</p>
        </section>
      </form>
      <aside class="bill-side">
        <div class="panel"><div id="bl-sum"></div>
          <p class="error" id="bl-err" role="alert"></p>
          <button class="btn" id="bl-issue"></button>
          <p class="hint">The bill gets the next number and can't be edited afterwards. A wrong bill can be cancelled and made again.</p></div>
        <details class="panel bl-prev"><summary>Preview</summary><iframe title="Bill preview" id="bl-frame"></iframe></details>
      </aside>
    </div>`;
  const form = $('.bill-form', root);
  let timer;
  const preview = () => {
    if (!$('.bl-prev', root)?.open) return;
    const p = payload(d);
    $('#bl-frame', root).srcdoc = billHtml({ number: 'Given when you make it', created_at: new Date().toISOString(), status: 'draft', pay: p.pay, data: { ...p, seller: cfg } });
  };
  const refresh = () => {
    const t = payload(d).totals;
    const st = stateTaxName(cfg.state);
    $('#bl-sum', root).innerHTML = `<dl class="bl-sums">
      <div><dt>Items</dt><dd>${money(t.gross)}</dd></div>
      ${t.discount ? `<div><dt>Discount</dt><dd>− ${money(t.discount)}</dd></div>` : ''}
      ${t.service ? `<div><dt>Service charge</dt><dd>${money(t.service)}</dd></div>` : ''}
      ${regular ? t.rates.filter((r) => r.gst).map((r) => `<div><dt>CGST ${r.gst / 2}% + ${st} ${r.gst / 2}%${cfg.inclusive ? ' (included)' : ''}</dt><dd>${money(r.cgst + r.sgst)}</dd></div>`).join('') : ''}
      ${t.vat ? `<div><dt>VAT${cfg.inclusive ? ' (included)' : ''}</dt><dd>${money(t.vat)}</dd></div>` : ''}
      ${t.roundOff ? `<div><dt>Round off</dt><dd>${t.roundOff > 0 ? '+' : '−'} ${money(Math.abs(t.roundOff))}</dd></div>` : ''}
      <div class="tot"><dt>Total</dt><dd>${money(t.total)}</dd></div>
      ${t.advance ? `<div><dt>Advance paid</dt><dd>− ${money(t.advance)}</dd></div><div class="tot"><dt>To pay</dt><dd>${money(t.due)}</dd></div>` : ''}</dl>`;
    $('#bl-issue', root).textContent = `Make bill · ${money(t.total)}`;
    $('#bl-err', root).textContent = '';
    clearTimeout(timer);
    timer = setTimeout(preview, 250);
  };
  const lines = () => { $('.bl-lines', form).innerHTML = d.lines.map(lineRow).join('') || '<li class="hint">Nothing on the bill yet.</li>'; refresh(); };
  const amount = (v) => String(v).replace(/[₹,\s]/g, '');
  form.onsubmit = (e) => e.preventDefault();
  form.oninput = (e) => {
    const x = e.target;
    const li = x.closest('[data-line]');
    if (li) {
      const l = d.lines[li.dataset.line];
      const k = x.dataset.k;
      if (k === 'tax') { if (x.value === 'liquor') { l.kind = 'liquor'; l.gst = 'auto'; } else { if (l.kind === 'liquor') l.kind = 'food'; l.gst = x.value === 'auto' ? 'auto' : Number(x.value); } } else l[k] = k === 'name' ? x.value : amount(x.value);
      if (k === 'name' && known.has(x.value) && !Number(l.price)) { l.price = known.get(x.value); $('[data-k=price]', li).value = l.price; }
    }
    if (x.name === 'place') d.place = x.value;
    if (x.dataset.cu) { d.customer[x.dataset.cu] = x.value; if (x.dataset.cu === 'gstin') { const s = $('[data-cu=state]', form); const code = x.value.slice(0, 2); const was = s.disabled; s.disabled = x.value.trim().length === 15 && Boolean(STATES[code]); if (s.disabled || was) { s.value = s.disabled ? code : ''; d.customer.state = s.value; } } }
    if (x.dataset.stay) {
      d.stay[x.dataset.stay] = x.value;
      const n = nightsOf(d.stay);
      if (n && x.type === 'date') { d.lines.forEach((l) => { if (l.kind === 'room') l.qty = n; }); return lines(); }
    }
    const k = x.dataset.d;
    if (k === 'discount') d.discount.value = amount(x.value);
    else if (k === 'dtype') d.discount.type = x.value;
    else if (k === 'service' || k === 'advance') d[k] = amount(x.value);
    else if (k) d[k] = x.value;
    refresh();
  };
  form.onchange = (e) => {
    const id = e.target.dataset.order;
    if (!id) return;
    if (e.target.checked) { d.on.add(id); d.lines.push(...orderLines(d.orders.find((o) => o.id === id))); } else { d.on.delete(id); d.lines = d.lines.filter((l) => l.from !== id); }
    lines();
  };
  form.onclick = (e) => {
    const add = e.target.closest('[data-add]')?.dataset.add;
    if (add) {
      d.lines.push(add === 'room' ? { name: d.place && /^room/i.test(d.place) ? d.place : 'Room charge', kind: 'room', qty: nightsOf(d.stay) || 1, price: '', gst: 'auto' } : { name: '', kind: add, qty: 1, price: '', gst: add === 'other' ? 18 : 'auto' });
      lines();
      $(`.bl-line:last-child [data-k=${add === 'room' ? 'price' : 'name'}]`, form).focus();
    }
    const rm = e.target.closest('[data-rm]');
    if (rm) { d.lines.splice(Number(rm.closest('[data-line]').dataset.line), 1); lines(); }
  };
  $('[data-act=home]', root).onclick = home;
  $('.bl-prev', root).addEventListener('toggle', preview);
  if (matchMedia('(min-width: 1000px)').matches) $('.bl-prev', root).open = true;
  $('#bl-issue', root).onclick = (e) => issue(d, e.currentTarget);
  refresh();
}

async function issue(d, btn) {
  const err = (msg, sel) => { $('#bl-err', root).textContent = msg; if (sel) $(sel, root)?.focus(); };
  const bad = d.lines.findIndex((l) => { const has = String(l.name).trim(); const n = Number(l.qty); const p = Number(l.price === '' ? NaN : l.price); return has ? !(n > 0) || !(p >= 0) : Number(l.price) > 0; });
  if (bad >= 0) { const l = d.lines[bad]; return err(!String(l.name).trim() ? 'Give every item a name.' : `Check the ${Number(l.qty) > 0 ? 'price' : 'quantity'} of ${l.name}.`, `[data-line="${bad}"] [data-k=${!String(l.name).trim() ? 'name' : Number(l.qty) > 0 ? 'price' : 'qty'}]`); }
  const p = payload(d);
  if (!p.lines.length) return err('Add at least one item.');
  if (d.discount.value !== '' && !(Number(d.discount.value) >= 0)) return err('Check the discount.', '[data-d=discount]');
  if (d.advance !== '' && !(Number(d.advance) >= 0)) return err('Check the advance.', '[data-d=advance]');
  if (d.service !== '' && !(Number(d.service) >= 0 && Number(d.service) <= 20)) return err('A service charge can be 0 to 20%.', '[data-d=service]');
  if (p.lines.some((l) => l.kind === 'liquor') && !cfg.vat) return err('Add your VAT on alcohol in Bill details first.');
  const cu = p.customer;
  if (cu.gstin) {
    const g = gstinError(cu.gstin);
    if (g) return err(g, '[data-cu=gstin]');
    if (!cu.name) return err('A bill to a business needs its name.', '[data-cu=name]');
    if (!cu.address) return err('A bill to a business needs its address.', '[data-cu=address]');
  } else if (cfg.scheme !== 'none' && p.totals.gstValue >= NEEDS_NAME && !(cu.name && cu.address && cu.state)) {
    return err('Bills of ₹50,000 or more need the customer\'s name, address and state.', !cu.name ? '[data-cu=name]' : !cu.address ? '[data-cu=address]' : '[data-cu=state]');
  }
  if (nightsOf(d.stay) === 0 && d.stay.checkIn && d.stay.checkOut && d.stay.checkOut < d.stay.checkIn) return err('Check-out is before check-in.', '[data-stay=checkOut]');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Making the bill…';
  const { data: b, error } = await c.sb.rpc('issue_bill', { p_id: d.id, p_slug: c.slug, p_bill: p });
  btn.disabled = false;
  btn.textContent = label;
  if (error) return err(navigator.onLine === false ? 'You\'re offline. Check your connection and try again.' : error.message);
  c.toast(`Bill ${b.number} is ready.`);
  if (root.isConnected) viewBill(b);
}

/* ---------- One bill: print, download, payment, cancel ---------- */
function viewBill(b) {
  here();
  const off = b.status === 'cancelled';
  root.innerHTML = `
    <div class="bills-top"><button class="btn ghost sm" data-act="home">← Bills</button><h2>${esc(b.number)}</h2>${off ? '<span class="pill paused">Cancelled</span>' : ''}</div>
    ${off ? `<p class="banner">Cancelled ${esc(when(b.cancelled_at))}${b.cancelled_by ? ` by ${esc(b.cancelled_by)}` : ''}: ${esc(b.cancel_reason || '')}</p>` : ''}
    <div class="bill-tools">
      <button class="btn sm" data-act="a4">Print A4</button><button class="btn ghost sm" data-act="slip">Print slip (80 mm)</button><button class="btn ghost sm" data-act="save">Download</button>
      ${off ? '<button class="btn ghost sm" data-act="redo">Make a new bill from this</button>' : `<label class="bl-pay">Payment <select class="input" id="bv-pay">${PAY.map(([k, l]) => `<option value="${k}" ${b.pay === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <span class="spacer"></span><button class="icon-txt danger" data-act="cancel">Cancel this bill</button>`}
    </div>
    <iframe class="bill-view" title="Bill ${esc(b.number)}"></iframe>
    <p class="hint">Made ${esc(when(b.created_at))}${b.issued_by ? ` by ${esc(b.issued_by)}` : ''}.${b.data?.customer?.gstin ? ' If your yearly turnover is over ₹5 crore, a bill to a business also needs an e-invoice number (IRN) from the government portal.' : ''}</p>`;
  const frame = $('.bill-view', root);
  const show = async () => { frame.srcdoc = billHtml(b, { qr: await payQr(b) }); };
  frame.onload = () => { try { frame.style.height = `${frame.contentDocument.documentElement.scrollHeight + 4}px`; } catch { /* keep the CSS height */ } };
  show();
  $('[data-act=home]', root).onclick = home;
  $('.bill-tools', root).onclick = async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'a4' || act === 'slip') printHtml(billHtml(b, { slip: act === 'slip', qr: await payQr(b) }));
    if (act === 'save') download(new Blob([billHtml(b, { qr: await payQr(b) })], { type: 'text/html' }), `${b.number.replace(/\//g, '-')}.html`);
    if (act === 'redo') { e.target.disabled = true; editor(await fromBill(b)); }
    if (act === 'cancel') {
      let reason;
      const v = await openDialog({
        title: `Cancel bill ${b.number}?`,
        body: `<p>The bill stays in your list, marked cancelled, and its number isn't used again. Its orders can go on a new bill.${(Date.now() - new Date(b.created_at)) > 25 * 864e5 ? ' If this bill is already in a GST return you\'ve filed, give the customer a credit note instead: ask your accountant.' : ''}</p>
          <label class="field">Why?<input class="input" name="why" required maxlength="200" placeholder="e.g. Wrong table"></label>`,
        buttons: [{ label: 'Keep it', value: 'no', kind: 'ghost' }, { label: 'Cancel the bill', value: 'yes', kind: 'danger', submit: true, check: (x) => { reason = $('[name=why]', x).value.trim(); return Boolean(reason); } }],
      });
      if (v !== 'yes') return;
      const { error } = await c.sb.rpc('cancel_bill', { p_id: b.id, p_reason: reason });
      if (error) { c.toast(error.message, true); return; }
      c.toast(`Bill ${b.number} is cancelled.`);
      const { data } = await c.sb.from('bills').select('*').eq('id', b.id).maybeSingle();
      if (root.isConnected) viewBill(data || { ...b, status: 'cancelled', cancelled_at: new Date().toISOString(), cancel_reason: reason });
    }
  };
  $('#bv-pay', root)?.addEventListener('change', async (e) => {
    const prev = b.pay;
    const next = e.target.value;
    e.target.disabled = true;
    const { error } = await c.sb.rpc('set_bill_pay', { p_id: b.id, p_pay: next });
    e.target.disabled = false;
    if (error) { e.target.value = prev; c.toast(`Couldn't save: ${error.message}`, true); return; }
    b.pay = next;
    c.toast(next === 'unpaid' ? 'Marked not paid.' : `Marked paid: ${payLabel(next)}.`);
    show();
  });
}

/* A UPI QR on unpaid bills, with the amount filled in, when the owner has set up UPI payments (Orders tab). */
async function payQr(b) {
  const p = c.menu().payments || {};
  const due = Number(b.data?.totals?.due ?? b.total);
  if (b.status !== 'issued' || b.pay !== 'unpaid' || !p.upi || !(due > 0)) return '';
  try {
    await loadQrLib();
    const q = new URLSearchParams({ pa: p.upi, pn: (p.name || c.menu().name || '').slice(0, 40), am: due.toFixed(2), cu: 'INR', tn: `Bill ${b.number}` });
    return qrSvg(`upi://pay?${q.toString().replace(/\+/g, '%20')}`, 110);
  } catch { return ''; }
}

/* ---------- The printed bill ---------- */
function billHtml(b, { slip = false, qr = '' } = {}) {
  const x = b.data;
  const s = x.seller || {};
  const t = x.totals;
  const regular = (s.scheme || 'regular') === 'regular';
  const st = stateTaxName(s.state);
  const cu = x.customer || {};
  const stay = x.stay;
  const logo = s.showLogo && /^https:/.test(c.menu().logo || '') ? c.menu().logo : '';
  const qty = (n) => String(Math.round(Number(n) * 1000) / 1000);
  const stateText = (k) => (STATES[k] ? `${STATES[k]} (${k})` : '');
  const kv = (k, v) => (v ? `<div><span>${k}</span><b>${esc(v)}</b></div>` : '');
  const date = new Date(b.created_at).toLocaleString('en-IN', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const gstRates = t.rates.filter((r) => r.gst);
  const vatRates = t.rates.filter((r) => r.vat);
  const css = slip
    ? `body{width:72mm;margin:0 auto;padding:3mm 0;font:12px/1.35 system-ui,'Segoe UI',Roboto,Arial,sans-serif;color:#000;background:#fff}
       header{text-align:center;border-bottom:1px dashed #000;padding-bottom:6px}header img{max-height:44px;max-width:60mm}h1{font-size:16px;margin:2px 0}h2{font-size:13px;margin:6px 0 2px;text-align:center}
       .legal,.addr{font-size:11px}.meta,.to{border-bottom:1px dashed #000;padding:6px 0}.meta div,.to div,.stay div{display:flex;justify-content:space-between;gap:8px}.meta b,.to b,.stay b{text-align:right;font-weight:600;overflow-wrap:anywhere}
       table{width:100%;border-collapse:collapse}th{border-bottom:1px solid #000;font-size:11px}th,td{padding:3px 0;text-align:right;vertical-align:top}th:first-child,td:first-child{text-align:left;padding-right:6px;overflow-wrap:anywhere}.x{display:none}
       .sums{border-top:1px dashed #000;padding-top:5px}.sums div{display:flex;justify-content:space-between}.sums .tot{font-size:15px;font-weight:700;border-top:1px solid #000;margin-top:3px;padding-top:3px}
       .taxes{margin-top:6px;border-top:1px dashed #000;font-size:11px}.words,.note,footer{margin-top:6px;font-size:11px}.pay{text-align:center;margin-top:8px}.sign{margin-top:22px;text-align:right;font-size:11px}footer{text-align:center;border-top:1px dashed #000;padding-top:6px}@page{margin:0}`
    : `body{max-width:186mm;margin:0 auto;padding:9mm 5mm;font:13px/1.45 system-ui,'Segoe UI',Roboto,Arial,sans-serif;color:#111;background:#fff}
       header{display:flex;gap:14px;align-items:flex-start;border-bottom:2px solid #111;padding-bottom:12px}header img{width:64px;height:64px;object-fit:contain}h1{font-size:22px;line-height:1.2;margin:0}
       .legal{font-weight:600}.addr{color:#333;white-space:pre-line}h2{font-size:17px;margin:12px 0 0}.top{display:flex;justify-content:space-between;align-items:baseline;gap:12px}.copy{font-size:11px;color:#444}
       .cols{display:grid;grid-template-columns:1fr 1fr;gap:4px 28px;margin:8px 0 14px}.meta div,.to div,.stay div{display:flex;gap:8px}.meta span,.to span,.stay span{color:#444;min-width:104px}.meta b,.to b,.stay b{font-weight:600;overflow-wrap:anywhere}
       table{width:100%;border-collapse:collapse}th{background:#f1f1f1;font-size:12px;-webkit-print-color-adjust:exact;print-color-adjust:exact}th,td{border:1px solid #bbb;padding:6px 8px;text-align:right;vertical-align:top}.l{text-align:left;overflow-wrap:anywhere}tr{break-inside:avoid}
       .low{display:flex;justify-content:space-between;gap:24px;margin-top:12px}.taxes{flex:1}.taxes table{font-size:12px}.taxes th,.taxes td{padding:4px 6px}.sums{min-width:240px}.sums div{display:flex;justify-content:space-between;gap:18px;padding:2px 0}.sums .tot{font-size:17px;font-weight:700;border-top:2px solid #111;margin-top:4px;padding-top:6px}
       .words{margin-top:12px;font-weight:600}.note{margin-top:6px}.end{display:flex;justify-content:space-between;align-items:flex-end;margin-top:18px;gap:20px}.pay{font-size:12px}.sign{text-align:center;min-width:200px;padding-top:46px;margin-left:auto}.sign span{display:block;border-top:1px solid #111;padding-top:4px}
       footer{margin-top:18px;border-top:1px solid #bbb;padding-top:8px;color:#444;font-size:12px;text-align:center}@page{size:A4;margin:8mm}
       @media screen and (max-width:560px){.cols,.low,.end{display:block}.cols>div+div,.sums{margin-top:10px}th,td{padding:5px}.x{display:none}}`;
  const taxTable = !slip && (gstRates.length || vatRates.length) ? `
    <table><thead><tr><th class="l">Tax</th><th>Taxable value</th>${gstRates.length ? `<th>CGST</th><th>${st}</th>` : ''}${vatRates.length ? '<th>VAT</th>' : ''}</tr></thead><tbody>
      ${t.rates.filter((r) => r.taxable > 0).map((r) => `<tr><td class="l">${r.liquor ? 'Alcohol, outside GST' : `GST ${r.gst}%`}</td><td>${plain(r.taxable)}</td>${gstRates.length ? `<td>${r.liquor ? '–' : `${r.gst / 2}%: ${plain(r.cgst)}`}</td><td>${r.liquor ? '–' : `${r.gst / 2}%: ${plain(r.sgst)}`}</td>` : ''}${vatRates.length ? `<td>${r.vat ? `${r.vatRate}%: ${plain(r.vat)}` : '–'}</td>` : ''}</tr>`).join('')}</tbody></table>` : '';
  const sum = (k, v, cls = '') => `<div class="${cls}"><span>${k}</span><span>${v}</span></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(x.title)} ${esc(b.number)}</title><style>*{box-sizing:border-box}p{margin:0}${css}
    .void{position:fixed;inset:0;display:grid;place-items:center;font-size:${slip ? 40 : 92}px;font-weight:800;color:rgba(200,0,0,.2);transform:rotate(-24deg);pointer-events:none}</style></head><body>
    ${b.status === 'cancelled' ? '<div class="void">CANCELLED</div>' : b.status === 'draft' ? '<div class="void" style="color:rgba(0,0,0,.08)">PREVIEW</div>' : ''}
    <header>${logo ? `<img src="${esc(logo)}" alt="">` : ''}<div><h1>${esc(s.tradeName || s.legalName)}</h1>
      ${s.tradeName && s.legalName && s.tradeName !== s.legalName ? `<p class="legal">${esc(s.legalName)}</p>` : ''}
      <p class="addr">${esc(s.address)}${STATES[s.state] ? `, ${esc(stateText(s.state))}` : ''}</p>
      <p class="addr">${[s.phone && `Phone ${esc(s.phone)}`, s.email && esc(s.email)].filter(Boolean).join(' · ')}</p>
      <p class="addr">${[s.gstin && `GSTIN <b>${esc(s.gstin)}</b>`, s.fssai && `FSSAI ${esc(s.fssai)}`].filter(Boolean).join(' · ')}</p></div></header>
    ${s.scheme === 'composition' ? '<p class="copy" style="margin-top:6px"><b>Composition taxable person, not eligible to collect tax on supplies</b></p>' : ''}
    <div class="top"><h2>${esc(x.title)}</h2>${slip || s.scheme === 'none' ? '' : '<span class="copy">Original for recipient</span>'}</div>
    <div class="cols"><div class="meta">${kv('Bill no.', b.number)}${kv('Date', date)}${kv('Table / room', x.place)}${kv('Orders', (x.order_nos || []).map((n) => `#${n}`).join(', '))}${s.scheme === 'none' ? '' : kv('Place of supply', stateText(s.state))}</div>
      <div class="to">${kv('Customer', cu.name)}${kv('Phone', cu.phone)}${kv('Address', cu.address)}${kv('State', stateText(cu.state))}${kv('GSTIN', cu.gstin)}${stay ? `${kv('Check-in', dateOnly(stay.checkIn))}${kv('Check-out', dateOnly(stay.checkOut))}${kv('Nights', stay.nights)}${kv('Guests', stay.guests)}` : ''}</div></div>
    <table><thead><tr>${slip ? '<th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th>' : `<th class="x">#</th><th class="l">Description</th>${s.scheme === 'none' ? '' : '<th class="x">SAC</th>'}<th>Qty</th><th>Rate (₹)</th>${regular ? '<th class="x">Tax</th>' : ''}<th>Amount (₹)</th>`}</tr></thead><tbody>
      ${x.lines.map((l, i) => (slip ? `<tr><td>${esc(l.name)}</td><td>${qty(l.qty)}</td><td>${plain(l.price)}</td><td>${plain(l.amount)}</td></tr>`
        : `<tr><td class="x">${i + 1}</td><td class="l">${esc(l.name)}</td>${s.scheme === 'none' ? '' : `<td class="x">${esc(l.sac)}</td>`}<td>${qty(l.qty)}</td><td>${plain(l.price)}</td>${regular ? `<td class="x">${l.kind === 'liquor' ? 'VAT' : `${l.rate}%`}</td>` : ''}<td>${plain(l.amount)}</td></tr>`)).join('')}</tbody></table>
    <div class="low"><div class="taxes">${taxTable}${x.inclusive ? '<p class="copy" style="margin-top:4px">Prices include tax.</p>' : ''}</div>
      <div class="sums">${sum('Items', plain(t.gross))}${t.discount ? sum(`Discount${x.discountAs?.type === 'pct' ? ` ${esc(x.discountAs.value)}%` : ''}`, `− ${plain(t.discount)}`) : ''}${t.service ? sum(`Service charge ${esc(x.servicePct)}% (voluntary)`, plain(t.service)) : ''}
        ${gstRates.length || vatRates.length ? sum('Taxable value', plain(t.taxable)) : ''}
        ${gstRates.map((r) => sum(`CGST ${r.gst / 2}%`, plain(r.cgst)) + sum(`${st} ${r.gst / 2}%`, plain(r.sgst))).join('')}${vatRates.map((r) => sum(`VAT ${r.vatRate}%`, plain(r.vat))).join('')}
        ${t.roundOff ? sum('Round off', `${t.roundOff > 0 ? '+' : '−'} ${plain(Math.abs(t.roundOff))}`) : ''}${sum('Total', `₹${plain(t.total)}`, 'tot')}
        ${t.advance ? sum('Advance paid', `− ${plain(t.advance)}`) + sum('To pay', `₹${plain(t.due)}`, 'tot') : ''}</div></div>
    <p class="words">${esc(inWords(t.total))}</p>
    ${x.note ? `<p class="note">${esc(x.note)}</p>` : ''}
    ${regular ? `<p class="note">${slip ? `SAC ${esc([...new Set(x.lines.map((l) => l.sac).filter(Boolean))].join(', '))}. ` : ''}Tax payable on reverse charge: No</p>` : ''}
    <div class="end"><div class="pay">${b.status === 'draft' ? '' : b.pay === 'unpaid' ? (qr ? `${qr}<div>Scan to pay ₹${plain(t.due)} by UPI</div>` : '') : `<b>Paid: ${esc(payLabel(b.pay))}</b>`}</div>
      <div class="sign"><span>For ${esc(s.legalName)}<br>Authorised signatory</span></div></div>
    <footer>${esc(s.footer || 'Thank you, visit again!')}</footer></body></html>`;
}

function printHtml(html) {
  const f = document.createElement('iframe');
  f.setAttribute('aria-hidden', 'true');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  f.srcdoc = html;
  f.onload = () => {
    try { f.contentWindow.focus(); f.contentWindow.print(); } catch { c.toast('Couldn\'t open printing on this device. Use Download instead.', true); }
    setTimeout(() => f.remove(), 60000);
  };
  document.body.append(f);
}
function download(blob, name) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* One row per bill and tax rate, for the accountant (GSTR-1). */
function exportCsv(bills) {
  const rows = [['Bill no.', 'Date', 'Type', 'Status', 'Customer', 'Customer GSTIN', 'Place of supply', 'Table / room', 'GST rate %', 'Taxable value', 'CGST', 'SGST / UTGST', 'VAT rate %', 'VAT', 'Round off', 'Bill total', 'Payment', 'Made by', 'Cancel reason']];
  for (const b of [...bills].reverse()) {
    const x = b.data;
    x.totals.rates.forEach((r, i) => rows.push([b.number, dayKey(b.created_at), x.title, b.status, x.customer?.name || '', x.customer?.gstin || '', STATES[x.seller?.state] || '', b.place || '', r.liquor ? 'Outside GST' : r.gst, r.taxable, r.cgst, r.sgst, r.vatRate || '', r.vat || '', i ? '' : x.totals.roundOff, i ? '' : b.total, payLabel(b.pay), b.issued_by || '', b.cancel_reason || '']));
  }
  // A cell that starts like a formula is kept as text when the file is opened in a spreadsheet.
  const cell = (v) => { let s = String(v ?? ''); if (typeof v === 'string' && /^[=+\-@\t]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  download(new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\n')}`], { type: 'text/csv' }), `${c.slug}-bills-${month}.csv`);
}
