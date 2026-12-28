/* ==========================================================
   Owner dashboard: Staff tab
   - Everyone who can sign in to this outlet, and what each may do (tick boxes, or a ready-made role)
   - Invite by email (Edge Function invite-manager), change access, remove
   Needs supabase/staff-access.sql: the database enforces the same access (public.can_do).
   ========================================================== */
import { openDialog, confirmDialog } from './dialog.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const needsSql = (m) => /set_member_access|outlet_managers|schema cache|perms/i.test(m || '');

const PERMS = [
  ['orders', 'Orders', 'See orders and table calls, accept them, mark them paid'],
  ['soldout', 'Sold out', 'Mark items sold out or available'],
  ['items', 'Edit items', 'Add and change items, prices, photos and videos'],
  ['bills', 'Bills', 'Make, print and cancel bills'],
  ['insights', 'Insights', 'See sales, visits and past orders'],
  ['settings', 'Menu settings', 'Categories, branding, tables & QR, and turning ordering on or off'],
];
const ROLES = [
  ['server', 'Server / kitchen', 'Orders and sold out', ['orders', 'soldout']],
  ['cashier', 'Cashier', 'Orders, sold out and bills', ['orders', 'soldout', 'bills']],
  ['manager', 'Manager', 'Everything except staff, outlets, bill details and your UPI ID', PERMS.map(([k]) => k)],
];
const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const roleOf = (perms) => ROLES.find(([, , , p]) => same(p, perms))?.[1] || 'Custom';
const permText = (perms) => PERMS.filter(([k]) => perms.includes(k)).map(([, l]) => l).join(', ');

/** c: { sb, slug, toast, name } */
export async function renderStaff(v, c) {
  v.innerHTML = '<div class="panel"><h3>Staff</h3><p class="hint">Loading…</p></div>';
  // Without staff-access.sql an invite would hand out full access, so nothing is offered until the database has it.
  const [{ data, error: e1 }, { error: e2 }] = await Promise.all([
    c.sb.rpc('outlet_managers', { p_slug: c.slug }),
    c.sb.from('menu_members').select('perms').limit(1),
  ]);
  const error = e2 || e1;
  if (error) { v.innerHTML = `<div class="panel"><h3>Staff</h3><p class="error">${needsSql(error.message) ? 'Staff access isn\'t switched on yet. Please contact NomNom.' : esc(error.message)}</p></div>`; return; }
  const people = data || [];
  v.innerHTML = `
    <div class="panel">
      <h3>Staff of ${esc(c.name)} <small>${people.length}</small></h3>
      <p>Give each person their own login with only what they need. They see just the tabs you tick, for this outlet only. Nobody but you can
        invite people, change your GST details or change the UPI ID guests pay to.</p>
      ${people.length ? `<ul class="staff-list">${people.map((m, i) => `
        <li data-i="${i}">
          <div class="st-who"><b>${esc(m.person || m.email)}</b>${m.person ? `<small>${esc(m.email)}</small>` : ''}</div>
          <div class="st-can"><span class="pill">${esc(roleOf(m.perms || []))}</span> <small>${esc(permText(m.perms || []))}</small></div>
          <span class="pill ${m.joined ? 'live' : 'invited'}">${m.joined ? 'Signed in' : 'Invited'}</span>
          <span class="st-act"><button class="btn ghost sm" data-act="edit">Change access</button><button class="btn ghost sm" data-act="remove">Remove</button></span>
        </li>`).join('')}</ul>` : '<p class="hint">Only you can sign in so far.</p>'}
      <p style="margin-top:14px"><button class="btn sm" data-act="invite">+ Add someone</button></p>
    </div>`;
  v.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const m = people[b.closest('[data-i]')?.dataset.i];
    const again = () => { if (v.isConnected) renderStaff(v, c); };
    if (b.dataset.act === 'invite') { if (await invite(c, people)) again(); }
    if (b.dataset.act === 'edit') { if (await changeAccess(c, m)) again(); }
    if (b.dataset.act === 'remove') { if (await remove(c, m)) again(); }
  };
}

function accessFields(perms) {
  return `
    <fieldset class="field"><legend>Role</legend>
      <div class="role-picks">${ROLES.map(([k, l, d, p]) => `<button type="button" class="role-pick" data-role="${k}" aria-pressed="${same(p, perms)}"><b>${l}</b><small>${esc(d)}</small></button>`).join('')}</div>
    </fieldset>
    <fieldset class="field"><legend>They can</legend>
      ${PERMS.map(([k, l, d]) => `<label class="perm"><input type="checkbox" name="perm" value="${k}" ${perms.includes(k) ? 'checked' : ''}><span><b>${l}</b><small>${esc(d)}</small></span></label>`).join('')}
    </fieldset>
    <p class="error" id="dlg-err" role="alert"></p>`;
}
const boxes = (d) => [...d.querySelectorAll('input[name=perm]')];
const picked = (d) => boxes(d).filter((x) => x.checked).map((x) => x.value);
function wireAccess(d) {
  const box = (k) => boxes(d).find((x) => x.value === k);
  // Menu settings includes editing items, which includes sold out.
  const sync = () => {
    if (box('settings').checked) box('items').checked = true;
    box('items').disabled = box('settings').checked;
    if (box('items').checked) box('soldout').checked = true;
    box('soldout').disabled = box('items').checked;
    const now = picked(d);
    d.querySelectorAll('[data-role]').forEach((b) => b.setAttribute('aria-pressed', same(ROLES.find(([k]) => k === b.dataset.role)[3], now)));
  };
  d.querySelectorAll('[data-role]').forEach((b) => {
    b.onclick = () => { const p = ROLES.find(([k]) => k === b.dataset.role)[3]; boxes(d).forEach((x) => { x.checked = p.includes(x.value); }); sync(); };
  });
  boxes(d).forEach((x) => { x.onchange = sync; });
  sync();
}
const checkPicked = (d) => { if (picked(d).length) return true; d.querySelector('#dlg-err').textContent = 'Tick at least one thing they can do.'; return false; };
const setAccess = (c, email, perms, person) => c.sb.rpc('set_member_access', { p_slug: c.slug, p_email: email, p_perms: perms, p_person: person || null });

