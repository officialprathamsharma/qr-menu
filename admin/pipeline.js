/* ==========================================================
   NomNom super admin: Pipeline
   Every restaurant from the first lead to an owner who uses NomNom every day:
   who gave us the lead, where they are, what has to happen next and by when.
   Board (drag cards between stages) and Sheet (a spreadsheet you can edit in place).
   Existing partners are added automatically, linked by their menu.
   Needs supabase/pipeline.sql.
   ========================================================== */
import { openDialog, confirmDialog } from './dialog.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const STAGES = [
  ['lead', 'New lead', 'Someone told us about them'],
  ['talked', 'Talked', 'First conversation done'],
  ['menu', 'Menu made', 'Their NomNom menu is built'],
  ['pitched', 'Pitched', 'Demo sent or shown'],
  ['followup', 'Following up', 'Waiting on them, chase'],
  ['demo', 'Demo done', 'They liked it'],
  ['pilot', 'Pilot', 'Trying it at the venue'],
  ['live', 'Live', 'QR codes on the tables'],
  ['using', 'Using us', 'Owner active every week'],
  ['lost', 'Not now', 'Said no or went quiet'],
];
const stageLabel = (k) => (STAGES.find((s) => s[0] === k) || STAGES[0])[1];
const OPEN = new Set(['lead', 'talked', 'menu', 'pitched', 'followup', 'demo', 'pilot']);
const FIELDS = ['name', 'stage', 'contact_name', 'contact_role', 'phone', 'email', 'city', 'instagram', 'source', 'assigned_to',
  'next_step', 'next_date', 'monthly_price', 'priority', 'lost_reason', 'notes', 'slug'];

let ctx; // { sb, toast, ... } from the Partners panel
let view; // the element we draw into
let leads = [];
let partners = [];
let me = '';
const state = { mode: localStorage.getItem('nn-pipe-mode') || 'board', q: '', stage: '', who: '', source: '', due: false, sort: 'next_date', dir: 1 };

const today = () => new Date().toISOString().slice(0, 10);
const fmtDate = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '');
function ago(ts) {
  if (!ts) return '';
  const s = (Date.now() - new Date(ts)) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}
const due = (l) => OPEN.has(l.stage) && l.next_date && l.next_date <= today();
const menuUrl = (slug) => `https://menu.heynomnom.in/?r=${encodeURIComponent(slug)}`;
const waUrl = (phone) => {
  let n = String(phone || '').replace(/\D/g, '');
  if (n.length === 10) n = `91${n}`;
  return n.length >= 11 ? `https://wa.me/${n}` : '';
};
const igUrl = (h) => (h ? (/^https?:/.test(h) ? h : `https://www.instagram.com/${String(h).replace(/^@/, '')}/`) : '');

export async function renderPipeline(c, el) {
  ctx = c;
  view = el;
  view.innerHTML = '<p class="empty-note">Loading pipeline…</p>';
  try {
    const s = await Promise.race([ctx.sb.auth.getSession(), new Promise((r) => setTimeout(() => r(null), 3000))]);
    me = s?.data?.session?.user?.email || '';
  } catch { me = ''; }
  const [{ data, error }, { data: ps }] = await Promise.all([
    ctx.sb.from('pipeline').select('*').order('created_at'),
    ctx.sb.rpc('admin_partners'),
  ]);
  if (view !== el) return; // another tab (or a newer open of this one) took over while this loaded
  if (error) {
    view.innerHTML = `<div class="panel"><h3>Pipeline isn't set up yet</h3><p>Run <code>supabase/pipeline.sql</code> once in Supabase → SQL Editor, then open this tab again.</p><p class="error">${esc(error.message)}</p></div>`;
    return;
  }
  leads = data || [];
  partners = ps || [];
  await syncPartners();
  if (view !== el) return;
  draw();
}

