/* ==========================================================
   NomNom super admin: Analytics (every restaurant together)
   QR scans vs shared-link opens, orders and order value, by day and by restaurant.
   Needs supabase/scans-and-stats.sql (admin_stats).
   ========================================================== */
import { barChart, hbarChart, bindTooltips } from './ops.js';
import { VENUE_TYPES, venueLabel } from '../assets/js/venue.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const IST = 'Asia/Kolkata';
const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: IST });
const startOfDayIST = (back = 0) => new Date(`${dayKey(Date.now() - back * 864e5)}T00:00:00+05:30`);
const rupees = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const num = (n) => Number(n || 0).toLocaleString('en-IN');
const ago = (ts) => {
  if (!ts) return 'never';
  const d = Math.floor((Date.now() - new Date(ts)) / 864e5);
  return d < 1 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};

const RANGES = [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months']];
let range = '30';
let typeFilter = '';
let sortBy = 'scans';

export async function renderAnalytics(ctx, el) {
  el.innerHTML = `
    <div class="ins-bar" role="group" aria-label="Date range">
      ${RANGES.map(([v, l]) => `<button class="seg${v === range ? ' on' : ''}" data-range="${v}" aria-pressed="${v === range}">${l}</button>`).join('')}
      <span class="spacer"></span>
      <select class="input" id="an-type" aria-label="Venue type" style="width:auto"><option value="">All types</option>${VENUE_TYPES.map(([k, l]) => `<option value="${k}" ${typeFilter === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <button class="btn ghost sm" id="an-export">Export (CSV)</button>
    </div>
    <div id="an-body"><p class="empty-note">Loading…</p></div>`;
  el.querySelectorAll('[data-range]').forEach((b) => { b.onclick = () => { range = b.dataset.range; renderAnalytics(ctx, el); }; });
  $('#an-type', el).onchange = (e) => { typeFilter = e.target.value; renderAnalytics(ctx, el); };
  const tok = (el.__load = (el.__load || 0) + 1); // a newer range click wins over a slower older load
  const from = startOfDayIST(Number(range) - 1);
  const to = new Date(Date.now() + 60e3);
  const { data, error } = await ctx.sb.rpc('admin_stats', { p_from: from.toISOString(), p_to: to.toISOString() });
  if (el.__load !== tok) return;
  if (error) {
    $('#an-body', el).innerHTML = `<p class="error">Couldn't load analytics: ${esc(error.message)}. Run <code>supabase/scans-and-stats.sql</code> in the Supabase SQL editor first.</p>`;
    return;
  }
  const partners = new Map((ctx.list || []).map((p) => [p.slug, p]));
  const rows = (data.per || [])
    .map((r) => ({ ...r, p: partners.get(r.slug) }))
    .filter((r) => r.p && (!typeFilter || r.p.venue === typeFilter));
  const draw = () => {
    $('#an-body', el).innerHTML = body(rows, data, partners);
    bindTooltips($('#an-body', el));
    el.querySelectorAll('[data-sort]').forEach((th) => { th.onclick = () => { sortBy = th.dataset.sort; draw(); }; });
  };
  draw();
  $('#an-export', el).onclick = () => exportCsv(rows, `nomnom-analytics-${range}d.csv`);
}

function body(rows, data, partners) {
  const sum = (k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
  const scans = sum('scans');
  const links = sum('links');
  const orders = sum('orders');
  const revenue = sum('revenue');
  const all = [...partners.values()].filter((p) => !p.archived_at && (!typeFilter || p.venue === typeFilter));
  const live = all.filter((p) => p.published && !p.suspended);
  const scanned = rows.filter((r) => Number(r.scans) > 0).length;
  const ordering = rows.filter((r) => Number(r.orders) > 0).length;
  const quiet = live.filter((p) => !rows.find((r) => r.slug === p.slug && (Number(r.scans) || Number(r.links))));
  const kpi = (label, value, sub = '') => `<div class="kpi"><span class="kpi-l">${label}</span><span class="kpi-v">${value}</span>${sub ? `<span class="kpi-s">${sub}</span>` : ''}</div>`;
  // The daily series covers every restaurant; with a type filter it's still useful as the overall trend.
  const daily = data.daily || [];
  const label = (d) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  const byType = VENUE_TYPES.map(([k, l]) => ({ label: l, value: all.filter((p) => p.venue === k).length })).filter((x) => x.value).map((x) => ({ ...x, tip: `${x.value} restaurants` }));
  const apps = Object.entries(data.apps || {}).map(([k, v]) => ({ label: { instagram: 'Instagram', whatsapp: 'WhatsApp', facebook: 'Facebook', other: 'Browser / other' }[k] || k, value: v, tip: num(v) })).sort((a, b) => b.value - a.value);
  const tableOrders = sum('table_orders');
  const roomOrders = sum('room_orders');
  const waOrders = sum('wa_orders');
  const kinds = [['Dine-in tables', tableOrders], ['Room service', roomOrders], ['WhatsApp delivery', waOrders]].filter(([, v]) => v).map(([l, v]) => ({ label: l, value: v, tip: `${num(v)} orders` }));
  const sorted = [...rows].sort((a, b) => (sortBy === 'name' ? a.p.name.localeCompare(b.p.name) : Number(b[sortBy] || 0) - Number(a[sortBy] || 0)));
  const th = (k, l, n = true) => `<th class="${n ? 'n ' : ''}sortable${sortBy === k ? ' on' : ''}" data-sort="${k}">${l}</th>`;
  return `
    <div class="kpis">
      ${kpi('Restaurants', num(all.length), `${live.length} live · ${all.length - live.length} not live or paused`)}
      ${kpi('QR scans', num(scans), `${scanned} restaurant${scanned === 1 ? '' : 's'} scanned`)}
      ${kpi('Shared link opens', num(links), 'WhatsApp, Instagram, Google…')}
      ${kpi('Orders', num(orders), `${ordering} restaurant${ordering === 1 ? '' : 's'} got orders${data.cancelled ? ` · ${num(data.cancelled)} cancelled` : ''}`)}
      ${kpi('Order value', rupees(revenue), orders ? `${rupees(revenue / orders)} average` : '')}
      ${kpi('Orders per 100 scans', scans ? (orders / scans * 100).toFixed(1) : '—', 'how often a scan turns into an order')}
    </div>
    <section class="panel"><h3>QR scans by day</h3>${barChart(daily.map((d) => ({ label: label(d.day), value: Number(d.scans), tip: `${num(d.scans)} scans · ${num(d.links)} link opens` })))}</section>
    <section class="panel"><h3>Orders by day <small>all restaurants</small></h3>${barChart(daily.map((d) => ({ label: label(d.day), value: Number(d.orders), tip: `${num(d.orders)} orders · ${rupees(d.revenue)}` })))}</section>
    <div class="two">
      <section class="panel"><h3>Where shared links were opened</h3>${apps.length ? hbarChart(apps) : '<p class="hint">No link opens yet.</p>'}</section>
      <section class="panel"><h3>Orders by kind</h3>${kinds.length ? hbarChart(kinds) : '<p class="hint">No orders yet.</p>'}</section>
    </div>
    <div class="two">
      <section class="panel"><h3>Restaurants by type</h3>${hbarChart(byType)}</section>
      <section class="panel"><h3>Live but no visits <small>${quiet.length} in this period</small></h3>
        <p class="hint">Live menus nobody opened. Check the QR codes are on the tables, or follow up with the owner.</p>
        <p class="never">${quiet.slice(0, 40).map((p) => `<span class="tag">${esc(p.name)}</span>`).join(' ') || '—'}</p></section>
    </div>
    <section class="panel"><h3>By restaurant <small>click a column to sort</small></h3>
      <div class="tbl-wrap"><table class="tbl an-tbl"><thead><tr>
        ${th('name', 'Restaurant', false)}<th>Type</th>${th('scans', 'QR scans')}${th('links', 'Link opens')}${th('orders', 'Orders')}${th('revenue', 'Order value')}
        <th class="n">Table / room / WhatsApp</th><th class="n">Orders per 100 scans</th><th>Last order</th><th>Last visit</th></tr></thead>
      <tbody>${sorted.map((r) => `<tr>
        <td>${esc(r.p.name)}${r.p.suspended || r.p.archived_at ? ' <span class="tag">paused</span>' : ''}</td>
        <td>${esc(venueLabel(r.p.venue))}</td>
        <td class="n">${num(r.scans)}</td><td class="n">${num(r.links)}</td><td class="n">${num(r.orders)}</td><td class="n">${rupees(r.revenue)}</td>
        <td class="n">${num(r.table_orders)} / ${num(r.room_orders)} / ${num(r.wa_orders)}</td>
        <td class="n">${Number(r.scans) ? (Number(r.orders) / Number(r.scans) * 100).toFixed(1) : '—'}</td>
        <td>${esc(ago(r.last_order))}</td><td>${esc(ago(r.last_visit))}</td></tr>`).join('')}</tbody></table></div>
      <p class="hint">A phone that reopens the menu within 30 minutes counts once. Counted from when scan tracking went live. The plain menu link counts as a QR scan (many restaurants printed it); link opens are the share link (&amp;s=link) and links opened inside Instagram or Facebook.</p>
    </section>`;
}

function exportCsv(rows, filename) {
  const head = ['Restaurant', 'Link name', 'Type', 'QR scans', 'Link opens', 'Orders', 'Order value', 'Table orders', 'Room orders', 'WhatsApp orders', 'Last order', 'Last visit'];
  const out = [head, ...rows.map((r) => [r.p.name, r.slug, venueLabel(r.p.venue), r.scans, r.links, r.orders, r.revenue, r.table_orders, r.room_orders, r.wa_orders, r.last_order || '', r.last_visit || ''])];
  const csv = out.map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(',')).join('\n');
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })), download: filename });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