async function changeAccess(c, m) {
  let perms;
  let person;
  const v = await openDialog({
    title: `What can ${m.person || m.email} do?`,
    body: `<label class="field">Name <small>optional, only you see it</small><input class="input" name="person" maxlength="60" value="${esc(m.person || '')}" placeholder="e.g. Ravi, counter" autocomplete="off"></label>${accessFields(m.perms || [])}`,
    buttons: [{ label: 'Cancel', value: 'no', kind: 'ghost' }, { label: 'Save', value: 'yes', submit: true, check: (d) => { perms = picked(d); person = d.querySelector('[name=person]').value.trim(); return checkPicked(d); } }],
    onOpen: wireAccess,
  });
  if (v !== 'yes') return false;
  const { error } = await setAccess(c, m.email, perms, person);
  if (error) { c.toast(`Couldn't save: ${error.message}`, true); return false; }
  c.toast(`Saved. ${m.person || m.email} sees the change when they next open or refresh the dashboard.`);
  return true;
}

async function invite(c, people) {
  let email;
  let person;
  let perms;
  const v = await openDialog({
    title: `Add someone to ${c.name}`,
    body: `<div class="row2">
        <label class="field">Their name <small>optional</small><input class="input" name="person" maxlength="60" placeholder="e.g. Ravi, counter" autocomplete="off"></label>
        <label class="field">Their email<input class="input" type="email" name="email" required autocomplete="off"></label>
      </div>
      ${accessFields(ROLES[0][3])}
      <p class="hint">They get an email to choose a password, valid for 7 days. You also get the link to send on WhatsApp.</p>`,
    buttons: [{ label: 'Cancel', value: 'no', kind: 'ghost' }, { label: 'Send invite', value: 'yes', submit: true, check: (d) => {
      email = d.querySelector('[name=email]').value.trim().toLowerCase();
      person = d.querySelector('[name=person]').value.trim();
      perms = picked(d);
      if (people.some((m) => m.email.toLowerCase() === email)) { d.querySelector('#dlg-err').textContent = 'They already have access. Use “Change access” on their row.'; return false; }
      return checkPicked(d);
    } }],
    onOpen: (d) => { wireAccess(d); d.querySelector('[name=person]').focus(); },
  });
  if (v !== 'yes') return false;
  c.toast('Sending invite…');
  const { data, error } = await c.sb.functions.invoke('invite-manager', { body: { slug: c.slug, email } });
  let res = data;
  if (error?.context?.json) { try { res = await error.context.json(); } catch { /* keep */ } }
  if (!res?.welcome_url) { c.toast(res?.error || error?.message || 'Couldn\'t send the invite.', true); return false; }
  // A new person starts with orders and sold out only; this gives them what was ticked.
  const set = await setAccess(c, email, perms, person);
  await openDialog({
    title: res.email_sent ? `Invite sent to ${res.email}` : `Send this link to ${res.email}`,
    body: `${set.error ? `<p class="error">They're added with orders and sold out only: the rest couldn't be saved (${esc(set.error.message)}). Use “Change access” on their row.</p>` : ''}
      <p>${res.email_sent ? 'They\'ll get an email from NomNom. You can also send them this link' : 'The email couldn\'t be sent right now. Send them this link'} (valid till ${esc(res.expires)}):</p>
      <p class="p-link" style="word-break:break-all"><code>${esc(res.welcome_url)}</code></p>
      <p><button type="button" class="btn ghost sm" id="cp-wl">Copy link</button></p>`,
    buttons: [{ label: 'Done', value: 'ok', submit: true }],
    onOpen: (d) => { d.querySelector('#cp-wl').onclick = async () => { await navigator.clipboard.writeText(res.welcome_url).catch(() => {}); c.toast('Invite link copied.'); }; },
  });
  return true;
}

async function remove(c, m) {
  const who = m.person || m.email;
  const ok = await confirmDialog({
    title: `Remove ${who}?`,
    body: `They lose access to ${esc(c.name)}'s dashboard and stop getting order alerts on their phone. Their login stays.`,
    confirm: 'Remove', danger: true,
  });
  if (!ok) return false;
  const { error } = await c.sb.rpc('remove_manager', { p_slug: c.slug, p_user: m.user_id });
  if (error) { c.toast(error.message, true); return false; }
  c.toast(`${who} is removed.`);
  return true;
}