/* Every restaurant already on NomNom gets a row, so the pipeline is the full picture. */
let syncing = null; // one sync at a time: opening the tab twice quickly must not insert the same restaurants twice
function syncPartners() {
  syncing ||= doSync().finally(() => { syncing = null; });
  return syncing;
}
async function doSync() {
  const { data: fresh } = await ctx.sb.from('pipeline').select('slug').not('slug', 'is', null);
  const have = new Set([...leads.map((l) => l.slug), ...(fresh || []).map((l) => l.slug)].filter(Boolean));
  const missing = partners.filter((p) => !have.has(p.slug));
  if (!missing.length) return;
  const rows = missing.map((p) => ({
    name: p.name,
    slug: p.slug,
    stage: p.archived_at ? 'lost' : p.owner_last_sign_in ? 'using' : p.published && !p.suspended ? 'live' : 'menu',
    email: p.owner_email || null,
    phone: p.owner_phone || null,
    city: p.city || null,
    source: 'Existing partner',
    ...(p.created_at ? { created_at: p.created_at } : {}),
  }));
  const { data, error } = await ctx.sb.from('pipeline').insert(rows).select('*');
  if (error) return ctx.toast(`Couldn't add existing restaurants: ${error.message}`, true);
  leads.push(...(data || []));
  ctx.toast(`Added ${rows.length} existing restaurant${rows.length === 1 ? '' : 's'} to the pipeline.`);
}

function filtered() {
  const q = state.q.trim().toLowerCase();
  return leads.filter((l) => {
    if (q && ![l.name, l.contact_name, l.phone, l.email, l.city, l.source, l.assigned_to, l.next_step, l.slug, l.instagram].some((v) => String(v || '').toLowerCase().includes(q))) return false;
    if (state.stage && l.stage !== state.stage) return false;
    if (state.who && (l.assigned_to || '') !== state.who) return false;
    if (state.source && (l.source || '') !== state.source) return false;
    if (state.due && !due(l)) return false;
    return true;
  });
}
const distinct = (k) => [...new Set(leads.map((l) => l[k]).filter(Boolean))].sort((a, b) => a.localeCompare(b));

function draw() {
  const open = leads.filter((l) => OPEN.has(l.stage));
  const dueN = leads.filter(due).length;
  const trial = leads.filter((l) => l.stage === 'demo' || l.stage === 'pilot').length;
  const won = leads.filter((l) => l.stage === 'live' || l.stage === 'using').length;
  const newWeek = leads.filter((l) => Date.now() - new Date(l.created_at) < 7 * 864e5).length;
  const opt = (v, l, cur) => `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`;
  view.innerHTML = `
    <div class="p-kpis pipe-kpis">
      <div class="kpi"><span>In progress</span><b>${open.length}</b></div>
      <button class="kpi kpi-btn${state.due ? ' on' : ''}" data-due title="Show only follow-ups due today or overdue"><span>Follow-ups due</span><b class="${dueN ? 'warn' : ''}">${dueN}</b></button>
      <div class="kpi"><span>Demo done · pilot</span><b>${trial}</b></div>
      <div class="kpi"><span>Live · using us</span><b>${won}</b></div>
      <div class="kpi"><span>New this week</span><b>${newWeek}</b></div>
    </div>
    <div class="p-tools pipe-tools">
      <input class="input" id="pl-q" type="search" placeholder="Search name, contact, phone, city, lead source…" value="${esc(state.q)}" aria-label="Search pipeline">
      <select class="input" data-pf="stage" aria-label="Stage">${opt('', 'All stages', state.stage)}${STAGES.map(([k, l]) => opt(k, l, state.stage)).join('')}</select>
      <select class="input" data-pf="who" aria-label="Owner on our team">${opt('', 'Anyone on the team', state.who)}${distinct('assigned_to').map((v) => opt(v, v, state.who)).join('')}</select>
      <select class="input" data-pf="source" aria-label="Lead from">${opt('', 'Any lead source', state.source)}${distinct('source').map((v) => opt(v, v, state.source)).join('')}</select>
      <div class="seg" role="group" aria-label="View">
        <button class="seg-btn" data-mode="board" aria-pressed="${state.mode === 'board'}">Board</button>
        <button class="seg-btn" data-mode="sheet" aria-pressed="${state.mode === 'sheet'}">Sheet</button>
      </div>
      <button class="btn ghost sm" id="pl-csv">Export CSV</button>
      <button class="btn sm" id="pl-add">+ Add lead</button>
    </div>
    <div id="pl-body"></div>`;
  $('#pl-q', view).oninput = (e) => { state.q = e.target.value; drawBody(); };
  view.querySelectorAll('[data-pf]').forEach((s) => { s.onchange = () => { state[s.dataset.pf] = s.value; drawBody(); }; });
  view.querySelector('[data-due]').onclick = () => { state.due = !state.due; draw(); };
  view.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => { state.mode = b.dataset.mode; localStorage.setItem('nn-pipe-mode', state.mode); draw(); }; });
  $('#pl-add', view).onclick = () => editLead(null);
  $('#pl-csv', view).onclick = exportCsv;
  drawBody();
}

