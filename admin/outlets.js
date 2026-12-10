/* ==========================================================
   Owner dashboard: Outlets tab (brands with several outlets)
   - The brand link for Instagram (menu.heynomnom.in/?b=<brand>), which lists the live outlets
   - Every outlet with its status; open its dashboard, rename its area
   - Add an outlet: a copy of this outlet's menu, or empty (then import). NomNom approves it before guests see it.
   - Branch managers of the open outlet: invite (Edge Function invite-manager) and remove
   - Last 30 days per outlet
   Needs supabase/outlets.sql. Plan: plans/multi-outlet.md
   ========================================================== */
import { openDialog, confirmDialog } from './dialog.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const slugify = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 60);
const SITE = 'https://menu.heynomnom.in/';
export const brandLink = (b) => `${SITE}?b=${encodeURIComponent(b)}`;
const outletLink = (s) => `${SITE}?r=${encodeURIComponent(s)}`;
const rupees = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const needsSql = (m) => /request_outlet|brand_stats|outlet_managers|my_outlets|function|schema cache/i.test(m || '');

export function outletName(o) {
  return o.outlet_label ? `${o.brand_name || o.name} · ${o.outlet_label}` : o.name;
}
function statusOf(o) {
  if (o.approval === 'pending') return ['invited', 'Waiting for NomNom'];
  if (o.paused) return ['paused', 'Paused'];
  return ['live', 'Live'];
}