function drawBody() {
  const body = $('#pl-body', view);
  if (!body) return;
  const rows = filtered();
  if (state.mode === 'sheet') drawSheet(body, rows);
  else drawBoard(body, rows);
}

/* ---------- Board ---------- */
function card(l) {
  const late = due(l);
  return `
    <article class="pl-card pri-${esc(l.priority || 'normal')}" draggable="true" data-lead="${esc(l.id)}" tabindex="0" aria-label="${esc(l.name)}, ${esc(stageLabel(l.stage))}">
      <div class="pl-card-top"><b>${esc(l.name)}</b>${l.priority === 'high' ? '<span class="pl-hot" title="High priority">High</span>' : ''}</div>
      ${l.contact_name || l.city ? `<p class="pl-sub">${esc([l.contact_name && `${l.contact_name}${l.contact_role ? ` (${l.contact_role})` : ''}`, l.city].filter(Boolean).join(' · '))}</p>` : ''}
      ${l.next_step || l.next_date ? `<p class="pl-next${late ? ' late' : ''}">${l.next_date ? `<span class="pl-date">${late && l.next_date < today() ? 'Overdue · ' : l.next_date === today() ? 'Today · ' : ''}${esc(fmtDate(l.next_date))}</span>` : ''}${esc(l.next_step || '')}</p>` : ''}
      <p class="pl-meta">${l.source ? `from ${esc(l.source)}` : ''}${l.assigned_to ? `${l.source ? ' · ' : ''}${esc(l.assigned_to)}` : ''}${l.slug ? ' · <span class="pl-menu">menu</span>' : ''}</p>
      <label class="pl-move"><span class="sr-only">Stage</span><select data-stage aria-label="Move ${esc(l.name)} to stage">${STAGES.map(([k, n]) => `<option value="${k}" ${l.stage === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    </article>`;
}

function drawBoard(body, rows) {
  const cols = state.stage ? STAGES.filter((s) => s[0] === state.stage) : STAGES;
  body.innerHTML = `<div class="pl-board">${cols.map(([k, label, hint]) => {
    const list = rows.filter((l) => l.stage === k).sort((a, b) => (a.next_date || '9999').localeCompare(b.next_date || '9999') || new Date(b.updated_at) - new Date(a.updated_at));
    return `
      <section class="pl-col st-${k}" data-col="${k}" aria-label="${esc(label)}">
        <header><h3>${esc(label)} <small>${list.length}</small></h3><p>${esc(hint)}</p></header>
        <div class="pl-cards">${list.map(card).join('') || '<p class="pl-empty">Drop a card here</p>'}</div>
      </section>`;
  }).join('')}</div>`;
  const board = $('.pl-board', body);
  board.onclick = (e) => {
    if (e.target.closest('[data-stage]')) return;
    const c = e.target.closest('[data-lead]');
    if (c) editLead(leads.find((l) => l.id === c.dataset.lead));
  };
  board.onkeydown = (e) => {
    const c = e.target.closest('.pl-card');
    if (c && e.target === c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); editLead(leads.find((l) => l.id === c.dataset.lead)); }
  };
  board.onchange = (e) => {
    const s = e.target.closest('[data-stage]');
    if (s) moveTo(s.closest('[data-lead]').dataset.lead, s.value);
  };
  board.ondragstart = (e) => {
    const c = e.target.closest('[data-lead]');
    if (!c) return;
    e.dataTransfer.setData('text/plain', c.dataset.lead);
    e.dataTransfer.effectAllowed = 'move';
    c.classList.add('dragging');
  };
  board.ondragend = (e) => e.target.closest?.('[data-lead]')?.classList.remove('dragging');
  board.ondragover = (e) => {
    const col = e.target.closest('[data-col]');
    if (!col) return;
    e.preventDefault();
    board.querySelectorAll('.drop').forEach((x) => x !== col && x.classList.remove('drop'));
    col.classList.add('drop');
  };
  board.ondragleave = (e) => { const col = e.target.closest('[data-col]'); if (col && !col.contains(e.relatedTarget)) col.classList.remove('drop'); };
  board.ondrop = (e) => {
    const col = e.target.closest('[data-col]');
    if (!col) return;
    e.preventDefault();
    col.classList.remove('drop');
    const id = e.dataTransfer.getData('text/plain');
    if (id) moveTo(id, col.dataset.col);
  };
}

async function moveTo(id, stage) {
  const l = leads.find((x) => x.id === id);
  if (!l || l.stage === stage) return;
  let lost_reason = l.lost_reason;
  if (stage === 'lost') {
    lost_reason = await askText(`Why is ${l.name} “Not now”?`, 'e.g. Too expensive, using another app, owner not reachable', l.lost_reason || '');
    if (lost_reason === null) return drawBody();
  }
  const prev = l.stage;
  if (!(await save(l, { stage, lost_reason }))) return;
  ctx.toast(`${l.name}: ${stageLabel(prev)} → ${stageLabel(stage)}`);
  draw();
  flash(id);
}

function flash(id) {
  const el = view.querySelector(`[data-lead="${CSS.escape(id)}"]`);
  if (!el) return;
  el.classList.add('just-moved');
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  setTimeout(() => el.classList.remove('just-moved'), 1400);
}

/* ---------- Sheet ---------- */
const COLS = [
  ['name', 'Restaurant', 'text'], ['stage', 'Stage', 'stage'], ['contact_name', 'Contact', 'text'], ['phone', 'Phone', 'text'],
  ['city', 'Area / city', 'text'], ['source', 'Lead from', 'text'], ['assigned_to', 'Our owner', 'text'],
  ['next_step', 'Next step', 'text'], ['next_date', 'Due', 'date'], ['monthly_price', '₹ / month', 'number'], ['updated_at', 'Updated', 'ro'],
];
function drawSheet(body, rows) {
  const k = state.sort;
  const val = (l) => (k === 'stage' ? STAGES.findIndex((s) => s[0] === l.stage) : l[k] ?? '');
  rows = [...rows].sort((a, b) => {
    const x = val(a); const y = val(b);
    if (x === '' && y !== '') return 1;
    if (y === '' && x !== '') return -1;
    return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * state.dir;
  });
  body.innerHTML = `
    <div class="pl-sheet-wrap"><table class="pl-sheet">
      <thead><tr>${COLS.map(([c, l]) => `<th><button data-sort="${c}" aria-sort="${k === c ? (state.dir > 0 ? 'ascending' : 'descending') : 'none'}">${esc(l)}${k === c ? (state.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('')}<th><span class="sr-only">Open</span></th></tr></thead>
      <tbody>${rows.map((l) => `
        <tr data-lead="${esc(l.id)}" class="st-${esc(l.stage)}${due(l) ? ' is-due' : ''}">
          ${COLS.map(([c, , t]) => {
            if (t === 'ro') return `<td class="ro">${esc(ago(l[c]))}</td>`;
            if (t === 'stage') return `<td><select data-cell="stage" class="pl-stage-sel" aria-label="Stage of ${esc(l.name)}">${STAGES.map(([s, n]) => `<option value="${s}" ${l.stage === s ? 'selected' : ''}>${n}</option>`).join('')}</select></td>`;
            return `<td><input data-cell="${c}" type="${t}" value="${esc(l[c] ?? '')}" aria-label="${esc(c.replace('_', ' '))} of ${esc(l.name)}"${c === 'name' ? ' required' : ''}></td>`;
          }).join('')}
          <td><button class="btn ghost sm" data-open>Open</button></td>
        </tr>`).join('') || `<tr><td colspan="${COLS.length + 1}" class="empty-note">Nothing matches.</td></tr>`}</tbody>
    </table></div>`;
  const t = $('.pl-sheet', body);
  t.querySelector('thead').onclick = (e) => {
    const b = e.target.closest('[data-sort]');
    if (!b) return;
    if (state.sort === b.dataset.sort) state.dir *= -1; else { state.sort = b.dataset.sort; state.dir = 1; }
    drawBody();
  };
  t.querySelector('tbody').onclick = (e) => {
    if (e.target.closest('[data-open]')) editLead(leads.find((l) => l.id === e.target.closest('[data-lead]').dataset.lead));
  };
  t.querySelector('tbody').onchange = async (e) => {
    const cell = e.target.closest('[data-cell]');
    if (!cell) return;
    const id = cell.closest('[data-lead]').dataset.lead;
    const c = cell.dataset.cell;
    if (c === 'stage') return moveTo(id, cell.value);
    const l = leads.find((x) => x.id === id);
    let v = cell.value.trim();
    if (c === 'name' && !v) { cell.value = l.name; return; }
    v = v === '' ? null : c === 'monthly_price' ? Number(v) : v;
    if (await save(l, { [c]: v })) {
      cell.closest('tr').className = `st-${l.stage}${due(l) ? ' is-due' : ''}`;
      cell.classList.add('saved');
      setTimeout(() => cell.classList.remove('saved'), 900);
    }
  };
}

/* ---------- Save ---------- */
async function save(l, patch) {
  const { data, error } = await ctx.sb.from('pipeline').update(patch).eq('id', l.id).select('*').single();
  if (error) { ctx.toast(`Couldn't save: ${error.message}`, true); return false; }
  Object.assign(l, data);
  return true;
}

function askText(title, placeholder, value) {
  let out = null;
  return openDialog({
    title,
    body: `<label class="field">Reason<input name="t" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`,
    buttons: [{ label: 'Cancel', value: 'no', kind: 'ghost' }, { label: 'Save', value: 'yes', submit: true }],
    onOpen: (d) => d.addEventListener('submit', () => { out = d.querySelector('[name=t]').value.trim(); }),
  }).then((v) => (v === 'yes' ? out : null));
}

/* ---------- Add / edit a lead ---------- */
async function editLead(l) {
  const isNew = !l;
  const x = l || { stage: 'lead', priority: 'normal', assigned_to: me ? me.split('@')[0] : '' };
  const linked = x.slug ? partners.find((p) => p.slug === x.slug) : null;
  const freeMenus = partners.filter((p) => p.slug === x.slug || !leads.some((o) => o.slug === p.slug));
  let events = [];
  if (!isNew) {
    const { data } = await ctx.sb.from('pipeline_events').select('*').eq('lead_id', x.id).order('created_at', { ascending: false }).limit(50);
    events = data || [];
  }
  const f = (k, label, extra = '') => `<label class="field">${label}<input name="${k}" value="${esc(x[k] ?? '')}" ${extra}></label>`;
  const list = (id, k) => `<datalist id="${id}">${distinct(k).map((v) => `<option value="${esc(v)}">`).join('')}</datalist>`;
  const links = [
    x.slug && `<a class="link-btn" href="${esc(menuUrl(x.slug))}" target="_blank" rel="noopener">Open menu</a>`,
    x.slug && `<a class="link-btn" href="?r=${encodeURIComponent(x.slug)}" target="_blank" rel="noopener">Edit menu</a>`,
    waUrl(x.phone) && `<a class="link-btn" href="${esc(waUrl(x.phone))}" target="_blank" rel="noopener">WhatsApp</a>`,
    x.phone && `<a class="link-btn" href="tel:${esc(String(x.phone).replace(/\s/g, ''))}">Call</a>`,
    x.email && `<a class="link-btn" href="mailto:${esc(x.email)}">Email</a>`,
    igUrl(x.instagram) && `<a class="link-btn" href="${esc(igUrl(x.instagram))}" target="_blank" rel="noopener">Instagram</a>`,
  ].filter(Boolean).join(' ');
  let picked = null;
  const v = await openDialog({
    title: isNew ? 'Add a lead' : x.name,
    wide: true,
    body: `
      ${links ? `<p class="pl-links">${links}</p>` : ''}
      ${linked ? `<p class="hint">Linked to the NomNom menu <b>${esc(linked.slug)}</b>${linked.owner_last_sign_in ? ` · owner last signed in ${esc(ago(linked.owner_last_sign_in))}` : ' · owner hasn’t signed in yet'} · ${linked.items} dishes, ${linked.videos} videos</p>` : ''}
      <div class="pl-form">
        ${f('name', 'Restaurant *', 'required maxlength="80"')}
        <label class="field">Stage<select name="stage">${STAGES.map(([k, n]) => `<option value="${k}" ${x.stage === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        ${f('contact_name', 'Contact person')}
        ${f('contact_role', 'Their role', 'placeholder="Owner, manager…"')}
        ${f('phone', 'Phone', 'inputmode="tel"')}
        ${f('email', 'Email', 'type="email"')}
        ${f('city', 'Area / city')}
        ${f('instagram', 'Instagram', 'placeholder="@handle"')}
        ${f('source', 'Lead from', 'list="pl-sources" placeholder="Who gave us the lead"')}
        ${f('assigned_to', 'Our owner', 'list="pl-people" placeholder="Who on our team handles it"')}
        ${f('next_step', 'Next step', 'placeholder="e.g. Send pitch email to Rashika"')}
        ${f('next_date', 'Due', 'type="date"')}
        ${f('monthly_price', 'Price per month (₹)', 'type="number" min="0" step="1"')}
        <label class="field">Priority<select name="priority">${['high', 'normal', 'low'].map((p) => `<option value="${p}" ${x.priority === p ? 'selected' : ''}>${p[0].toUpperCase() + p.slice(1)}</option>`).join('')}</select></label>
        <label class="field">NomNom menu<select name="slug"><option value="">Not made yet</option>${freeMenus.map((p) => `<option value="${esc(p.slug)}" ${x.slug === p.slug ? 'selected' : ''}>${esc(p.name)} (${esc(p.slug)})</option>`).join('')}</select></label>
        ${f('lost_reason', 'Why not now', 'placeholder="Only for “Not now”"')}
        <label class="field span2">Notes<textarea name="notes" rows="3">${esc(x.notes || '')}</textarea></label>
      </div>
      ${list('pl-sources', 'source')}${list('pl-people', 'assigned_to')}
      ${isNew ? '' : `
      <div class="pl-log">
        <h4>History</h4>
        <div class="pl-addnote"><input class="input" name="note" placeholder="Add a note: what happened, what they said…"><button class="btn sm" type="button" data-addnote>Add note</button></div>
        <ol class="pl-events">${events.map(eventHtml).join('') || '<li class="hint">No history yet.</li>'}</ol>
      </div>`}`,
    buttons: [
      ...(isNew ? [] : [{ label: 'Delete', value: 'del', kind: 'ghost danger-text' }]),
      { label: 'Cancel', value: 'no', kind: 'ghost' },
      { label: isNew ? 'Add lead' : 'Save', value: 'yes', submit: true },
    ],
    onOpen: (d) => {
      d.addEventListener('submit', () => {
        picked = {};
        for (const k of FIELDS) {
          const el = d.querySelector(`[name="${k}"]`);
          if (!el) continue;
          const val = el.value.trim();
          picked[k] = val === '' ? null : k === 'monthly_price' ? Number(val) : val;
        }
      });
      const btn = d.querySelector('[data-addnote]');
      if (btn) {
        const input = d.querySelector('[name=note]');
        const add = async () => {
          const body = input.value.trim();
          if (!body) return;
          btn.disabled = true;
          const { data, error } = await ctx.sb.from('pipeline_events').insert({ lead_id: x.id, kind: 'note', body, by_email: me || null }).select('*').single();
          btn.disabled = false;
          if (error) return ctx.toast(`Couldn't add the note: ${error.message}`, true);
          input.value = '';
          const ol = d.querySelector('.pl-events');
          ol.querySelector('.hint')?.remove();
          ol.insertAdjacentHTML('afterbegin', eventHtml(data));
          await ctx.sb.from('pipeline').update({ updated_at: new Date().toISOString() }).eq('id', x.id);
        };
        btn.onclick = add;
        input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
      }
    },
  });
  if (v === 'del') {
    const ok = await confirmDialog({ title: `Delete ${x.name} from the pipeline?`, body: 'Its history goes too. The restaurant’s menu (if any) is not touched. To keep the record, move it to “Not now” instead.', confirm: 'Delete', danger: true });
    if (!ok) return;
    const { error } = await ctx.sb.from('pipeline').delete().eq('id', x.id);
    if (error) return ctx.toast(`Couldn't delete: ${error.message}`, true);
    leads = leads.filter((o) => o.id !== x.id);
    ctx.toast(`Deleted ${x.name}.`);
    return draw();
  }
  if (v !== 'yes' || !picked) return;
  if (!picked.name) return ctx.toast('Give the restaurant a name.', true);
  if (isNew) {
    const { data, error } = await ctx.sb.from('pipeline').insert(picked).select('*').single();
    if (error) return ctx.toast(`Couldn't add: ${error.message}`, true);
    await ctx.sb.from('pipeline_events').insert({ lead_id: data.id, kind: 'created', body: `Added at ${stageLabel(data.stage)}${data.source ? ` · lead from ${data.source}` : ''}`, by_email: me || null });
    leads.push(data);
    ctx.toast(`Added ${data.name}.`);
    draw();
    return flash(data.id);
  }
  const changed = Object.fromEntries(Object.entries(picked).filter(([k, val]) => (x[k] ?? null) !== val && !(k === 'monthly_price' && Number(x[k]) === val)));
  if (!Object.keys(changed).length) return;
  if (await save(x, changed)) { ctx.toast(`Saved ${x.name}.`); draw(); flash(x.id); }
}

function eventHtml(e) {
  let body = esc(e.body);
  if (e.kind === 'stage') {
    const [a, b] = String(e.body).split('→');
    body = `Moved <b>${esc(stageLabel(a))}</b> → <b>${esc(stageLabel(b))}</b>`;
  }
  return `<li class="ev-${esc(e.kind)}"><span>${body}</span><small>${esc(ago(e.created_at))}${e.by_email ? ` · ${esc(String(e.by_email).split('@')[0])}` : ''}</small></li>`;
}

function exportCsv() {
  const cols = ['name', 'stage', 'contact_name', 'contact_role', 'phone', 'email', 'city', 'instagram', 'source', 'assigned_to', 'next_step', 'next_date', 'monthly_price', 'priority', 'lost_reason', 'notes', 'slug', 'created_at', 'updated_at'];
  const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = filtered().map((l) => cols.map((c) => cell(c === 'stage' ? stageLabel(l.stage) : l[c])).join(','));
  const blob = new Blob([[cols.join(','), ...rows].join('\n')], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `nomnom-pipeline-${today()}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