/** c: { sb, slug, outlets, toast, reload } */
export async function renderOutlets(v, c) {
  const here = c.outlets.find((o) => o.slug === c.slug) || { slug: c.slug, name: c.slug };
  const mine = c.outlets.filter((o) => o.role === 'owner' && (here.brand_id ? o.brand_id === here.brand_id : o.slug === c.slug));
  v.innerHTML = `
    <div class="panel">
      <h3>Brand link <small>for your Instagram bio</small></h3>
      ${here.brand_slug ? `
        <p>Guests opening this link choose which outlet's menu to see. It lists every live outlet of ${esc(here.brand_name)}.</p>
        <p class="p-link"><a href="${esc(brandLink(here.brand_slug))}" target="_blank" rel="noopener">${esc(brandLink(here.brand_slug).replace(/^https?:\/\//, ''))}</a>
          <button class="link-btn" data-act="copy-brand">Copy</button></p>`
      : `<p>You have one outlet. Add a second one below and you get one brand link for Instagram that lets guests choose the outlet.
          Your existing QR codes keep opening this outlet.</p>`}
    </div>
    <div class="panel">
      <h3>Outlets <small>${mine.length}</small></h3>
      <p>Each outlet has its own menu, prices, sold-out dishes, tables, WhatsApp, UPI and hours. New outlets go live once NomNom approves them.</p>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>Outlet</th><th>Status</th><th>Menu link</th><th></th></tr></thead>
        <tbody>${mine.map((o) => {
          const [tone, label] = statusOf(o);
          return `<tr data-slug="${esc(o.slug)}">
            <td><b>${esc(outletName(o))}</b>${o.slug === c.slug ? ' <span class="pill">open now</span>' : ''}</td>
            <td><span class="pill ${tone}">${label}</span></td>
            <td style="white-space:nowrap"><a href="${esc(outletLink(o.slug))}" target="_blank" rel="noopener">?r=${esc(o.slug)}</a></td>
            <td class="n">${o.slug === c.slug ? '' : `<a class="btn ghost sm" href="?r=${encodeURIComponent(o.slug)}">Open dashboard</a>`}
              ${here.brand_id ? `<button class="btn ghost sm" data-act="rename">Rename</button>` : ''}</td></tr>`;
        }).join('')}</tbody>
      </table></div>
      <p style="margin-top:12px"><button class="btn sm" data-act="add">+ Add an outlet</button></p>
    </div>
    <div class="panel" id="mgr-panel"><h3>Managers of ${esc(outletName(here))}</h3><p class="hint">Loading…</p></div>
    <div class="panel" id="stats-panel"><h3>All outlets · last 30 days</h3><p class="hint">Loading…</p></div>`;

  v.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    const row = b.closest('[data-slug]');
    const o = row && c.outlets.find((x) => x.slug === row.dataset.slug);
    if (act === 'copy-brand') { await navigator.clipboard.writeText(brandLink(here.brand_slug)).catch(() => {}); c.toast('Brand link copied. Put it in your Instagram bio.'); }
    if (act === 'add') addOutlet(c, here);
    if (act === 'rename' && o) rename(c, o);
    if (act === 'invite') inviteManager(c, here);
    if (act === 'remove-mgr') removeManager(c, here, b.dataset.user, b.dataset.email);
    if (act === 'copy-welcome') { await navigator.clipboard.writeText(b.dataset.url).catch(() => {}); c.toast('Invite link copied. Send it to the manager on WhatsApp.'); }
  };
  loadManagers(c, here);
  loadStats(c, here);
}

async function loadManagers(c, here) {
  const el = document.getElementById('mgr-panel');
  if (!el) return;
  const { data, error } = await c.sb.rpc('outlet_managers', { p_slug: c.slug });
  if (error) { el.innerHTML = `<h3>Managers</h3><p class="error">${needsSql(error.message) ? 'Not set up yet: ask NomNom to switch on outlets.' : esc(error.message)}</p>`; return; }
  el.innerHTML = `
    <h3>Managers of ${esc(outletName(here))} <small>${data.length}</small></h3>
    <p>A manager signs in with their own email and sees only this outlet: orders, staff calls, sold out, prices, dishes and photos.
      They can't add outlets, see other outlets or invite people.</p>
    ${data.length ? `<table class="tbl"><tbody>${data.map((m) => `
      <tr><td>${esc(m.email)}</td><td>${m.joined ? '<span class="pill live">Signed in</span>' : '<span class="pill invited">Invited</span>'}</td>
        <td class="n"><button class="btn ghost sm" data-act="remove-mgr" data-user="${esc(m.user_id)}" data-email="${esc(m.email)}">Remove</button></td></tr>`).join('')}
      </tbody></table>` : '<p class="hint">No managers yet.</p>'}
    <p style="margin-top:12px"><button class="btn ghost sm" data-act="invite">+ Invite a manager</button></p>`;
}

async function loadStats(c, here) {
  const el = document.getElementById('stats-panel');
  if (!el) return;
  const { data, error } = await c.sb.rpc('brand_stats', { p_slug: c.slug, p_days: 30 });
  if (error) { el.innerHTML = `<h3>All outlets · last 30 days</h3><p class="error">${needsSql(error.message) ? 'Not set up yet.' : esc(error.message)}</p>`; return; }
  const sum = (k) => data.reduce((a, r) => a + Number(r[k] || 0), 0);
  const name = (r) => { const o = c.outlets.find((x) => x.slug === r.slug); return o ? outletName(o) : r.name; };
  el.innerHTML = `
    <h3>All outlets · last 30 days</h3>
    <div class="kpis">
      <div class="kpi"><span class="kpi-l">QR scans</span><span class="kpi-v">${sum('scans')}</span></div>
      <div class="kpi"><span class="kpi-l">Link opens</span><span class="kpi-v">${sum('link_opens')}</span></div>
      ${here.brand_id ? `<div class="kpi"><span class="kpi-l">Brand link opens</span><span class="kpi-v">${data[0]?.brand_visits || 0}</span></div>` : ''}
      <div class="kpi"><span class="kpi-l">Orders</span><span class="kpi-v">${sum('orders')}</span></div>
      <div class="kpi"><span class="kpi-l">Order value</span><span class="kpi-v">${rupees(sum('revenue'))}</span><span class="kpi-s">${rupees(sum('paid'))} marked paid</span></div>
    </div>
    ${data.length > 1 ? `<table class="tbl"><thead><tr><th>Outlet</th><th class="n">QR scans</th><th class="n">Link opens</th><th class="n">Orders</th><th class="n">Order value</th></tr></thead>
      <tbody>${data.map((r) => `<tr><td>${esc(name(r))}</td><td class="n">${r.scans}</td><td class="n">${r.link_opens}</td><td class="n">${r.orders}</td><td class="n">${rupees(r.revenue)}</td></tr>`).join('')}</tbody></table>` : ''}`;
}

async function addOutlet(c, here) {
  const base = here.brand_slug || c.slug;
  let values;
  const v = await openDialog({
    title: 'Add an outlet',
    body: `
      <div class="dlg-grid">
        <label class="field">Area <small>shown to guests choosing an outlet</small>
          <input class="input" name="label" required maxlength="60" placeholder="e.g. Rajouri Garden" autocomplete="off"></label>
        <label class="field">Menu link name <small>lowercase letters, numbers and dashes</small>
          <input class="input" name="slug" required pattern="[a-z0-9-]{2,60}" value="${esc(base)}-" autocomplete="off"></label>
        <p class="hint" id="ol-url"></p>
        <fieldset class="field venue-pick"><legend>Start the menu from</legend>
          <label class="venue-opt"><input type="radio" name="copy" value="1" checked><span><b>A copy of ${esc(outletName(here))}</b><small>Same dishes, photos, videos and prices. Change prices and sold-out dishes for the new outlet after.</small></span></label>
          <label class="venue-opt"><input type="radio" name="copy" value="0"><span><b>An empty menu</b><small>Then import one from Excel, a CSV or a Zomato link, or type it in.</small></span></label>
        </fieldset>
        ${here.brand_id ? '' : `<p class="hint">This makes <b>${esc(here.name)}</b> a brand with two outlets. ${esc(here.name)} becomes the first outlet; its QR codes don't change.</p>`}
        <p class="hint">NomNom approves new outlets (each outlet is its own subscription). Until then you can set up its menu, but guests can't open it.</p>
        <p class="error" id="dlg-err" role="alert"></p>
      </div>`,
    buttons: [{ label: 'Cancel', value: 'no', kind: 'ghost' }, { label: 'Add outlet', value: 'yes', submit: true, check: (d) => {
      const f = d.querySelector('form').elements;
      values = { label: f.label.value.trim(), slug: f.slug.value.trim().toLowerCase(), copy: d.querySelector('input[name=copy]:checked').value === '1' };
      return true;
    } }],
    onOpen: (d) => {
      const f = d.querySelector('form').elements;
      let touched = false;
      const show = () => { d.querySelector('#ol-url').textContent = outletLink(f.slug.value || '…').replace(/^https?:\/\//, ''); };
      f.label.oninput = () => { if (!touched) f.slug.value = slugify(`${base}-${f.label.value}`); show(); };
      f.slug.oninput = () => { touched = true; show(); };
      show();
      f.label.focus();
    },
  });
  if (v !== 'yes') return;
  const { error } = await c.sb.rpc('request_outlet', { p_from: c.slug, p_slug: values.slug, p_label: values.label, p_copy: values.copy });
  if (error) { c.toast(needsSql(error.message) ? 'Adding outlets isn\'t switched on yet. Please contact NomNom.' : error.message, true); return; }
  const go = await confirmDialog({
    title: `${values.label} is added`,
    body: `NomNom will approve it shortly. Meanwhile you can set up its menu${values.copy ? ': change prices and sold-out dishes for this outlet' : ''}, tables, WhatsApp and UPI.`,
    confirm: 'Open its dashboard', cancel: 'Stay here',
  });
  if (go) location.href = `?r=${encodeURIComponent(values.slug)}`;
  else c.reload();
}

async function rename(c, o) {
  let label;
  const v = await openDialog({
    title: `Rename ${outletName(o)}`,
    body: `<label class="field">Area<input class="input" name="label" maxlength="60" value="${esc(o.outlet_label || '')}" placeholder="e.g. Paschim Vihar" autocomplete="off"></label>`,
    buttons: [{ label: 'Cancel', value: 'no', kind: 'ghost' }, { label: 'Save', value: 'yes', submit: true, check: (d) => { label = d.querySelector('[name=label]').value.trim(); return true; } }],
  });
  if (v !== 'yes') return;
  const { error } = await c.sb.rpc('set_outlet_label', { p_slug: o.slug, p_label: label });
  if (error) { c.toast(error.message, true); return; }
  c.toast('Renamed.');
  c.reload();
}

async function inviteManager(c, here) {
  let email;
  const v = await openDialog({
    title: `Invite a manager to ${outletName(here)}`,
    body: `<label class="field">Their email<input class="input" type="email" name="email" required autocomplete="off"></label>
      <p class="hint">They get an email to choose a password, valid for 7 days. You also get the link to send on WhatsApp.</p>`,
    buttons: [{ label: 'Cancel', value: 'no', kind: 'ghost' }, { label: 'Send invite', value: 'yes', submit: true, check: (d) => { email = d.querySelector('[name=email]').value.trim(); return true; } }],
    onOpen: (d) => d.querySelector('[name=email]').focus(),
  });
  if (v !== 'yes') return;
  c.toast('Sending invite…');
  const { data, error } = await c.sb.functions.invoke('invite-manager', { body: { slug: c.slug, email } });
  let res = data;
  if (error?.context?.json) { try { res = await error.context.json(); } catch { /* keep */ } }
  if (!res?.welcome_url) { c.toast(res?.error || error?.message || 'Couldn\'t send the invite.', true); return; }
  await openDialog({
    title: res.email_sent ? `Invite sent to ${res.email}` : `Send this link to ${res.email}`,
    body: `<p>${res.email_sent ? 'They\'ll get an email from NomNom. You can also send them this link' : 'The email couldn\'t be sent right now. Send them this link'} (valid till ${esc(res.expires)}):</p>
      <p class="p-link" style="word-break:break-all"><code>${esc(res.welcome_url)}</code></p>
      <p><button type="button" class="btn ghost sm" id="cp-wl">Copy link</button></p>`,
    buttons: [{ label: 'Done', value: 'ok', submit: true }],
    onOpen: (d) => { d.querySelector('#cp-wl').onclick = async () => { await navigator.clipboard.writeText(res.welcome_url).catch(() => {}); c.toast('Invite link copied.'); }; },
  });
  loadManagers(c, here);
}

async function removeManager(c, here, user, email) {
  const ok = await confirmDialog({
    title: `Remove ${email}?`,
    body: `They lose access to ${esc(outletName(here))}'s dashboard and stop getting order alerts on their phone. Their login stays.`,
    confirm: 'Remove', danger: true,
  });
  if (!ok) return;
  const { error } = await c.sb.rpc('remove_manager', { p_slug: c.slug, p_user: user });
  if (error) { c.toast(error.message, true); return; }
  c.toast(`${email} is removed.`);
  loadManagers(c, here);
}
