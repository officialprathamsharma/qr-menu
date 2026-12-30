/* ==========================================================
   QR Menu — guest app
   URL:   /?r=<restaurant-slug>&t=<table>   (#cat-<category-id> optional)
   Flags: ?preview → skip the desktop gate
          ?source=local → read the dashboard's unpublished draft in this browser
   ========================================================== */
import { loadMenu, withResolvedMedia, supabaseEnabled, getSupabase } from './store.js';
import { parseQuery, mergeFilters, hasFilters, matchDish, scoreDish } from './search.js';
import { placeLabel as venuePlace, venueType, roomId } from './venue.js';

const params = new URLSearchParams(location.search);
// Each restaurant's menu lives at ?r=<slug>. Without one, show NomNom's own page (never someone's menu).
const slug = (params.get('r') || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
// A brand with several outlets has one link for Instagram, ?b=<brand>: guests choose the outlet (supabase/outlets.sql).
const brandSlug = slug ? '' : (params.get('b') || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
const tableNo = (params.get('t') || '').replace(/[^\w-]/g, '').slice(0, 12);
const ua = navigator.userAgent;
const openedIn = /Instagram/i.test(ua) ? 'instagram' : /FBAN|FBAV|FB_IAB|FBIOS/i.test(ua) ? 'facebook' : /WhatsApp/i.test(ua) ? 'whatsapp'
  : /instagram\./i.test(document.referrer) ? 'instagram' : /facebook\.|fb\.me/i.test(document.referrer) ? 'facebook' : /whatsapp\./i.test(document.referrer) ? 'whatsapp' : null;
// Where the guest is. A table/room card (has t) or the restaurant's main QR / plain menu link (?r=slug, which some
// restaurants have printed) is treated as being at the venue: table ordering works and a missing table is asked for.
// A shared link is not: one marked &s=link (the dashboard's "share link"), or one opened inside Instagram or Facebook
// (or WhatsApp's in-app browser). Those guests aren't asked for a table and can't place a table order (they can
// still order on WhatsApp if the restaurant takes WhatsApp orders).
const sharedLink = !tableNo && (params.get('s') === 'link' || Boolean(openedIn));
const fromQr = !sharedLink;
const source = params.get('source') === 'local' ? 'local' : undefined;

const conn = navigator.connection;
const prefersReduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const slowNetwork = Boolean(conn && (conn.saveData || /(^|-)2g$/.test(conn.effectiveType || '')));

const app = document.getElementById('app');
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const pref = {
  get(k) { try { return localStorage.getItem(`qrmenu:${k}`); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`qrmenu:${k}`, v); } catch { /* private mode */ } },
};

let data;
let menuSource = 'static'; // 'supabase' | 'local' | 'static' — ordering only works on a published (Supabase) menu
let fmtPrice = (n) => String(n); // prices are shown as plain numbers, without a currency symbol
const catById = new Map();
const groupById = new Map();

const state = {
  query: '',
  chips: new Set(), // popular | veg | drinks | food
  sheetFilters: {}, // from the filter sheet
  openCat: null, // the one category that is expanded (accordion)
  autoplay: pref.get('autoplay') == null ? !(prefersReduced || slowNetwork) : pref.get('autoplay') === '1',
  active: null,
  manual: null,
  userPaused: new WeakSet(),
  sheetOpen: false,
};
const failedVideos = new Set();

/* ---------- Icons ---------- */
const svg = (p) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const icons = {
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  chevron: svg('<path d="m6 9 6 6 6-6"/>'),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  dish: svg('<path d="M3 17h18M5 17a7 7 0 0 1 14 0M12 7V5M10 5h4"/>'),
  flame: svg('<path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-3.8 2.5-5 .3 1.6 1 2.6 2 3 0-3-1-5.5.5-8z" fill="currentColor" stroke="none"/>'),
  bolt: svg('<path d="M13 3 5 13h6l-1 8 8-10h-6z"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  sliders: svg('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  snow: svg('<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/>'),
  cup: svg('<path d="M5 9h11v5a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5zM16 10h1.5a2.5 2.5 0 0 1 0 5H16M8 3v3M12 3v3"/>'),
  bag: svg('<path d="M5 8h14l-1 12H6zM9 8V6a3 3 0 0 1 6 0v2"/>'),
  wifi: svg('<path d="M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1" fill="currentColor"/>'),
  check: svg('<path d="m5 12 5 5 9-10"/>'),
  bell: svg('<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0"/>'),
  receipt: svg('<path d="M6 3h12v18l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5L6 21zM9 8h6M9 12h6M9 16h4"/>'),
  glass: svg('<path d="M6 4h12l-1.5 16h-9zM6.6 10h10.8"/>'),
  cutlery: svg('<path d="M7 3v8a2 2 0 0 0 2 2v8M5 3v5M9 3v5M17 3c-2 2-2 6 0 8v10"/>'),
  copy: svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
  list: svg('<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" stroke-width="2.2"/>'),
  whatsapp: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.2.6.5-.1 1.5-.6 1.8-1.2.2-.6.2-1.1.1-1.2l-.5-.3z"/></svg>',
  star: svg('<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z" fill="currentColor" stroke="none"/>'),
};

/* ---------- Theme ---------- */
function normHex(hex) {
  let h = String(hex || '').trim().replace('#', '');
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return /^[0-9a-f]{6}$/i.test(h) ? `#${h}` : null;
}
function readableOn(hex) {
  const [r, g, b] = hex.slice(1).match(/.{2}/g).map((x) => {
    const c = parseInt(x, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.36 ? '#0b0b0b' : '#ffffff';
}
function applyTheme({ primary, secondary, background } = {}) {
  const root = document.documentElement.style;
  const p = normHex(primary) || '#d9a441';
  const s = normHex(secondary) || '#b2453a';
  root.setProperty('--primary', p);
  root.setProperty('--secondary', s);
  root.setProperty('--on-primary', readableOn(p));
  root.setProperty('--on-secondary', readableOn(s));
  applyBackground(normHex(background));
}

/* Page background chosen by the restaurant. Every surface, line and text colour is derived from it,
   with light text on a dark page and dark text on a light one. No background = the default cream. */
function applyBackground(bg) {
  const root = document.documentElement.style;
  const keys = ['--bg', '--surface', '--surface-2', '--surface-3', '--glass', '--line', '--line-strong', '--text', '--muted', '--faint', '--accent-ink', '--scrim'];
  if (!bg) {
    for (const k of keys) root.removeProperty(k);
    root.removeProperty('color-scheme');
    setBarColour('#fff6ed');
    return;
  }
  const dark = readableOn(bg) === '#ffffff';
  const ink = dark ? '#f6f1ea' : '#221c17';
  const mix = (a, pct, b) => `color-mix(in oklab, ${a} ${pct}%, ${b})`;
  root.setProperty('--bg', bg);
  root.setProperty('--surface', dark ? mix(bg, 88, '#ffffff') : mix(bg, 25, '#ffffff'));
  root.setProperty('--surface-2', mix(bg, 92, ink));
  root.setProperty('--surface-3', mix(bg, 85, ink));
  root.setProperty('--glass', `color-mix(in srgb, ${bg} 86%, transparent)`);
  root.setProperty('--line', `color-mix(in srgb, ${ink} ${dark ? 14 : 10}%, transparent)`);
  root.setProperty('--line-strong', `color-mix(in srgb, ${ink} ${dark ? 24 : 18}%, transparent)`);
  root.setProperty('--text', ink);
  root.setProperty('--muted', mix(ink, 78, bg)); // 78%: small grey text stays above 4.5:1 contrast on brand colours
  root.setProperty('--faint', mix(ink, 66, bg));
  root.setProperty('--accent-ink', dark ? 'color-mix(in oklab, var(--primary) 70%, #ffffff)' : 'color-mix(in oklab, var(--primary) 44%, #221c17)');
  root.setProperty('--scrim', dark ? 'rgba(0, 0, 0, 0.6)' : 'rgba(34, 24, 16, 0.42)');
  root.setProperty('color-scheme', dark ? 'dark' : 'light');
  setBarColour(bg);
}

/* The browser bar colour (theme-color) follows the menu's background, but only once the NomNom splash starts
   leaving; until then it stays cream so the restaurant's colour doesn't show round the splash's edges. */
let pendingBarColour = null;
function setBarColour(c) {
  const splash = document.getElementById('splash');
  if (splash && !splash.classList.contains('out')) { pendingBarColour = c; return; }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', c);
}

/* ---------- Boot ---------- */
/* "Brand × NomNom" opening (dashboard → Branding → Opening animation): the restaurant's logo joins NomNom's on the
   splash. index.html shows it at once on a repeat visit (the logo's address is remembered on the phone); on a first
   visit it slides in as soon as the menu and the logo have loaded. A missing or slow logo leaves the usual splash. */
const splashKey = `splash:${slug}`;
let splashBrandAt = 0; // when the brand's logo appeared, so the splash never leaves the moment it does
async function brandSplash() {
  const el = document.getElementById('splash');
  const logo = data.splashBrand && /^(https:|blob:)/.test(data.logo || '') ? data.logo : '';
  try { if (logo.startsWith('https:')) localStorage.setItem(splashKey, logo); else localStorage.removeItem(splashKey); } catch { /* private mode */ }
  if (!el || el.dataset.leaving) return;
  if (!logo) { window.nnSplashOff = true; window.nnSplashBrand?.(''); return; }
  const img = new Image();
  img.src = logo;
  const ready = await Promise.race([img.decode().then(() => true, () => false), new Promise((r) => { setTimeout(() => r(false), Math.max(900, 2300 - performance.now())); })]);
  if (!ready) { window.nnSplashBrand?.(''); return; }
  const was = el.classList.contains('brand');
  window.nnSplashBrand?.(logo, data.name);
  if (!was) splashBrandAt = performance.now();
}

// The NomNom splash (in index.html) stays up for at least 2.5 s from page start (the logo chews three times, then
// rests), then the logo shrinks away and the cream splash fades out to reveal the menu (~1 s).
const SPLASH_MIN = prefersReduced ? 700 : 2500;
function hideSplash() {
  const el = document.getElementById('splash');
  if (!el || el.dataset.leaving) return;
  el.dataset.leaving = '1';
  setTimeout(() => {
    el.classList.add('out');
    if (pendingBarColour) setBarColour(pendingBarColour);
    setTimeout(() => el.remove(), prefersReduced ? 400 : 1200);
  }, Math.max(0, SPLASH_MIN - performance.now(), splashBrandAt ? splashBrandAt + (prefersReduced ? 700 : 1500) - performance.now() : 0));
}

// A touch screen is never "desktop": tablets on the table show the menu itself, not the scan-with-your-phone page.
const isDesktop = () => matchMedia('(hover: hover) and (pointer: fine)').matches && innerWidth > 820 && !navigator.maxTouchPoints;

async function init() {
  if (brandSlug) { await renderBrand(); hideSplash(); return; }
  if (!slug) { renderLanding(); hideSplash(); return; }
  try {
    const loaded = await loadMenu(slug, source);
    menuSource = loaded.source;
    data = await withResolvedMedia(loaded.data);
  } catch (err) {
    app.innerHTML = err?.suspended
      ? `<div class="gate"><div class="gate-card"><h1>Menu unavailable</h1><p>This menu isn't available right now. Please ask a member of staff for the menu.</p></div></div>`
      : `<div class="gate"><div class="gate-card"><h1>Menu not found</h1><p>Please ask a member of staff for help, or scan the QR code on your table again.</p></div></div>`;
    hideSplash();
    return;
  }
  normalize();
  applyTheme(data.theme);
  document.title = `${data.name} · Menu`;
  // Search engines: a published menu also has its own page on heynomnom.in (site/tools/build-restaurants.mjs builds one
  // for every live menu with 5+ dishes, except test menus). Point to it, so the two don't compete in search results.
  const NO_SITE_PAGE = new Set(['demo', 'nomnom-test-cafe', 'zz-onboard-test', 'frootys']);
  const canonical = document.querySelector('link[rel="canonical"]');
  if (canonical && menuSource === 'supabase' && !NO_SITE_PAGE.has(slug) && (data.dishes || []).length >= 5) {
    canonical.href = `https://heynomnom.in/restaurants/${slug}/`;
  }
  try {
    fmtPrice = new Intl.NumberFormat(data.locale || 'en-IN', {
      maximumFractionDigits: 0,
    }).format;
  } catch { /* keep default */ }

  if (isDesktop() && !params.has('preview')) renderGate();
  else { renderMenu(); scheduleNotice(); }
  logVisit();
  await brandSplash().catch(() => {});
  hideSplash();
}

/* Count this visit for the restaurant's scan numbers (needs scans-and-stats.sql). Once per phone per 30 minutes;
   owner previews aren't counted. Never blocks the menu. */
async function logVisit() {
  if (menuSource !== 'supabase' || !supabaseEnabled() || params.has('preview') || params.has('source')) return;
  const key = `visit:${slug}`;
  try {
    const last = Number(sessionStorage.getItem(key) || pref.get(key) || 0);
    if (Date.now() - last < 30 * 60e3) return;
    sessionStorage.setItem(key, String(Date.now())); pref.set(key, String(Date.now()));
  } catch { /* count it */ }
  try {
    const sb = await getSupabase();
    await sb.rpc('log_visit', { p_slug: slug, p_kind: fromQr ? 'qr' : 'link', p_place: tableNo || null, p_app: fromQr ? null : openedIn });
  } catch { /* not counted */ }
}

/* ---------- Opening notice (owner switches it on: timings, "busy", "closed") ----------
   Shown once per visit, after the splash. "Pause ordering" hides Add buttons while it's on. */
const NOTICE_KINDS = {
  info: { icon: '📣', title: 'A note from us' },
  busy: { icon: '⏳', title: 'We’re very busy right now' },
  closed: { icon: '🌙', title: 'We’re closed right now' },
};
const noticeOn = () => Boolean(data?.notice?.enabled && (data.notice.title || data.notice.message || data.notice.timings || data.notice.kind !== 'info'));
const ordersPaused = () => noticeOn() && Boolean(data.notice.pauseOrders);
function scheduleNotice() {
  if (!noticeOn()) return;
  const n = data.notice;
  const sig = JSON.stringify([n.kind, n.title, n.message, n.timings, n.pauseOrders]);
  try { if (sessionStorage.getItem(`notice:${slug}`) === sig) return; sessionStorage.setItem(`notice:${slug}`, sig); } catch { /* show anyway */ }
  setTimeout(openNotice, Math.max(300, SPLASH_MIN + (prefersReduced ? 300 : 1100) - performance.now()));
}
function openNotice() {
  if (!noticeOn() || $('.notice-overlay')) return;
  const n = data.notice;
  const k = NOTICE_KINDS[n.kind] || NOTICE_KINDS.info;
  const lines = String(n.timings || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const wrap = document.createElement('div');
  wrap.className = `notice-overlay kind-${esc(n.kind || 'info')}`;
  wrap.innerHTML = `
    <div class="notice-card" role="dialog" aria-modal="true" aria-labelledby="notice-title">
      <div class="notice-icon" aria-hidden="true">${k.icon}</div>
      <h2 id="notice-title">${esc(n.title || k.title)}</h2>
      ${n.message ? `<p class="notice-msg">${esc(n.message)}</p>` : ''}
      ${lines.length ? `<div class="notice-times"><p class="eyebrow">Timings</p>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}</div>` : ''}
      ${n.pauseOrders ? '<p class="notice-paused">Ordering from the menu is paused for now. You can still browse everything.</p>' : ''}
      <button type="button" class="btn notice-ok">${n.kind === 'closed' ? 'Browse the menu' : 'View the menu'}</button>
    </div>`;
  document.body.append(wrap);
  document.documentElement.classList.add('lock');
  requestAnimationFrame(() => wrap.classList.add('in'));
  const close = () => {
    wrap.classList.remove('in');
    document.documentElement.classList.remove('lock');
    removeEventListener('keydown', onKey);
    setTimeout(() => wrap.remove(), 300);
    setTimeout(pickActive, 60);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  addEventListener('keydown', onKey);
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('.notice-ok')) close(); });
  $('.notice-ok', wrap).focus({ preventScroll: true });
}

function normalize() {
  data.groups ||= [{ id: 'drinks', label: 'Drinks' }, { id: 'food', label: 'Food' }];
  data.sections ||= [];
  data.dishes ||= [];
  data.groups.forEach((g) => groupById.set(g.id, g));
  data.categories = data.sections.filter((s) => s.type === 'category');
  data.rails = data.sections.filter((s) => s.type === 'tag');
  data.categories.forEach((c) => catById.set(c.match, c));
  for (const d of data.dishes) {
    d.diet ||= {};
    if (d.diet.veg == null) d.diet.veg = !d.diet.egg; // an item without a veg/non-veg mark counts as veg
    d.badges ||= [];
    d.tags ||= [];
  }
}

const ctx = {
  groupOf: (d) => catById.get(d.category)?.group,
  categoryLabel: (d) => catById.get(d.category)?.label || '',
  groupLabel: (d) => groupById.get(catById.get(d.category)?.group)?.label || '',
};
const label = (s) => String(s.label || '').replaceAll('{name}', data.name);
const byId = (id) => data.dishes.find((d) => d.id === id);
const soldOut = (d) => d.available === false;

/* ---------- Desktop gate: the product is phone-only ---------- */
function renderGate() {
  const url = new URL(location.href);
  url.searchParams.delete('preview');
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&margin=0&data=${encodeURIComponent(url.href)}`;
  app.innerHTML = `
    <div class="gate"><div class="gate-card">
      ${logoHtml()}
      <h1>${esc(data.name)}</h1>
      <p>This menu is made for your phone. Scan the code with your camera to open it.</p>
      <div class="qr"><img src="${qr}" alt="QR code for this menu" width="200" height="200"></div>
      <small>Videos, dish stories and search work best on mobile.</small>
      <button class="btn" id="preview">Preview on this screen ${icons.arrow}</button>
    </div></div>`;
  $('#preview').onclick = () => {
    document.body.classList.add('framed');
    renderMenu();
  };
}

/* ---------- menu.heynomnom.in with no restaurant: NomNom's own page ---------- */
const NOMNOM_EMAIL = 'contact@heynomnom.in';
// Links from a menu to NomNom's website, tagged so heynomnom.in can tell visits from menus apart.
const nomnomSite = (spot) => `https://heynomnom.in/?utm_source=menu&utm_medium=referral&utm_content=${spot}&utm_campaign=${encodeURIComponent(slug || 'menu')}`;
/* The brand link: a plain list of the brand's live outlets. One outlet → straight to its menu. */
async function renderBrand() {
  const unavailable = () => {
    app.innerHTML = `<div class="gate"><div class="gate-card"><h1>Menu not found</h1><p>Please ask a member of staff for help, or scan the QR code on your table.</p></div></div>`;
  };
  if (!supabaseEnabled()) return unavailable();
  let b = null;
  try {
    const sb = await getSupabase();
    b = (await sb.rpc('brand_outlets', { p_brand: brandSlug })).data;
    sb.rpc('log_brand_visit', { p_brand: brandSlug, p_app: openedIn }).then(() => {}, () => {});
  } catch { /* shown as not found */ }
  if (!b) return unavailable();
  // Guests from the brand link aren't at a table: keep the share-link mode on the outlet's menu.
  const to = (o) => `?r=${encodeURIComponent(o.slug)}&s=link`;
  if (b.outlets.length === 1) { location.replace(to(b.outlets[0])); return; }
  applyTheme(b.theme || {});
  document.title = `${b.name} · Choose an outlet`;
  const logo = /^https:\/\//.test(b.logo || '') ? b.logo : '';
  app.innerHTML = `
    <div class="gate brand-pick"><div class="gate-card">
      ${logo ? `<img class="bp-logo" src="${esc(logo)}" alt="" width="72" height="72">` : ''}
      <h1>${esc(b.name)}</h1>
      ${b.outlets.length ? `<p>Which outlet's menu would you like to see?</p>
      <ul class="bp-list">${b.outlets.map((o) => `<li><a class="bp-out" href="${esc(to(o))}"><b>${esc(o.label || o.name)}</b>${icons.arrow}</a></li>`).join('')}</ul>`
      : '<p>The menu isn\'t available right now. Please ask a member of staff.</p>'}
    </div></div>`;
}

function renderLanding() {
  document.title = 'NomNom · Video menus for restaurants';
  app.innerHTML = `
    <div class="gate landing"><div class="gate-card">
      <img class="land-logo" src="assets/brand/nomnom-logo-t.webp" alt="NomNom" width="128" height="76">
      <h1>Menus guests actually want to read</h1>
      <p>NomNom turns your menu into a QR video menu: short clips of every dish, stories, search and table ordering. Guests just scan, no app.</p>
      <p class="land-note">Looking for a restaurant’s menu? Scan the QR code on your table.</p>
      <form class="land-form" id="land-form" novalidate>
        <h2>Get a video menu for your restaurant</h2>
        <label>Your name<input name="name" autocomplete="name" required></label>
        <label>Restaurant or café<input name="restaurant" autocomplete="organization" required></label>
        <label>City<input name="city" autocomplete="address-level2"></label>
        <label>Phone or email<input name="contact" autocomplete="tel" required></label>
        <p class="land-err" id="land-err" role="alert" hidden>Please fill in your name, restaurant and a phone number or email.</p>
        <button class="btn" type="submit">Send to NomNom ${icons.arrow}</button>
        <small>Opens your email app with the details filled in. Or write to <a href="mailto:${NOMNOM_EMAIL}">${NOMNOM_EMAIL}</a>.</small>
      </form>
      <p class="land-links"><a href="?r=pink-apron">See a sample menu</a> · <a href="https://heynomnom.in" rel="noopener">heynomnom.in</a> · <a href="https://heynomnom.in/terms/">Terms</a> · <a href="https://heynomnom.in/privacy/">Privacy</a></p>
    </div></div>`;
  $('#land-form').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const v = (k) => f[k].value.trim();
    if (!v('name') || !v('restaurant') || !v('contact')) { $('#land-err').hidden = false; return; }
    $('#land-err').hidden = true;
    const body = `Hi NomNom,\n\nI'd like a video menu for my restaurant.\n\nName: ${v('name')}\nRestaurant: ${v('restaurant')}\nCity: ${v('city') || '-'}\nContact: ${v('contact')}\n`;
    location.href = `mailto:${NOMNOM_EMAIL}?subject=${encodeURIComponent(`Video menu for ${v('restaurant')}`)}&body=${encodeURIComponent(body)}`;
  };
}

function logoHtml() {
  return data.logo
    ? `<img class="logo" src="${esc(data.logo)}" alt="${esc(data.name)} logo">`
    : `<div class="logo monogram" aria-hidden="true">${esc(data.name.trim()[0] || '•')}</div>`;
}

/* ---------- Reviews & Instagram ---------- */
function safeGoogle(v) {
  try {
    const u = new URL(v);
    const host = u.hostname.replace(/^www\./, '');
    const ok = u.protocol === 'https:' && (['g.page', 'maps.app.goo.gl', 'goo.gl', 'search.google.com', 'maps.google.com'].includes(host) || /^google\.[a-z.]+$/.test(host));
    return ok ? u.href : '';
  } catch { return ''; }
}
function safeInstagram(v) {
  const handle = String(v || '').trim().match(/^@?([A-Za-z0-9._]{1,30})$/); // older menus saved just the handle
  if (handle) return `https://www.instagram.com/${handle[1]}/`;
  try {
    const u = new URL(v);
    const name = u.pathname.split('/').filter(Boolean)[0] || '';
    return u.protocol === 'https:' && /(^|\.)instagram\.com$/.test(u.hostname) && /^[A-Za-z0-9._]{1,30}$/.test(name) ? `https://www.instagram.com/${name}/` : '';
  } catch { return ''; }
}
function socialHtml() {
  // Each button shows only when the owner has added that link (dashboard → Branding); with neither, no section at all.
  const g = safeGoogle(data.links?.google);
  const ig = safeInstagram(data.links?.instagram);
  if (!g && !ig) return '';
  const handle = ig ? `@${ig.split('/')[3]}` : '';
  return `
    <section class="social" aria-labelledby="social-title">
      <h2 id="social-title">Liked what you ate?</h2>
      <p>${g && ig ? `Tell people about ${esc(data.name)}, or see what’s new before your next visit.` : g ? `Tell people about ${esc(data.name)}.` : 'See what’s new before your next visit.'}</p>
      <div class="social-actions">
        ${g ? `<a class="social-btn" href="${esc(g)}" target="_blank" rel="noopener noreferrer"><img src="assets/icons/google-icon.svg" alt="" width="24" height="24"><span><b>Review us on Google</b><small>Takes a minute</small></span>${icons.arrow}</a>` : ''}
        ${ig ? `<a class="social-btn" href="${esc(ig)}" target="_blank" rel="noopener noreferrer"><img src="assets/icons/instagram-icon.svg" alt="" width="24" height="24"><span><b>Follow on Instagram</b><small>${esc(handle)}</small></span>${icons.arrow}</a>` : ''}
      </div>
    </section>`;
}

/* ---------- Shell ---------- */
const QUICK = [
  { id: 'popular', label: 'Popular', icon: icons.star },
  { id: 'veg', label: 'Veg', icon: '<span class="vnv veg" aria-hidden="true"></span>' },
  { id: 'nonveg', label: 'Non-veg', icon: '<span class="vnv nonveg" aria-hidden="true"></span>' },
  { id: 'drinks', label: 'Drinks' },
  { id: 'food', label: 'Food' },
];
// Chips that can't be on together: picking one switches the others off.
const CHIP_CLASH = {
  veg: ['nonveg', 'drinks'], // Veg means vegetarian food
  nonveg: ['veg', 'drinks'],
  drinks: ['food', 'veg', 'nonveg'],
  food: ['drinks'],
};

/* Only show a quick filter when it actually narrows this menu: no Drinks chip for a bakery with no drinks, no
   Food chip for a juice bar, no Veg chip on an all-veg menu, no Non-veg chip without non-veg items. */
function quickChips() {
  const all = data.dishes;
  const count = (f) => all.filter((d) => matchDish(d, f, ctx)).length;
  const drinks = count({ group: 'drinks' });
  const food = count({ group: 'food' });
  const vegFood = count({ veg: true, group: 'food' });
  const nonveg = count({ nonveg: true });
  const show = {
    popular: count({ popular: true }) > 0,
    veg: vegFood > 0 && vegFood < food,
    nonveg: nonveg > 0,
    drinks: drinks > 0 && food > 0,
    food: drinks > 0 && food > 0,
  };
  return QUICK.filter((c) => show[c.id]);
}

function renderMenu() {
  app.innerHTML = `
    <header class="masthead${data.cover ? ' has-cover' : ''}">
      ${data.cover ? `<div class="mast-cover"><img src="${esc(sizedImage(data.cover, 1040))}" alt="" fetchpriority="high" decoding="async"></div>` : ''}
      <div class="mast-top">
        ${logoHtml()}
        <div class="mast-chips">
          ${data.wifi?.ssid ? `<button type="button" class="table-chip" id="wifi-chip" aria-haspopup="dialog">${icons.wifi}Wi-Fi</button>` : ''}
          ${!tableNo && scanToOrder() ? `<span class="table-chip quiet">${icons.dish}Scan the QR at your ${venueType(data) === 'hotel' ? 'room' : venueType(data) === 'hotel_restaurant' ? 'table or room' : 'table'} to order</span>` : ''}
          ${tableNo ? serviceOn() ? `<button type="button" class="table-chip" id="service-chip" aria-haspopup="dialog">${icons.bell}${esc(placeLabel(tableNo))} · Service</button>` : `<span class="table-chip">${icons.dish}${esc(placeLabel(tableNo))}</span>` : ''}
        </div>
      </div>
      <h1 class="mast-name">${esc(data.name)}</h1>
      ${data.tagline ? `<p class="mast-tag">${esc(data.tagline)}</p>` : ''}
    </header>
    <section class="hero" id="hero" aria-label="Spotlight"></section>
    <div class="toolbar">
      <form class="search" role="search" onsubmit="return false">
        ${icons.search}
        <input id="q" type="search" inputmode="search" enterkeyhint="search" autocomplete="off"
          placeholder="Search · try “cold, no coffee”" aria-label="Search the menu">
        <button type="button" class="search-clear" aria-label="Clear search" hidden>${icons.close}</button>
        <button type="button" class="filter-btn" id="open-filters" aria-haspopup="dialog" aria-label="Filters">${icons.sliders}<span class="chip-count" hidden></span></button>
      </form>
      <div class="chips" role="group" aria-label="Quick filters">
        ${quickChips().map((c) => `<button type="button" class="chip" data-chip="${c.id}" aria-pressed="false">${c.icon || ''}${c.label}</button>`).join('')}
      </div>
    </div>
    <main id="feed" class="feed" aria-live="polite"></main>
    <button type="button" class="menu-fab" id="menu-fab" aria-haspopup="dialog" hidden>${icons.list}<span>Menu</span></button>
    ${serviceOn() ? `<button type="button" class="service-fab" id="service-fab" aria-haspopup="dialog" aria-label="Call staff to table ${esc(tableNo)}">${icons.bell}</button>` : ''}
    <div class="cartbar" id="cartbar" hidden><button type="button" id="open-cart" aria-haspopup="dialog"></button></div>
    <footer class="foot">
      ${socialHtml()}
      ${data.footerNote ? `<p class="foot-note">${esc(data.footerNote)}</p>` : ''}
      <p class="foot-disclaimer">Prices, photos, videos and dish details are added by ${esc(data.name || 'the restaurant')} and may change. Prices may not include taxes or charges, and dishes can look different. For allergens or dietary needs, please ask the staff. NomNom provides the menu software and isn't responsible for this content.</p>
      <a class="made-by" href="${nomnomSite('footer_logo')}" target="_blank" rel="noopener"><span>Menu by</span><img src="assets/brand/nomnom-logo-t.webp" alt="NomNom" width="64" height="38"></a>
      <a class="nn-site" href="${nomnomSite('footer_link')}" target="_blank" rel="noopener">Want a menu like this? <b>heynomnom.in</b> ${icons.arrow}</a>
      <p class="foot-legal"><a href="https://heynomnom.in/terms/" target="_blank" rel="noopener">Terms</a><a href="https://heynomnom.in/privacy/" target="_blank" rel="noopener">Privacy</a></p>
    </footer>
    <div class="sheet" id="sheet" aria-hidden="true" inert>
      <div class="sheet-backdrop" data-close></div>
      <div class="sheet-panel" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
        <div class="sheet-grab"><span></span></div>
        <button class="sheet-close glass" data-close aria-label="Close">${icons.close}</button>
        <div class="sheet-scroll"></div>
      </div>
    </div>`;

  const q = $('#q');
  const clear = $('.search-clear');
  let t;
  q.addEventListener('input', () => {
    clear.hidden = !q.value;
    clearTimeout(t);
    t = setTimeout(() => { state.query = q.value; renderFeed(true); }, 180);
  });
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') q.blur(); });
  clear.onclick = () => { q.value = ''; clear.hidden = true; state.query = ''; renderFeed(true); q.focus(); };

  $('.chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (!chip) return;
    const id = chip.dataset.chip;
    if (state.chips.has(id)) state.chips.delete(id);
    else {
      state.chips.add(id);
      for (const other of CHIP_CLASH[id] || []) state.chips.delete(other);
    }
    syncChips();
    renderFeed(true);
  });
  $('#open-filters').onclick = openFilters;
  $('#menu-fab').onclick = openCategories;
  $('#service-chip')?.addEventListener('click', openService);
  $('#service-fab')?.addEventListener('click', openService);
  $('#open-cart').onclick = () => (ordersPaused() ? openNotice() : cartCount() ? openCart() : openOrderStatus());
  $('#wifi-chip')?.addEventListener('click', openWifi);
  loadCart();
  syncCartBar();
  const toolbar = $('.toolbar');
  new ResizeObserver(() => document.documentElement.style.setProperty('--toolbar-h', `${toolbar.offsetHeight}px`)).observe(toolbar);
  addEventListener('scroll', onScrollFab, { passive: true });

  $('#feed').addEventListener('click', onFeedClick);
  $('#hero').addEventListener('click', onFeedClick);
  bindSheet();
  addEventListener('hashchange', () => jumpToCategory(location.hash.slice(1)));

  renderFeed();
  if (location.hash.startsWith('#cat-')) jumpToCategory(location.hash.slice(1), false);
}

function syncChips() {
  $$('[data-chip]').forEach((c) => c.setAttribute('aria-pressed', state.chips.has(c.dataset.chip)));
  const n = Object.values(state.sheetFilters).filter((v) => v !== undefined && v !== null && v !== false).length;
  const badge = $('.chip-count');
  badge.hidden = !n;
  badge.textContent = n;
  $('#open-filters').setAttribute('aria-label', n ? `Filters, ${n} active` : 'Filters');
  $('#open-filters').classList.toggle('on', n > 0);
}

function currentFilters() {
  const parsed = parseQuery(state.query);
  const chipF = {};
  if (state.chips.has('popular')) chipF.popular = true;
  if (state.chips.has('veg')) { chipF.veg = true; chipF.group = 'food'; }
  if (state.chips.has('nonveg')) chipF.nonveg = true;
  if (state.chips.has('drinks')) chipF.group = 'drinks';
  if (state.chips.has('food')) chipF.group = 'food';
  return { parsed, filters: mergeFilters(chipF, state.sheetFilters, parsed.filters) };
}

/* ---------- Feed ---------- */
function renderFeed(resetScroll = false) {
  const feed = $('#feed');
  const { parsed, filters } = currentFilters();
  resetVideos();
  const browsing = !hasFilters(filters, parsed.terms);
  if (browsing) renderBrowse(feed);
  else renderResults(feed, parsed, filters);
  renderHero(browsing);
  observeVideos(feed);
  observeVideos($('#hero'));
  bindRails(feed);
  onScrollFab();
  if (resetScroll) {
    const top = $('.toolbar').offsetTop;
    if (scrollY > top) scrollTo({ top, behavior: 'auto' });
  }
}

function renderBrowse(feed) {
  const rails = data.rails.map(railHtml).join('');
  const cats = data.categories.filter((c) => countIn(c));
  const groups = data.groups
    .map((g) => {
      const gc = cats.filter((c) => c.group === g.id);
      if (!gc.length) return '';
      return `<section class="group" aria-labelledby="g-${esc(g.id)}">
        <h3 class="group-title" id="g-${esc(g.id)}">${esc(g.label)}</h3>
        ${gc.map(categoryBlock).join('')}
      </section>`;
    })
    .join('');
  const items = cats.reduce((n, c) => n + countIn(c), 0);
  const menu = `
    <section class="menu-sec" id="menu-start" aria-labelledby="menu-title">
      <div class="sec-head">
        <h2 id="menu-title">The full menu</h2>
        <p class="sec-meta">${items} items · ${cats.length} sections</p>
      </div>
      ${groups}
    </section>`;
  feed.innerHTML = rails + bestSellersHtml() + menu;
}

function railList(s) {
  let list = data.dishes.filter((d) => d.tags.includes(s.match));
  if (s.order?.length) {
    const rank = (d) => { const i = s.order.indexOf(d.id); return i < 0 ? 1e9 : i; };
    list = list.sort((a, b) => rank(a) - rank(b));
  }
  return list;
}

/* Featured lists: a row of tall cards you swipe through. The card in view plays its clip;
   the counter and the track under the row follow your thumb. */
function railHtml(s) {
  const list = railList(s);
  if (!list.length) return '';
  return `
    <section class="rail-sec" aria-labelledby="rail-${esc(s.id)}">
      <div class="sec-head">
        <div>
          ${s.eyebrow ? `<p class="eyebrow">${esc(s.eyebrow)}</p>` : ''}
          <h2 id="rail-${esc(s.id)}">${esc(label(s))}</h2>
        </div>
        ${list.length > 1 ? `<p class="rail-count" aria-hidden="true"><b>1</b> / ${list.length}</p>` : ''}
      </div>
      <div class="rail" data-rail>${list.map((d, i) => featureCard(d, i)).join('')}</div>
      ${list.length > 1 ? `<div class="rail-track" aria-hidden="true"><span style="width:${(100 / list.length).toFixed(2)}%"></span></div>` : ''}
    </section>`;
}

function bindRails(root) {
  for (const rail of $$('[data-rail]', root)) {
    if (rail.dataset.bound) continue;
    rail.dataset.bound = '1';
    const sec = rail.closest('.rail-sec');
    const count = $('.rail-count b', sec);
    const thumb = $('.rail-track span', sec);
    const cards = [...rail.children];
    const n = cards.length;
    // Cover flow: each card's distance from the rail's centre (in card widths) sets its scale and dim.
    const paint = () => {
      const box = rail.getBoundingClientRect();
      const mid = box.left + box.width / 2;
      let best = 0;
      let bestD = Infinity;
      cards.forEach((c, i) => {
        const r = c.getBoundingClientRect(); // scaling keeps the centre, so the centre is exact
        const d = (r.left + r.width / 2 - mid) / (c.offsetWidth || 1);
        const a = Math.min(Math.abs(d), 1);
        c.style.setProperty('--s', (1 - a * 0.13).toFixed(3));
        c.style.setProperty('--o', (1 - a * 0.4).toFixed(3));
        if (Math.abs(d) < bestD) { bestD = Math.abs(d); best = i; }
      });
      cards.forEach((c, i) => c.classList.toggle('is-center', i === best));
      if (thumb) thumb.style.transform = `translateX(${(best * 100).toFixed(1)}%)`;
      if (count) count.textContent = best + 1;
    };
    let tick = false;
    rail.addEventListener('scroll', () => {
      if (tick) return;
      tick = true;
      requestAnimationFrame(() => { tick = false; paint(); });
    }, { passive: true });
    paint();
    addEventListener('resize', paint, { passive: true });
  }
}

/* Best sellers: the dishes the owner marks Bestseller, topped up from the featured list, as a numbered top 5. */
function bestSellers() {
  if (data.showBestSellers === false) return []; // the owner switched the section off in Branding
  const marked = data.dishes.filter((d) => !soldOut(d) && (d.badges.includes('bestseller') || d.tags.includes('bestseller')));
  if (!marked.length) return [];
  const out = [...marked];
  for (const r of data.rails) for (const d of railList(r)) if (out.length < 5 && !soldOut(d) && !out.includes(d)) out.push(d);
  return out.slice(0, 5);
}

function bestSellersHtml() {
  const list = bestSellers();
  if (list.length < 3) return '';
  return `
    <section class="top-sec" aria-labelledby="top-title">
      <div class="sec-head">
        <div><p class="eyebrow">Top ${list.length}</p><h2 id="top-title">Best sellers</h2></div>
      </div>
      <ol class="top-list">${list.map((d, i) => `
        <li class="top-li${hasVideo(d) ? ' has-clip' : ''}" data-id="${esc(d.id)}">
          <span class="top-n" aria-hidden="true">${i + 1}</span>
          ${mediaHtml(d, 'top-media')}
          <span class="top-text">
            <span class="top-name">${vegMark(d)}<button type="button" class="name-btn">${esc(d.name)}</button></span>
            <span class="top-meta"><span class="price">${esc(priceText(d))}</span>${esc(ctx.categoryLabel(d))}</span>
          </span>
          ${addControl(d) || `<span class="top-go" aria-hidden="true">${icons.arrow}</span>`}
        </li>`).join('')}
      </ol>
    </section>`;
}

const dishesIn = (c) => data.dishes.filter((d) => d.category === c.match);

const countIn = (c) => dishesIn(c).length;

// Accordion: categories are collapsed headings and only one is open at a time. The open one's heading
// sticks under the search bar while you scroll through its items.
function categoryBlock(c) {
  const list = dishesIn(c);
  const open = state.openCat === c.id;
  const clips = list.filter(hasVideo).length;
  const peek = list.filter((d) => d.thumb || d.image).slice(0, 3)
    .map((d) => `<img src="${esc(d.thumb || sizedImage(d.image, 160))}" alt="" loading="lazy" decoding="async" style="object-position:${esc(d.focus || '50% 50%')}">`).join('');
  return `
    <section class="cat${open ? ' open' : ''}" id="cat-${esc(c.id)}">
      <h3 class="cat-h">
        <button type="button" class="cat-head" data-cat="${esc(c.id)}" aria-expanded="${open}" aria-controls="body-${esc(c.id)}">
          <span class="cat-name">
            <span class="cat-title">${esc(label(c))}</span>
            <span class="cat-meta">${list.length} ${list.length === 1 ? 'item' : 'items'}${clips ? ` · <span class="cat-clips">${clips} on video</span>` : ''}${c.eyebrow ? ` · ${esc(c.eyebrow)}` : ''}</span>
          </span>
          ${peek ? `<span class="cat-peek" aria-hidden="true">${peek}</span>` : ''}
          <span class="chev">${icons.chevron}</span>
        </button>
      </h3>
      <div class="cat-body" id="body-${esc(c.id)}" ${open ? '' : 'hidden'}>${open ? listHtml(byMedia(list)) : ''}</div>
    </section>`;
}

/* Accordion animation: the body slides open/closed (height + fade) and the chevron turns.
   A category closing ABOVE the one you tapped collapses instantly and the page is shifted to match, so the
   heading under your finger doesn't jump; one closing below it slides shut. Reduced motion: no animation. */
const ACC_MS = prefersReduced ? 0 : 300;
const ACC_EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const toolbarHeight = () => $('.toolbar')?.offsetHeight || 0;

function slide(body, from, to, done) {
  body.getAnimations().forEach((a) => a.cancel());
  if (!ACC_MS) return done?.();
  body.style.overflow = 'hidden';
  const anim = body.animate(
    [{ height: `${from}px`, opacity: from ? 1 : 0 }, { height: `${to}px`, opacity: to ? 1 : 0 }],
    { duration: ACC_MS, easing: ACC_EASE },
  );
  anim.onfinish = () => { body.style.overflow = ''; done?.(); };
}

function collapse(block, animate) {
  block.classList.remove('open');
  $('.cat-head', block).setAttribute('aria-expanded', 'false');
  const body = $('.cat-body', block);
  $$('video', body).forEach((v) => v.pause());
  const finish = () => { body.hidden = true; body.innerHTML = ''; };
  if (animate) slide(body, body.offsetHeight, 0, finish);
  else { body.getAnimations().forEach((a) => a.cancel()); finish(); }
}

function expand(block, c) {
  block.classList.add('open');
  $('.cat-head', block).setAttribute('aria-expanded', 'true');
  const body = $('.cat-body', block);
  body.innerHTML = listHtml(byMedia(dishesIn(c)));
  body.hidden = false;
  observeVideos(body);
  slide(body, 0, Math.min(body.scrollHeight, innerHeight * 1.5));
}

function toggleCategory(id, force) {
  const block = $(`#cat-${CSS.escape(id)}`);
  if (!block) return;
  const open = force ?? state.openCat !== id;
  const tb = toolbarHeight();

  // Closing the open category by tapping its own heading.
  if (!open) {
    const stuck = block.getBoundingClientRect().top < tb; // heading is pinned: content above the fold
    collapse(block, !stuck);
    if (stuck) scrollTo({ top: scrollY + block.getBoundingClientRect().top - tb, behavior: 'auto' });
    state.openCat = null;
    return pickActive();
  }

  // Opening: close the other one first (only one open at a time).
  const before = block.getBoundingClientRect().top;
  for (const other of $$('.cat.open')) {
    if (other === block) continue;
    const isAbove = other.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING;
    collapse(other, !isAbove);
    if (isAbove) scrollTo({ top: scrollY + block.getBoundingClientRect().top - before, behavior: 'auto' });
  }
  state.openCat = id;
  if (!block.classList.contains('open')) expand(block, data.categories.find((x) => x.id === id));
  // Bring the heading near the top if it's hidden under the toolbar or low on the screen.
  const top = block.getBoundingClientRect().top;
  if (top < tb || top > innerHeight * 0.55) scrollTo({ top: scrollY + top - tb, behavior: prefersReduced ? 'auto' : 'smooth' });
  pickActive();
}

function jumpToCategory(hashId, smooth = true) {
  if (!hashId?.startsWith('cat-')) return;
  const id = hashId.slice(4);
  if (!$(`#cat-${CSS.escape(id)}`)) clearAll(); // in results mode: go back to browsing first
  toggleCategory(id, true);
  const block = $(`#cat-${CSS.escape(id)}`);
  if (block) scrollTo({ top: scrollY + block.getBoundingClientRect().top - toolbarHeight(), behavior: smooth && !prefersReduced ? 'smooth' : 'auto' });
}

/* Floating "Menu" button: appears once you scroll past the category overview, opens a category list. */
let fabTick = false;
function onScrollFab() {
  if (fabTick) return;
  fabTick = true;
  requestAnimationFrame(() => {
    fabTick = false;
    const fab = $('#menu-fab');
    const ms = $('#menu-start');
    // Hidden again near the bottom so it never covers the reviews or the NomNom credit.
    const foot = $('.foot');
    const atFoot = foot && foot.getBoundingClientRect().top < innerHeight - 40;
    const show = Boolean(ms) && ms.getBoundingClientRect().top < 0 && !atFoot && !state.sheetOpen;
    fab.hidden = !ms;
    fab.classList.toggle('show', show);
  });
}

function openCategories() {
  const toolbarH = $('.toolbar').offsetHeight;
  let current = null;
  const openEl = $('.cat.open');
  if (openEl && openEl.getBoundingClientRect().top <= toolbarH + 2) current = openEl.id;
  const html = data.groups.map((g) => {
    const cats = data.categories.filter((c) => c.group === g.id && countIn(c));
    if (!cats.length) return '';
    return `<h3 class="catlist-group">${esc(g.label)}</h3>
      <ul class="catlist">${cats.map((c) => `<li><button type="button" data-goto="cat-${esc(c.id)}"${current === `cat-${c.id}` ? ' aria-current="true"' : ''}>
        <span>${esc(label(c))}</span><small>${countIn(c)}</small></button></li>`).join('')}</ul>`;
  }).join('');
  openSheet(`<div class="sheet-body catsheet"><h2 id="sheet-title">Menu</h2>${html}</div>`, { kind: 'cats' });
}

function renderResults(feed, parsed, filters) {
  // A query that literally matches a dish name ("cold brew", "iced latte") outranks everything.
  const rawQ = state.query.trim().toLowerCase();
  const exact = (d) => (rawQ.length > 2 && d.name.toLowerCase().includes(rawQ) ? 100 : 0);
  let list = data.dishes
    .filter((d) => matchDish(d, filters, ctx) || exact(d))
    .map((d) => ({ d, s: scoreDish(d, parsed.terms, ctx) + exact(d) }))
    .filter((x) => x.s > 0);
  let isLoose = false;
  if (!list.length && parsed.terms.length > 1) {
    // Nothing matched every word — fall back to any word.
    list = data.dishes
      .filter((d) => matchDish(d, filters, ctx))
      .map((d) => ({ d, s: scoreDish(d, parsed.terms, ctx, true) }))
      .filter((x) => x.s > 0);
    isLoose = list.length > 0;
  }
  const order = new Map(data.categories.map((c, i) => [c.match, i]));
  list.sort((a, b) => soldOut(a.d) - soldOut(b.d) || (parsed.terms.length ? b.s - a.s : 0) || order.get(a.d.category) - order.get(b.d.category));

  const SHEET_LABELS = { veg: 'Veg', vegan: 'Vegan', noEgg: 'No egg', nonveg: 'Non-veg', noDairy: 'No dairy', noGluten: 'No gluten',
    noNuts: 'No nuts', noCoffee: 'No coffee', quick: 'Ready in ≤10 min', notSpicy: 'Not spicy', spicy: 'Spicy', light: 'Light' };
  const understood = [...parsed.labels];
  const chipLabels = { popular: 'Popular', veg: 'Veg', nonveg: 'Non-veg', drinks: 'Drinks', food: 'Food' };
  for (const c of state.chips) if (!understood.includes(chipLabels[c])) understood.push(chipLabels[c]);
  for (const [k, v] of Object.entries(state.sheetFilters)) {
    if (!v) continue;
    const l = k === 'temp' ? (v === 'cold' ? 'Cold' : 'Hot') : k === 'maxPrice' ? `Under ${fmtPrice(v)}` : SHEET_LABELS[k];
    if (l && !understood.includes(l)) understood.push(l);
  }
  if (parsed.terms.length) understood.unshift(`“${parsed.terms.join(' ')}”`);
  const summary = `
    <div class="results-head">
      <p class="results-count"><strong>${list.length}</strong> ${list.length === 1 ? 'match' : 'matches'}${isLoose ? ' (closest)' : ''}</p>
      ${understood.length ? `<p class="understood">Showing: ${understood.map((l) => `<span>${esc(l)}</span>`).join('')}</p>` : ''}
      <button type="button" class="link-btn" data-clear>Clear all</button>
    </div>`;

  if (!list.length) {
    feed.innerHTML = `${summary}
      <div class="empty">
        <p>Nothing matches that just yet.</p>
        <p class="empty-sub">Try one of these:</p>
        <div class="suggest">
          ${['something cold without coffee', 'veg meal under 350', 'quick snack', 'spicy chicken', 'hot drink no coffee']
            .map((s) => `<button type="button" class="chip" data-suggest="${esc(s)}">${esc(s)}</button>`).join('')}
        </div>
      </div>`;
    return;
  }

  // Group by category when not ranking by keywords.
  let html = '';
  if (parsed.terms.length) html = listHtml(list.map((x) => x.d));
  else {
    const byCat = new Map();
    for (const { d } of list) byCat.set(d.category, [...(byCat.get(d.category) || []), d]);
    for (const [, ds] of byCat) html += `<h3 class="results-cat">${esc(ctx.categoryLabel(ds[0]))}</h3>${listHtml(byMedia(ds))}`;
  }
  feed.innerHTML = `${summary}<div class="results">${html}</div>`;
}

function clearAll() {
  state.query = '';
  state.chips.clear();
  state.sheetFilters = {};
  const q = $('#q');
  if (q) { q.value = ''; $('.search-clear').hidden = true; }
  syncChips();
  renderFeed();
}

/* ---------- Cards ---------- */
function badgeLabel(key) {
  return (data.badges?.[key] || { label: key }).label;
}
function badgeHtml(key) {
  const b = data.badges?.[key] || { label: key, tone: 'neutral' };
  return `<span class="badge ${esc(b.tone || 'neutral')}">${esc(b.label)}</span>`;
}

function vegMark(d) {
  if (d.diet?.veg == null) return '';
  const kind = d.diet.veg ? 'veg' : d.diet.egg ? 'egg' : 'nonveg';
  const text = { veg: 'Vegetarian', egg: 'Contains egg', nonveg: 'Non-vegetarian' }[kind];
  return `<span class="vnv ${kind}" role="img" aria-label="${text}"></span>`;
}

function pills(d, { kcal = false } = {}) {
  const out = [];
  if (d.prepTime) out.push(`<span class="pill">${icons.clock}${d.prepTime} min</span>`);
  if (d.temp === 'cold') out.push(`<span class="pill">${icons.snow}Cold</span>`);
  if (d.temp === 'hot') out.push(`<span class="pill">${icons.cup}Hot</span>`);
  if (d.spice > 0) out.push(`<span class="pill spice" role="img" aria-label="Spice level ${d.spice} of 3">${icons.flame.repeat(d.spice)}</span>`);
  if (d.diet?.vegan) out.push('<span class="pill">Vegan</span>');
  if (kcal && d.kcal) out.push(`<span class="pill">${icons.bolt}${d.kcal} kcal</span>`);
  return out.join('');
}

/* Pick a file size that fits the slot, for the stock hosts we use (Unsplash photos, Mixkit clips).
   Owner uploads are already resized in the dashboard. A 108px row thumbnail needs ~320px, not 900px,
   and a 360p clip is ~1 MB instead of ~6 MB at 720p, so cards show up fast on mobile data. */
function sizedImage(url, w) {
  if (!url) return url;
  if (url.includes('images.unsplash.com/')) return /[?&]w=\d+/.test(url) ? url.replace(/([?&])w=\d+/, `$1w=${w}`) : `${url}${url.includes('?') ? '&' : '?'}w=${w}`;
  if (url.includes('assets.mixkit.co/') && w <= 400) return url.replace('-thumb-720-', '-thumb-360-');
  return url;
}
function sizedVideo(url, small) {
  return small && /assets\.mixkit\.co\/.+-720\.mp4$/.test(url) ? url.replace(/-720\.mp4$/, '-360.mp4') : url;
}
// Photos fade in over a shimmer instead of popping in on a blank box.
const imgLoaded = `onload="this.classList.add('ld')" onerror="this.classList.add('ld')"`;

function mediaHtml(d, cls, { eager = false, w = 320 } = {}) {
  const hasVid = d.video && !failedVideos.has(d.video);
  const focus = esc(d.focus || '50% 50%');
  if (!d.image && !hasVid) {
    // No photo yet (e.g. just imported): a quiet monogram instead of an empty box.
    return `<div class="${cls} no-photo" aria-hidden="true"><span>${esc(d.name.trim()[0] || '•')}</span>
      ${soldOut(d) ? '<span class="soldout-tag">Sold out</span>' : ''}</div>`;
  }
  return `
    <div class="${cls}${hasVid ? ' has-video' : ''}">
      ${d.image ? `<img src="${esc(w <= 400 && d.thumb ? d.thumb : sizedImage(d.image, w))}" alt="" loading="${eager ? 'eager' : 'lazy'}"${eager ? ' fetchpriority="high"' : ''} decoding="async" ${imgLoaded} style="object-position:${focus}">` : ''}
      ${hasVid ? `
        <video muted loop playsinline preload="none" data-src="${esc(sizedVideo(d.video, true))}" aria-hidden="true" tabindex="-1" style="object-position:${focus}"></video>
        <span class="vspin" aria-hidden="true"></span>` : ''}
      ${soldOut(d) ? '<span class="soldout-tag">Sold out</span>' : ''}
    </div>`;
}

/* Featured rails: tall "story" cards — the food fills the card; name, price and Add sit on a dark fade. */
function featureCard(d, i) {
  return `
    <article class="feature story-card${soldOut(d) ? ' is-soldout' : ''}" data-id="${esc(d.id)}">
      ${mediaHtml(d, 'media', { eager: i < 3, w: 640 })}
      <div class="feature-body overlay">
        ${d.badges.length ? `<div class="badges-inline">${d.badges.slice(0, 1).map(badgeHtml).join('')}</div>` : ''}
        <h3>${vegMark(d)}<button type="button" class="name-btn">${esc(d.name)}</button></h3>
        <div class="story-foot"><span class="price">${esc(priceText(d))}</span>${d.prepTime ? `<span class="pill">${icons.clock}${d.prepTime} min</span>` : ''}${addControl(d)}</div>
      </div>
    </article>`;
}

/* Spotlight: one signature dish, edge to edge, at the top of the menu (hidden while searching/filtering).
   Off unless the owner switches it on (menu.hero.enabled). Uses menu.hero.dishId if chosen, else the first
   video item of the first featured list. */
function spotlightDish() {
  const pick = (id) => id && byId(id) && !soldOut(byId(id)) ? byId(id) : null;
  if (pick(data.hero?.dishId)) return pick(data.hero.dishId);
  for (const r of data.rails) {
    for (const id of r.order || []) if (pick(id)?.video) return pick(id);
    const first = data.dishes.find((d) => d.tags.includes(r.match) && d.video && !soldOut(d));
    if (first) return first;
  }
  return data.dishes.find((d) => d.video && !soldOut(d)) || data.dishes.find((d) => d.image && !soldOut(d)) || null;
}

function renderHero(show) {
  const el = $('#hero');
  if (!el) return;
  // Venue video: a short clip of the place (no dish, price or Add), e.g. the barista at work.
  const h = data.hero;
  if (show && h?.enabled && h.mode === 'venue' && h.video) {
    const clip = { name: data.name || '', video: h.video, image: h.poster || '', thumb: h.poster || '', available: true };
    el.hidden = false;
    el.innerHTML = `
    <article class="hero-card venue" aria-label="${esc(h.title || data.name || 'Spotlight')}">
      ${mediaHtml(clip, 'media hero-media', { eager: true, w: 900 })}
      <div class="hero-body">
        <p class="eyebrow">${esc(h.label || 'Welcome')}</p>
        ${h.title ? `<h2 class="hero-title">${esc(h.title)}</h2>` : ''}
        ${h.text ? `<p class="hero-desc">${esc(h.text)}</p>` : ''}
      </div>
    </article>`;
    return;
  }
  const d = show && data.hero?.enabled ? spotlightDish() : null;
  el.hidden = !d;
  if (!d) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <article class="hero-card" data-id="${esc(d.id)}">
      ${mediaHtml(d, 'media hero-media', { eager: true, w: 900 })}
      <div class="hero-body">
        <p class="eyebrow">${esc(data.hero?.label || 'Tonight’s spotlight')}</p>
        <h2 class="hero-title">${vegMark(d)}<button type="button" class="name-btn">${esc(d.name)}</button></h2>
        ${d.description ? `<p class="hero-desc">${esc(d.description)}</p>` : ''}
        <div class="hero-foot"><span class="price">${esc(priceText(d))}</span>${pills(d)}${addControl(d)}</div>
      </div>
    </article>`;
}

// Items with a video show as full-width cards (like the featured cards at the top) with a 16:9 video,
// about twice the height of a photo row. Everything stays in menu order.
const hasVideo = (d) => Boolean(d.video) && !failedVideos.has(d.video);
// Inside a section, dishes with a video come first (as big video cards), then dishes with a photo,
// then the rest; sold-out dishes go last. Menu order is kept within each group.
const mediaRank = (d) => (soldOut(d) ? 3 : hasVideo(d) ? 0 : d.image || d.thumb ? 1 : 2);
const byMedia = (list) => list.map((d, i) => [d, i]).sort((a, b) => mediaRank(a[0]) - mediaRank(b[0]) || a[1] - b[1]).map(([d]) => d);
// Consecutive clip cards and consecutive rows each go in their own grid, so on a tablet they form even columns.
const listHtml = (list) => {
  let html = '';
  let run = [];
  let wide = null;
  const flush = () => { if (run.length) html += `<div class="${wide ? 'wides' : 'rows'}">${run.join('')}</div>`; run = []; };
  for (const d of list) {
    const w = hasVideo(d);
    if (w !== wide) { flush(); wide = w; }
    run.push(w ? wideCard(d) : rowCard(d));
  }
  flush();
  return html;
};

function wideCard(d) {
  return `
    <article class="feature wide${soldOut(d) ? ' is-soldout' : ''}" data-id="${esc(d.id)}">
      <div class="wide-media">
        ${mediaHtml(d, 'media', { w: 900 })}
        ${d.badges.length ? `<div class="badges">${d.badges.slice(0, 2).map(badgeHtml).join('')}</div>` : ''}
        <div class="wide-title">
          <h3>${vegMark(d)}<button type="button" class="name-btn">${esc(d.name)}</button></h3>
          <span class="price">${esc(priceText(d))}</span>
        </div>
      </div>
      <div class="feature-body">
        ${d.description ? `<p class="desc">${esc(d.description)}</p>` : ''}
        <div class="pills">${pills(d)}${addControl(d)}</div>
      </div>
    </article>`;
}

function rowCard(d) {
  const badge = d.badges[0];
  const media = d.image || d.video;
  return `
    <article class="row${soldOut(d) ? ' is-soldout' : ''}${media ? '' : ' no-media'}" data-id="${esc(d.id)}">
      <div class="row-text">
        ${badge ? `<p class="row-badge">${esc(badgeLabel(badge))}</p>` : ''}
        <h3>${vegMark(d)}<button type="button" class="name-btn">${esc(d.name)}</button></h3>
        <p class="desc">${esc(d.description)}</p>
        <div class="row-foot"><span class="price">${esc(priceText(d))}</span>${pills(d)}</div>
      </div>
      ${media || canOrder() ? `<div class="row-side">${media ? mediaHtml(d, 'row-media') : ''}${addControl(d)}</div>` : ''}
    </article>`;
}

function onFeedClick(e) {
  const t = e.target;
  const add = t.closest('[data-add]');
  if (add) return onAddClick(e, add);
  const pick = t.closest('[data-pick]');
  if (pick) { e.stopPropagation(); return openDish(pick.dataset.pick); }
  const cat = t.closest('[data-cat]');
  if (cat) return toggleCategory(cat.dataset.cat);
  const jump = t.closest('[data-jump]');
  if (jump) {
    e.preventDefault();
    history.replaceState(history.state, '', `#${jump.dataset.jump}`);
    return jumpToCategory(jump.dataset.jump);
  }
  if (t.closest('[data-clear]')) return clearAll();
  const sug = t.closest('[data-suggest]');
  if (sug) {
    $('#q').value = sug.dataset.suggest;
    $('.search-clear').hidden = false;
    state.query = sug.dataset.suggest;
    return renderFeed(true);
  }
  const card = t.closest('[data-id]');
  if (card) openDish(card.dataset.id);
}

/* ==========================================================
   Video engine
   - Sources load ~300px before a video scrolls in.
   - Autoplay (if on): the topmost video ≥60% visible plays, muted; all others pause.
   - No video buttons: clips are silent loops. Tapping a card opens the dish. Scrolling never starts a
     video (no touchstart). Guests can switch autoplay off in Filters; it starts off for reduce-motion/data saver.
   - Nothing video-related downloads until the page's photos have loaded, so photos appear first on slow data.
   - If a video errors or hasn't started after 8 s, it is dropped and the photo stays.
   ========================================================== */
let playIO;
let loadIO;
let pageLoaded = document.readyState === 'complete';
const waitingForLoad = new Set();
addEventListener('load', () => {
  pageLoaded = true;
  waitingForLoad.forEach(prepare);
  waitingForLoad.clear();
  pickActive();
});
const ratios = new Map();
const timers = new WeakMap();

function resetVideos() {
  playIO?.disconnect();
  loadIO?.disconnect();
  ratios.clear();
  state.active?.pause();
  state.active = null;
  state.manual = null;
  playIO = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        ratios.set(e.target, e.intersectionRatio);
        if (e.intersectionRatio >= 0.25 && pageLoaded && e.target.getAttribute('src')) e.target.preload = 'auto';
        if (e.intersectionRatio === 0) state.userPaused.delete(e.target);
      }
      pickActive();
    },
    { threshold: [0, 0.25, 0.45, 0.6, 0.8, 1] },
  );
  loadIO = new IntersectionObserver(
    (entries) => entries.forEach((e) => {
      if (e.isIntersecting) { prepare(e.target); loadIO.unobserve(e.target); }
    }),
    { rootMargin: '300px 300px' },
  );
}

function observeVideos(root) {
  for (const v of $$('video', root)) {
    if (v.dataset.bound) continue;
    v.dataset.bound = '1';
    const media = v.parentElement;
    v.addEventListener('playing', () => {
      clearTimeout(timers.get(v));
      media.classList.add('playing');
      media.classList.remove('buffering');
    });
    v.addEventListener('pause', () => {
      clearTimeout(timers.get(v));
      media.classList.remove('playing', 'buffering');
    });
    v.addEventListener('waiting', () => media.classList.add('buffering'));
    v.addEventListener('error', () => {
      // A dropped connection is worth another try; a file the phone can't decode is not.
      if (v.error?.code === MediaError.MEDIA_ERR_NETWORK && retryVideo(v)) return;
      failVideo(v);
    });
    v.addEventListener('loadedmetadata', () => {
      // Upright clips (shot on a phone) get a taller card and fill it, trimmed a little top and bottom.
      if (v.videoHeight > v.videoWidth * 1.05) {
        media.classList.add('upright');
        if (media.closest('.feature.wide')) media.classList.add('tall');
      }
    });
    loadIO.observe(v);
    playIO.observe(v);
  }
}

function prepare(v) {
  if (!pageLoaded) { waitingForLoad.add(v); return; }
  if (!v.getAttribute('src') && v.dataset.src) {
    v.src = v.dataset.src;
    v.preload = 'metadata';
  }
}

/* Network trouble: show the photo meanwhile and reload the clip a little later (a few times at most). */
function retryVideo(v) {
  const tries = Number(v.dataset.retries || 0);
  if (tries >= 3 || !v.dataset.src) return false;
  v.dataset.retries = String(tries + 1);
  clearTimeout(timers.get(v));
  v.parentElement?.classList.remove('buffering', 'playing');
  setTimeout(() => {
    if (!v.isConnected) return;
    v.src = v.dataset.src;
    v.load();
    if (state.active === v) { v.muted = true; v.play()?.catch(() => {}); }
  }, 2000 * (tries + 1));
  return true;
}

function failVideo(v) {
  clearTimeout(timers.get(v));
  if (v.dataset.src) failedVideos.add(v.dataset.src);
  const media = v.parentElement;
  playIO?.unobserve(v);
  ratios.delete(v);
  if (state.active === v) state.active = null;
  if (state.manual === v) state.manual = null;
  v.removeAttribute('src');
  v.remove();
  $('.vspin', media)?.remove();
  media?.classList.remove('has-video', 'playing', 'buffering');
  media?.classList.add('video-failed');
  pickActive();
}

function pickActive() {
  if (state.sheetOpen || document.hidden || !pageLoaded) return;
  if (state.manual && (ratios.get(state.manual) || 0) >= 0.3) return play(state.manual);
  state.manual = null;
  if (!state.autoplay) return play(null);
  // Visibility is measured in the part of the screen guests can actually see: below the sticky search bar and
  // section header, above the cart bar. A clip hidden under the header doesn't count as on screen.
  const [top, bottom] = visibleBand();
  const candidates = [...ratios.entries()]
    .filter(([v, r]) => r > 0 && !state.userPaused.has(v) && v.isConnected)
    .map(([v]) => {
      const rc = v.getBoundingClientRect();
      const seenY = Math.max(0, Math.min(rc.bottom, bottom) - Math.max(rc.top, top));
      const seenX = Math.max(0, Math.min(rc.right, innerWidth) - Math.max(rc.left, 0));
      return { v, rc, seen: rc.height && rc.width ? (seenY / rc.height) * (seenX / rc.width) : 0 };
    })
    .filter((c) => c.seen >= 0.6);
  candidates.sort((a, b) => a.rc.top - b.rc.top || a.rc.left - b.rc.left);
  play(candidates[0]?.v || null);
}

/* The screen area not covered by the sticky toolbar, a stuck section header, or the cart bar. */
function visibleBand() {
  let top = 0;
  // The search bar only hides what's behind it once it's stuck to the top; above it (the spotlight) is visible.
  const bar = $('.toolbar');
  if (bar) { const r = bar.getBoundingClientRect(); if (r.top <= 1) top = Math.max(top, r.bottom); }
  for (const h of $$('.cat.open .cat-h, .results-cat')) {
    const r = h.getBoundingClientRect();
    if (r.top <= top + 2 && r.bottom > top) top = r.bottom;
  }
  let bottom = innerHeight;
  const cart = $('.cartbar');
  if (cart && cart.getClientRects().length) {
    const r = cart.getBoundingClientRect();
    const btn = cart.firstElementChild?.getBoundingClientRect();
    if (btn?.height && btn.top < bottom) bottom = btn.top;
    else if (r.height && r.top < bottom) bottom = r.top;
  }
  return [top, bottom];
}

// The observer only reports whole-screen visibility, so re-check on scroll as well (at most once per frame).
let bandTick = 0;
addEventListener('scroll', () => {
  if (bandTick) return;
  bandTick = requestAnimationFrame(() => { bandTick = 0; pickActive(); });
}, { passive: true });

function play(v) {
  if (state.active && state.active !== v) state.active.pause();
  state.active = v;
  if (!v) return;
  prepare(v);
  v.muted = true;
  if (!v.paused) return;
  v.parentElement.classList.add('buffering');
  clearTimeout(timers.get(v));
  // Slow connection: after 8 s stop the spinner and show the photo, but keep loading. The clip takes over
  // by itself once it can play (the 'playing' event), so a slow first load never hides it for the whole visit.
  timers.set(v, setTimeout(() => { if (v.readyState < 3) v.parentElement.classList.remove('buffering'); }, 8000));
  v.play()?.catch((err) => {
    v.parentElement.classList.remove('buffering');
    // Not allowed (power saving) or interrupted (the guest scrolled on, or the clip was paused) are not failures.
    if (err?.name === 'NotAllowedError') { waitForGesture(); return; }
    if (err?.name === 'AbortError') return;
    if (err?.name === 'NotSupportedError' && v.error?.code !== MediaError.MEDIA_ERR_NETWORK) failVideo(v);
  });
}

/* Low Power Mode (iPhone) and some battery savers block autoplay until the guest touches the page. Show the photo
   meanwhile, and on the first touch or scroll gesture anywhere, start the clip in view again. */
let gestureArmed = false;
function waitForGesture() {
  if (gestureArmed) return;
  gestureArmed = true;
  const retry = () => {
    gestureArmed = false;
    ['pointerdown', 'touchend', 'keydown'].forEach((e) => removeEventListener(e, retry, true));
    const v = state.active;
    if (v && v.paused) { v.muted = true; v.play()?.catch(() => {}); } else pickActive();
  };
  ['pointerdown', 'touchend', 'keydown'].forEach((e) => addEventListener(e, retry, { capture: true, passive: true }));
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) state.active?.pause();
  else pickActive();
});

/* ---------- Bottom sheet (dish details + filters) ---------- */
function openSheet(html, { replace = false, kind = 'dish' } = {}) {
  const sheet = $('#sheet');
  const scroll = $('.sheet-scroll', sheet);
  stopSheetVideo();
  state.active?.pause();
  state.sheetOpen = true;
  sheet.dataset.kind = kind;
  scroll.innerHTML = html;
  scroll.scrollTop = 0;
  sheet.classList.add('open');
  sheet.setAttribute('aria-hidden', 'false');
  sheet.inert = false;
  $('#menu-fab')?.classList.remove('show');
  document.documentElement.classList.add('lock');
  if (replace) history.replaceState({ sheet: kind }, '');
  else if (!history.state?.sheet) history.pushState({ sheet: kind }, '');
  $('.sheet-close', sheet).focus({ preventScroll: true });
}

function stopSheetVideo() {
  const v = $('#sheet .sheet-scroll video');
  if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
}

function closeSheet(fromPop = false) {
  if (!state.sheetOpen) return;
  const sheet = $('#sheet');
  state.sheetOpen = false;
  sheet.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  sheet.inert = true; // closed: its buttons can't take focus either
  document.documentElement.classList.remove('lock');
  $('.sheet-panel', sheet).style.transform = '';
  setTimeout(stopSheetVideo, 380);
  if (!fromPop && history.state?.sheet) history.back();
  if (sheet.dataset.kind === 'filters') renderFeed(true);
  if (sheet.dataset.kind === 'cart') { state.orderNote = $('#order-note')?.value ?? state.orderNote; keepPlace(); keepGuest(); }
  clearInterval(statusTimer);
  syncCartBar();
  setTimeout(pickActive, 60);
  onScrollFab();
}

function bindSheet() {
  const sheet = $('#sheet');
  const panel = $('.sheet-panel', sheet);
  const scroll = $('.sheet-scroll', sheet);

  sheet.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return closeSheet();
    const pair = e.target.closest('[data-open]');
    if (pair) return openDish(pair.dataset.open, true);
    const add = e.target.closest('[data-add]');
    if (add) return onAddClick(e, add);
    const pick = e.target.closest('[data-pick]');
    if (pick) return openDish(pick.dataset.pick, true);
    if (e.target.closest('#place-order')) return placeOrder();
    if (e.target.closest('#wa-send')) return sendWhatsApp();
    const upiApp = e.target.closest('[data-upi-app]');
    if (upiApp) return onUpiApp(upiApp);
    if (e.target.closest('[data-upi-paid]')) return claimUpiPaid();
    if (e.target.closest('[data-upi-again]')) { state.upiAgain = true; return rerenderStatus(); }
    const pk = e.target.closest('input[name=place-kind]');
    if (pk) { state.orderPlaceKind = pk.value; return refreshCartSheet(); }
    const xpick = e.target.closest('input[data-xpick]');
    if (xpick) return onExtraPick(xpick);
    const szpick = e.target.closest('input[data-szpick]');
    if (szpick) return onSizePick(szpick);
    const sq = e.target.closest('[data-sq]');
    if (sq) return onSheetQty(sq);
    if (e.target.closest('[data-buy]')) return onSheetBuy();
    if (e.target.closest('[data-view-order]')) return openCart();
    const payPick = e.target.closest('input[name=g-pay]');
    if (payPick) { guest().pay = payPick.value; const box = $('#sheet .pay-box'); if (box) box.open = payPick.value === 'upi'; return; }
    if (e.target.closest('[data-reorder]')) { closeSheet(); return; }
    const cp = e.target.closest('[data-copy]');
    if (cp) return copyText(cp.dataset.copy, cp);
    const go = e.target.closest('[data-goto]');
    if (go) {
      closeSheet();
      setTimeout(() => jumpToCategory(go.dataset.goto), 60);
      return;
    }
    onFilterClick(e);
  });
  sheet.addEventListener('input', (e) => {
    if (e.target.closest('.cart.wa')) { const err = $('#order-err'); if (err) err.textContent = ''; }
    onFilterInput(e);
  });
  addEventListener('popstate', () => { if (state.sheetOpen) closeSheet(true); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

  let startY = null;
  let dy = 0;
  panel.addEventListener('touchstart', (e) => {
    if (scroll.scrollTop > 0 && !e.target.closest('.sheet-grab')) return;
    if (e.target.closest('input[type=range]')) return;
    startY = e.touches[0].clientY;
    dy = 0;
  }, { passive: true });
  panel.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    dy = Math.max(0, e.touches[0].clientY - startY);
    if (dy > 4) { sheet.classList.add('dragging'); panel.style.transform = `translateY(${dy}px)`; }
  }, { passive: true });
  panel.addEventListener('touchend', () => {
    if (startY == null) return;
    sheet.classList.remove('dragging');
    if (dy > 110) closeSheet();
    else panel.style.transform = '';
    startY = null;
  });
}

/* ---------- Dish sheet ---------- */
function openDish(id, replace = false) {
  const d = byId(id);
  if (!d) return;
  sheetExtras = new Set();
  sheetSize = hasSizes(d) ? d.sizes.find((x) => x.available !== false)?.label || '' : '';
  sheetQty = 1;
  openSheet(dishHtml(d), { replace, kind: 'dish' });
  $('#sheet').dataset.dish = d.id;
  // The dish page frame takes the shape of the dish's own photo or clip, so nothing is cut off and
  // there are no side bars (very tall media stops at the height limit and is shown whole inside it).
  const frame = $('#sheet .sheet-media');
  // Landscape media fills a square frame instead (a little is trimmed at the sides) so it isn't a thin strip.
  const fit = (w, h) => {
    if (!frame || !w || !h) return;
    const upright = h >= w;
    frame.style.aspectRatio = upright ? `${w} / ${h}` : '1 / 1';
    frame.classList.toggle('fill', !upright);
  };
  const photo = $('#sheet .sheet-fit');
  const v = $('#sheet .sheet-scroll video');
  if (photo) {
    const usePhoto = () => { if (!v || !v.videoWidth) fit(photo.naturalWidth, photo.naturalHeight); };
    if (photo.complete) usePhoto(); else photo.addEventListener('load', usePhoto, { once: true });
  }
  if (v) {
    const media = v.parentElement;
    if (v.readyState >= 1) fit(v.videoWidth, v.videoHeight);
    v.addEventListener('loadedmetadata', () => fit(v.videoWidth, v.videoHeight));
    v.addEventListener('playing', () => { media.classList.add('playing'); media.classList.remove('buffering'); });
    v.addEventListener('waiting', () => media.classList.add('buffering'));
    v.addEventListener('error', () => {
      // One quiet retry for a dropped connection before falling back to the photo.
      if (v.error?.code === MediaError.MEDIA_ERR_NETWORK && !v.dataset.retried) {
        v.dataset.retried = '1';
        media.classList.remove('buffering');
        setTimeout(() => { if (v.isConnected) { v.load(); v.play()?.catch(() => {}); } }, 2000);
        return;
      }
      failedVideos.add(d.video);
      v.remove();
      $('.vspin', media)?.remove();
      media.classList.remove('has-video', 'playing', 'buffering');
    });
    v.muted = true;
    if (state.autoplay) {
      media.classList.add('buffering');
      v.play()?.catch(() => media.classList.remove('buffering'));
    }
  }
}

function dishHtml(d) {
  const cat = catById.get(d.category);
  const facts = [];
  if (d.prepTime) facts.push(`<span class="fact">${icons.clock}Ready in ~${d.prepTime} min</span>`);
  if (d.temp) facts.push(`<span class="fact">${d.temp === 'cold' ? `${icons.snow}Served cold` : `${icons.cup}Served hot`}</span>`);
  if (d.kcal) facts.push(`<span class="fact">${icons.bolt}${d.kcal} kcal</span>`);
  if (d.diet?.veg != null) facts.push(`<span class="fact">${vegMark(d)}${d.diet.veg ? (d.diet.vegan ? 'Vegan' : 'Vegetarian') : d.diet.egg ? 'Contains egg' : 'Non-veg'}</span>`);
  if (d.spice > 0) facts.push(`<span class="fact"><span class="spice-flames">${icons.flame.repeat(d.spice)}</span>${['', 'Mild', 'Medium', 'Hot'][d.spice]}</span>`);

  // "Goes well with": the owner's pairings, or else favourites from the other side of the menu
  // (a drink suggests food, food suggests a drink). Each has its own Add button.
  let pairs = (d.pairings || []).map((p) => ({ ...p, ref: p.dishId && byId(p.dishId) }));
  if (!pairs.length) {
    const group = ctx.groupOf(d);
    const loved = (x) => (x.tags.includes('most-loved') ? 2 : 0) + (x.badges.length ? 1 : 0);
    pairs = data.dishes
      .filter((x) => x.id !== d.id && !soldOut(x) && ctx.groupOf(x) && ctx.groupOf(x) !== group && (x.thumb || x.image))
      .sort((a, b) => loved(b) - loved(a))
      .slice(0, 3)
      .map((ref) => ({ ref, kind: ctx.groupOf(ref) === 'drinks' ? 'To drink' : 'To eat' }));
  }
  const pairings = pairs.map((p) => {
    const ref = p.ref;
    const inner = `
      ${ref ? `<img src="${esc(ref.thumb || sizedImage(ref.image, 160))}" alt="" loading="lazy">` : ''}
      <span class="pair-text">
        <span class="pair-kind">${esc(p.kind || 'Pairing')}</span>
        <span class="pair-name">${esc(ref ? ref.name : p.name)}</span>
        ${p.note ? `<span class="pair-note">${esc(p.note)}</span>` : ref ? `<span class="pair-note">${esc(fmtPrice(ref.price))}</span>` : ''}
      </span>`;
    return `<li class="pair-li">${ref ? `<button type="button" class="pair" data-open="${esc(ref.id)}">${inner}</button>${addControl(ref)}` : `<div class="pair">${inner}</div>`}</li>`;
  }).join('');

  const hasVid = d.video && !failedVideos.has(d.video);
  return `
    <div class="sheet-media${hasVid ? ' has-video' : ''}${!d.image && !hasVid ? ' no-photo' : ''}">
      ${!d.image && !hasVid ? `<span aria-hidden="true">${esc(d.name.trim()[0] || '•')}</span>` : ''}
      ${d.image ? `<img class="sheet-bg" src="${esc(d.thumb || sizedImage(d.image, 320))}" alt="" aria-hidden="true" ${imgLoaded}>
        <img class="sheet-fit" src="${esc(sizedImage(d.image, 900))}" alt="${esc(d.name)}" ${imgLoaded}>` : ''}
      ${hasVid ? `
        <video src="${esc(sizedVideo(d.video, true))}" muted loop playsinline preload="auto" aria-hidden="true" tabindex="-1" style="object-position:${esc(d.focus || '50% 50%')}"></video>
        <span class="vspin" aria-hidden="true"></span>` : ''}
      <div class="badges">${d.badges.map(badgeHtml).join('')}</div>
      ${soldOut(d) ? '<span class="soldout-tag">Sold out today</span>' : ''}
    </div>
    <div class="sheet-body">
      ${cat ? `<p class="eyebrow">${esc(label(cat))}</p>` : ''}
      <div class="title-row"><h2 id="sheet-title">${esc(d.name)}</h2><span class="price">${esc(priceText(d))}</span></div>
      <div class="facts">${facts.join('')}</div>
      ${sizesHtml(d)}
      ${extrasHtml(d)}
      ${inOrderHtml(d)}
      <p class="lead">${esc(d.description)}</p>
      ${d.story ? `<h4>The story</h4><p class="story">${esc(d.story)}</p>` : ''}
      ${d.chefNote ? `<blockquote>“${esc(d.chefNote)}”<cite>— ${esc(data.chef || 'The Chef')}</cite></blockquote>` : ''}
      ${pairings ? `<h4>Goes well with</h4><ul class="pairings">${pairings}</ul>` : ''}
      ${d.allergens?.length ? `<p class="allergens">Contains: ${esc(d.allergens.join(', '))}. Please tell our team about any allergies.</p>` : ''}
    </div>
    ${canOrder() && !soldOut(d) && !unpriced(d) ? `<div class="sheet-add"><div class="sheet-main">${sheetAddHtml(d)}</div><div class="sheet-next"${cartCount() ? '' : ' hidden'}>${sheetNextHtml()}</div></div>` : ''}`;
}

/* ==========================================================
   Table ordering
   - Shown only when the owner has switched ordering on and the menu is the published (Supabase) one.
   - The cart lives in this phone (localStorage) per restaurant. Placing an order calls place_order(),
     which re-prices every item from the published menu on the server.
   - After ordering, the guest can follow the status (Received → Preparing → Ready).
   ========================================================== */
const cart = new Map(); // key -> qty; key is the dish id, "id::size" for a dish with sizes, plus "~+e1,e2" for extras
const SIZE_SEP = '::';
const EX_SEP = '~+';
const hasSizes = (d) => Array.isArray(d?.sizes) && d.sizes.length > 0;
// Extras (sauces, toppings, add-ons): one list on the menu, each dish names the ones guests may add.
const extraById = (id) => (data?.extras || []).find((x) => x.id === id);
const dishExtras = (d) => (Array.isArray(d?.extras) ? d.extras.map(extraById).filter(Boolean) : []);
const hasExtras = (d) => dishExtras(d).some((x) => x.available !== false);
const sortExtras = (ids) => [...new Set(ids)].sort((a, b) => (data.extras || []).findIndex((x) => x.id === a) - (data.extras || []).findIndex((x) => x.id === b));
const keyFor = (d, size, ex) => `${size ? `${d.id}${SIZE_SEP}${size}` : d.id}${ex?.length ? `${EX_SEP}${sortExtras(ex).join(',')}` : ''}`;
/** Cart line for a key: { d, key, size, ex, extras, price, out } or null if it's no longer on the menu. */
function lineOf(key) {
  const xi = key.indexOf(EX_SEP);
  const base = xi < 0 ? key : key.slice(0, xi);
  const ex = xi < 0 ? [] : key.slice(xi + EX_SEP.length).split(',').filter(Boolean);
  const i = base.indexOf(SIZE_SEP);
  const d = byId(i < 0 ? base : base.slice(0, i));
  const size = i < 0 ? '' : base.slice(i + SIZE_SEP.length);
  if (!d) return null;
  const extras = ex.map((id) => (d.extras || []).includes(id) && extraById(id));
  if (extras.some((x) => !x)) return null; // an extra this dish no longer offers
  const exPrice = extras.reduce((a, x) => a + (Number(x.price) || 0), 0);
  const exOut = extras.some((x) => x.available === false);
  if (hasSizes(d)) {
    const sz = d.sizes.find((x) => x.label === size);
    return sz ? { d, key, size, ex, extras, price: (Number(sz.price) || 0) + exPrice, out: sz.available === false || exOut } : null;
  }
  return size ? null : { d, key, size: '', ex, extras, price: (Number(d.price) || 0) + exPrice, out: exOut };
}
const extrasLabel = (extras) => (extras?.length ? `+ ${extras.map((x) => x.name).join(', ')}` : '');
// What's chosen on the dish page that's open now (reset each time a dish opens).
let sheetExtras = new Set();
let sheetSize = '';
let sheetQty = 1;
const hasChoices = (d) => hasSizes(d) || hasExtras(d);
const dishQty = (d) => [...cart].reduce((n, [k, q]) => n + (lineOf(k)?.d === d ? q : 0), 0);
// A dish saved without a price (e.g. a new dish waiting on the restaurant) reads "Ask for price" and can't be added to an order.
const unpriced = (d) => !hasSizes(d) && (d.price === null || d.price === undefined || d.price === '');
function priceText(d) {
  if (unpriced(d)) return 'Ask for price';
  if (!hasSizes(d) || d.sizes.length < 2) return fmtPrice(hasSizes(d) ? d.sizes[0].price : d.price);
  return `from ${fmtPrice(Math.min(...d.sizes.map((x) => Number(x.price) || 0)))}`;
}
// "7" reads "Table 7"; a QR labelled "Room 104" or "room111" keeps its own name.
const placeLabel = (t) => venuePlace(t, data);
const canTableOrder = () => Boolean(data?.ordering?.enabled) && menuSource === 'supabase' && supabaseEnabled() && fromQr && venueType(data) !== 'delivery';
// Table ordering is on, but this guest came from a shared link: tell them how to order instead of hiding it silently.
const scanToOrder = () => Boolean(data?.ordering?.enabled) && !fromQr && venueType(data) !== 'delivery' && !canWaOrder();
// WhatsApp Ordering (e.g. cloud kitchens), switched on by the owner or NomNom: the cart is sent to the restaurant on WhatsApp.
const waCfg = () => data?.whatsappOrdering || {};
const waPhone = () => String(waCfg().phone || '').replace(/\D/g, '').replace(/^0+/, '').replace(/^(?=\d{10}$)/, '91');
const canWaOrder = () => Boolean(waCfg().enabled) && waPhone().length >= 11;
// Table (or room) ordering always wins: those orders go to the dashboard, never to WhatsApp.
// WhatsApp Ordering is an extra mode for cloud kitchens and home bakers, used only when table ordering is off.
const orderMode = () => (canTableOrder() ? 'table' : canWaOrder() ? 'wa' : '');
const canOrder = () => Boolean(orderMode()) && !ordersPaused();
const cartKey = `cart:${slug}`;
const lastKey = `order:${slug}`; // the older single-order key, read once and moved into ordersKey
const ordersKey = `orders:${slug}`;
const cartCount = () => [...cart.values()].reduce((a, b) => a + b, 0);
const cartTotal = () => [...cart].reduce((sum, [k, q]) => sum + (lineOf(k)?.price || 0) * q, 0);
const cartLines = () => [...cart].map(([k, q]) => ({ ...lineOf(k), q })).filter((x) => x.d);

function loadCart() {
  try {
    const saved = JSON.parse(pref.get(cartKey) || '{}');
    for (const [k, q] of Object.entries(saved)) { const l = lineOf(k); if (l && !l.out && !soldOut(l.d) && q > 0) cart.set(k, Math.min(20, q)); }
  } catch { /* ignore */ }
}
function saveCart() { pref.set(cartKey, JSON.stringify(Object.fromEntries(cart))); }

function addControl(d, big = false, size, ex) {
  if (!canOrder() || soldOut(d) || unpriced(d)) return '';
  // A dish with sizes or extras: cards get an "Add" button that opens the dish to choose (see sheetAddHtml).
  if ((hasSizes(d) && size === undefined) || (!hasSizes(d) && hasExtras(d) && ex === undefined)) {
    if (big) return '';
    const n = dishQty(d);
    return `<span class="add pick${n ? ' has' : ''}" data-pick="${esc(d.id)}"><button type="button" class="add-first" aria-label="Choose ${hasSizes(d) ? 'a size' : 'extras'} for ${esc(d.name)}${n ? `, ${n} in your order` : ''}">Add${n ? ` · ${n}` : ''}</button></span>`;
  }
  const key = keyFor(d, size, ex);
  const line = lineOf(key);
  const label = [d.name, size, extrasLabel(line?.extras)].filter(Boolean).join(', ');
  const q = cart.get(key) || 0;
  const price = line?.price ?? d.price;
  const inner = q
    ? `<button type="button" data-act="dec" aria-label="Remove one ${esc(label)}">−</button><span aria-live="polite">${q}</span><button type="button" data-act="inc" aria-label="Add one more ${esc(label)}">+</button>`
    : `<button type="button" data-act="inc" class="add-first" aria-label="Add ${esc(label)} to your order">${big ? `Add to order · ${esc(fmtPrice(price))}` : 'Add'}</button>`;
  return `<span class="add${q ? ' has' : ''}${big ? ' big' : ''}" data-add="${esc(key)}">${inner}</span>`;
}
/** Re-draw every add control for one dish (all its sizes and its "choose a size" buttons). */
function refreshAddControls(d) {
  for (const ctl of $$('[data-add]')) {
    const l = lineOf(ctl.dataset.add);
    if (l?.d === d) ctl.outerHTML = addControl(d, ctl.classList.contains('big'), l.size || undefined, l.ex);
  }
  for (const ctl of $$(`[data-pick="${CSS.escape(d.id)}"]`)) ctl.outerHTML = addControl(d);
  refreshInOrder(d);
}
function refreshAllAddControls() {
  for (const ctl of $$('[data-add]')) { const l = lineOf(ctl.dataset.add); if (l) ctl.outerHTML = addControl(l.d, ctl.classList.contains('big'), l.size || undefined, l.ex); }
  for (const ctl of $$('[data-pick]')) { const d = byId(ctl.dataset.pick); if (d) ctl.outerHTML = addControl(d); }
  const open = state.sheetOpen && $('#sheet').dataset.kind === 'dish' && byId($('#sheet').dataset.dish);
  if (open) refreshInOrder(open);
}
/* Dish page: pick one size, tick extras under it, then the one Add button at the bottom. That button always stays:
   what was added is listed under "In your order", so a guest can add the same dish again in another size. */
function sizesHtml(d) {
  if (!hasSizes(d)) return '';
  const order = canOrder() && !soldOut(d);
  return `
      <div class="sizes" role="${order ? 'radiogroup' : 'group'}" aria-label="Sizes">
        <p class="sizes-h">${order && d.sizes.length > 1 ? 'Choose a size' : d.sizes.length > 1 ? 'Sizes' : 'Size'}</p>
        ${d.sizes.map((x) => {
          const out = x.available === false;
          return `
        <${order ? 'label' : 'div'} class="size-row${order ? ' pickable' : ''}${out ? ' out' : ''}">
          ${order ? `<input type="radio" name="dish-size" data-szpick="${esc(x.label)}" ${x.label === sheetSize ? 'checked' : ''} ${out ? 'disabled' : ''}>` : ''}
          <span class="sz-l">${esc(x.label)}</span>
          <span class="sz-p">${out ? '<span class="sz-out">Sold out</span>' : esc(fmtPrice(x.price))}</span>
        </${order ? 'label' : 'div'}>`;
        }).join('')}
      </div>`;
}
/** This dish's lines already in the order, each with − and +. */
function inOrderHtml(d) {
  if (!hasChoices(d) || !canOrder()) return '';
  const lines = cartLines().filter((l) => l.d === d);
  return `
      <div class="in-order" aria-label="In your order" role="group" ${lines.length ? '' : 'hidden'}>
        <p class="sizes-h">In your order</p>
        ${lines.map((l) => `
        <div class="in-row"><span class="sz-l">${esc(l.size || d.name)}${l.extras.length ? `<small>${esc(extrasLabel(l.extras))}</small>` : ''}</span><span class="sz-p">${esc(fmtPrice(l.price * l.q))}</span>${addControl(d, false, l.size || undefined, l.ex)}</div>`).join('')}
      </div>`;
}
function refreshInOrder(d) {
  const box = $('#sheet .in-order');
  if (box && $('#sheet').dataset.dish === d.id) box.outerHTML = inOrderHtml(d);
}
/** The bar at the bottom of the dish page. Dishes without choices keep the plain Add / − 1 + button. */
function sheetAddHtml(d) {
  if (!hasChoices(d)) return addControl(d, true);
  if (unpriced(d) || (hasSizes(d) && !sheetSize)) return '';
  const line = lineOf(keyFor(d, sheetSize, [...sheetExtras]));
  if (!line) return '';
  return `<div class="sheet-buy">
      <span class="add has qty" role="group" aria-label="How many"><button type="button" data-sq="-1" aria-label="One less" ${sheetQty <= 1 ? 'disabled' : ''}>−</button><span aria-live="polite">${sheetQty}</span><button type="button" data-sq="1" aria-label="One more" ${sheetQty >= 20 ? 'disabled' : ''}>+</button></span>
      <button type="button" class="buy-btn" data-buy>Add to order · ${esc(fmtPrice(line.price * sheetQty))}</button>
    </div>`;
}
function refreshSheetAdd(d) {
  const bar = $('#sheet .sheet-main');
  if (bar) bar.innerHTML = sheetAddHtml(d);
}
/** Once something is in the order, the dish page says what to do next, so nobody has to find the ✕ first. */
function sheetNextHtml() {
  const n = cartCount();
  return `<button type="button" class="next-btn" data-close>Add more items</button><button type="button" class="next-btn go" data-view-order aria-label="View order, ${n} ${n === 1 ? 'item' : 'items'}">View order · ${n}</button>`;
}
function syncSheetNext() {
  const row = $('#sheet .sheet-next');
  if (!row) return;
  row.hidden = !(canOrder() && cartCount());
  row.innerHTML = sheetNextHtml();
}
function onSheetQty(btn) {
  const d = byId($('#sheet').dataset.dish);
  if (!d) return;
  sheetQty = Math.max(1, Math.min(20, sheetQty + Number(btn.dataset.sq)));
  const step = btn.dataset.sq;
  refreshSheetAdd(d);
  $(`#sheet [data-sq="${step}"]:not(:disabled)`)?.focus({ preventScroll: true });
}
let buyTimer = 0;
function onSheetBuy() {
  const d = byId($('#sheet').dataset.dish);
  if (!d || !canOrder()) return;
  const key = keyFor(d, sheetSize, [...sheetExtras]);
  const line = lineOf(key);
  if (!line || line.out) return;
  const had = cart.get(key) || 0;
  const now = Math.min(20, had + sheetQty);
  cart.set(key, now);
  saveCart();
  sheetQty = 1;
  refreshAddControls(d);
  refreshSheetAdd(d);
  syncCartBar();
  // Say it worked on the button itself, then go back to "Add to order" (it can be tapped again straight away).
  const btn = $('#sheet [data-buy]');
  if (!btn) return;
  btn.focus({ preventScroll: true });
  btn.classList.add('done');
  btn.innerHTML = `<span role="status">${now > had ? 'Added ✓' : '20 is the most per item'}</span>`;
  clearTimeout(buyTimer);
  buyTimer = setTimeout(() => { if (btn.isConnected) refreshSheetAdd(d); }, 1400);
}
function onSizePick(input) {
  const d = byId($('#sheet').dataset.dish);
  if (!d) return;
  sheetSize = input.dataset.szpick;
  refreshSheetAdd(d);
}

/* Extras on the dish page: tick boxes, priced "+₹30" or "Free". Ticking changes what the Add button adds. */
function extrasHtml(d) {
  const list = dishExtras(d);
  if (!list.length) return '';
  const order = canOrder() && !soldOut(d) && !unpriced(d);
  return `
      <div class="extras" role="group" aria-label="Extras">
        <p class="sizes-h">${order ? 'Add extras <small>(optional)</small>' : 'Extras available'}</p>
        ${list.map((x) => `
        <label class="extra-row${x.available === false ? ' out' : ''}">
          ${order ? `<input type="checkbox" data-xpick="${esc(x.id)}" ${sheetExtras.has(x.id) ? 'checked' : ''} ${x.available === false ? 'disabled' : ''}>` : ''}
          <span class="sz-l">${esc(x.name)}</span>
          <span class="sz-p">${x.available === false ? 'Not available' : Number(x.price) > 0 ? `+${esc(fmtPrice(x.price))}` : 'Free'}</span>
        </label>`).join('')}
      </div>`;
}
function onExtraPick(input) {
  const d = byId($('#sheet').dataset.dish);
  if (!d) return;
  if (input.checked) sheetExtras.add(input.dataset.xpick); else sheetExtras.delete(input.dataset.xpick);
  refreshSheetAdd(d);
}

function onAddClick(e, el) {
  e.stopPropagation();
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const key = el.dataset.add;
  const line = lineOf(key);
  if (!line) return;
  const q = (cart.get(key) || 0) + (btn.dataset.act === 'inc' ? 1 : -1);
  if (q <= 0) cart.delete(key);
  else cart.set(key, Math.min(20, q));
  saveCart();
  refreshAddControls(line.d);
  if ($('#sheet').dataset.kind === 'cart' && state.sheetOpen) refreshCartSheet();
  syncCartBar();
}

/* Every table order placed from this phone at this restaurant, newest first, kept for 12 hours, so a guest who
   orders twice can follow and pay for both. */
function myOrders() {
  let list = [];
  try { list = JSON.parse(pref.get(ordersKey) || '[]'); } catch { /* ignore */ }
  if (!Array.isArray(list)) list = [];
  try {
    const old = JSON.parse(pref.get(lastKey) || 'null');
    if (old?.id && !list.some((o) => o.id === old.id)) list.push(old);
  } catch { /* ignore */ }
  return list.filter((o) => o?.id && Date.now() - o.at < 12 * 3600e3).sort((a, b) => b.at - a.at).slice(0, 12);
}
function saveOrders(list) { pref.set(ordersKey, JSON.stringify(list)); pref.set(lastKey, 'null'); }
function saveOrder(o) { saveOrders([o, ...myOrders().filter((x) => x.id !== o.id)]); }
const orderActive = (o) => !['served', 'cancelled'].includes(o.status);
// Still owes money by UPI (the restaurant takes UPI and staff haven't confirmed it).
const orderUnpaid = (o) => tableUpiOn() && o.status !== 'cancelled' && o.pay !== 'paid';
// Served orders that weren't paid by UPI stay for 3 hours (most of those were paid at the counter).
const ordersToShow = () => myOrders().filter((o) => orderActive(o) || (orderUnpaid(o) && Date.now() - o.at < 3 * 3600e3));

const STATUS = {
  new: ['Sent to the counter', 'Waiting for the team to confirm.'],
  accepted: ['Being prepared', 'The kitchen has your order.'],
  ready: ['Ready', 'Your order is on its way to you.'],
  served: ['Served', 'Enjoy! Order again any time.'],
  cancelled: ['Cancelled', 'Please speak to our staff.'],
};

// An order without a table or room (takeaway, counter): the guest collects it.
const TAKEAWAY_STATUS = {
  ready: ['Ready to collect', 'Please collect your order at the counter.'],
  served: ['Collected', 'Enjoy! Order again any time.'],
};
const statusOf = (o) => (!o.table && !tableNo && TAKEAWAY_STATUS[o.status]) || STATUS[o.status] || STATUS.new;

function syncCartBar() {
  syncSheetNext();
  const bar = $('#cartbar');
  if (!bar) return;
  const n = cartCount();
  const open = ordersToShow();
  const last = open[0];
  const showStatus = !n && Boolean(last);
  // Ordering paused by the opening notice: a quiet bar that reopens it.
  if (ordersPaused() && orderMode()) {
    bar.hidden = false;
    document.body.classList.add('has-cart');
    $('#open-cart').innerHTML = `<span class="cb-label">${esc(NOTICE_KINDS[data.notice.kind]?.icon || '')} Not taking orders right now</span><span class="cb-go">Details ${icons.arrow}</span>`;
    return;
  }
  bar.hidden = !(canOrder() && (n || showStatus));
  document.body.classList.toggle('has-cart', !bar.hidden);
  if (bar.hidden) return;
  $('#open-cart').innerHTML = n
    ? `<span class="cb-count">${n}</span><span class="cb-label">${n === 1 ? 'item' : 'items'} · ${esc(fmtPrice(cartTotal()))}</span><span class="cb-go">View order ${icons.arrow}</span>`
    : open.length > 1
      ? `<span class="cb-label">${open.length} orders · ${esc(open.some(orderUnpaid) ? 'Pay or track' : 'Track')}</span><span class="cb-go">View ${icons.arrow}</span>`
      : `<span class="cb-label">Order #${esc(last.number)} · ${esc(statusOf(last)[0])}</span><span class="cb-go">Track ${icons.arrow}</span>`;
}

function cartHtml() {
  const lines = cartLines();
  if (!lines.length) return `<div class="sheet-body cart"><h2 id="sheet-title">Your order</h2><p class="muted">Your order is empty. Tap <b>Add</b> on any item.</p></div>`;
  if (orderMode() === 'wa') return waCartHtml(lines);
  return `
    <div class="sheet-body cart">
      <h2 id="sheet-title">Your order</h2>
      <ul class="cart-lines">${lines.map(({ d, q, size, ex, extras, price }) => `
        <li><span class="cl-name">${vegMark(d)}<span class="cl-txt">${esc(d.name)}${size ? `<small class="cl-size">${esc(size)}</small>` : ''}${extras?.length ? `<small class="cl-size">${esc(extrasLabel(extras))}</small>` : ''}</span></span>${addControl(d, false, size || undefined, ex)}<span class="cl-price">${esc(fmtPrice(price * q))}</span></li>`).join('')}
      </ul>
      <button type="button" class="more-items" data-close>+ Add more items</button>
      <div class="cart-total"><span>Total</span><strong>${esc(fmtPrice(cartTotal()))}</strong></div>
      <label class="cart-field">Notes for the kitchen <small>(optional)</small>
        <textarea id="order-note" rows="2" maxlength="300" placeholder="Less sugar, no onion, extra hot…">${esc(state.orderNote || '')}</textarea></label>
      ${tableNo ? `<p class="cart-table">${icons.dish}${esc(placeLabel(tableNo))}</p>` : placeFieldHtml()}
      <label class="cart-field">Your name<input id="g-name" autocomplete="name" maxlength="60" value="${esc(guest().name || '')}" placeholder="e.g. Riya Sharma"></label>
      <label class="cart-field">Phone number<input id="g-phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="16" value="${esc(guest().phone || '')}" placeholder="10-digit mobile number"></label>
      <p class="cart-err" id="order-err" role="alert"></p>
      <button type="button" class="btn place" id="place-order">Place order · ${esc(fmtPrice(cartTotal()))}</button>
      <p class="cart-foot">${tableUpiOn() ? 'Pay by UPI after you order, or at the counter.' : "You'll pay at the counter."} ${data.footerNote ? esc(data.footerNote) : ''}</p>
    </div>`;
}

/* Main QR (no table on it): the order can be for takeaway or the counter, so the table or room number is optional and
   tucked away. It opens by itself at a hotel (rooms only), or when a number was already typed. */
function placeFieldHtml() {
  const vt = venueType(data);
  const kind = placeKind();
  const open = state.placeOpen ?? (vt === 'hotel' || Boolean(state.orderTable));
  return `
      <details class="cart-place"${open ? ' open' : ''}>
        <summary>${vt === 'hotel' ? 'Add your room number' : vt === 'hotel_restaurant' ? 'At a table or in your room? Add the number' : 'Sitting at a table? Add the number'} <small>(optional)</small></summary>
        ${vt === 'hotel_restaurant' ? `<fieldset class="pay-choice place-kind"><legend>Where are you?</legend>
          <label><input type="radio" name="place-kind" value="table" ${kind === 'table' ? 'checked' : ''}><span>At a table</span></label>
          <label><input type="radio" name="place-kind" value="room" ${kind === 'room' ? 'checked' : ''}><span>In my room</span></label>
        </fieldset>` : ''}
        <label class="cart-field">${kind === 'room' ? 'Room number' : 'Table number'}<input id="order-table" maxlength="7" autocomplete="off" inputmode="${kind === 'room' ? 'numeric' : 'text'}" value="${esc(state.orderTable || '')}" placeholder="${kind === 'room' ? 'e.g. 104' : 'e.g. 7'}"></label>
        <p class="cart-place-note">Leave it empty for takeaway: we'll call your name when it's ready.</p>
      </details>`;
}
const placeKind = () => (venueType(data) === 'hotel' ? 'room' : venueType(data) === 'hotel_restaurant' ? (state.orderPlaceKind || 'table') : 'table');

function keepPlace() {
  state.orderTable = $('#order-table')?.value ?? state.orderTable;
  state.placeOpen = $('.cart-place')?.open ?? state.placeOpen;
}
function openCart() { openSheet(cartHtml(), { kind: 'cart' }); fillPayQr(); }
function refreshCartSheet() {
  state.orderNote = $('#order-note')?.value ?? state.orderNote;
  keepPlace();
  keepGuest();
  const scroll = $('#sheet .sheet-scroll');
  const top = scroll.scrollTop;
  scroll.innerHTML = cartHtml();
  scroll.scrollTop = top;
  fillPayQr();
}

/* ---------- WhatsApp Ordering: checkout form → WhatsApp message to the restaurant, optional UPI payment ---------- */
const guestKey = 'guest'; // name, phone and address, remembered on this phone for next time
const rupees = (n) => `₹${fmtPrice(n)}`;
const UPI_OK = /^[\w.\-]{2,}@[a-zA-Z][\w.\-]*$/;
const hasPay = () => UPI_OK.test(waCfg().upi || '') || Boolean(waCfg().qr);
function guest() {
  if (!state.guest) { try { state.guest = JSON.parse(pref.get(guestKey) || '{}'); } catch { state.guest = {}; } }
  return state.guest;
}
function keepGuest() {
  if (!$('#g-name')) return;
  const g = guest();
  g.name = $('#g-name').value; g.phone = $('#g-phone')?.value ?? g.phone; g.address = $('#g-address')?.value ?? g.address;
  g.pay = $('input[name=g-pay]:checked')?.value || g.pay;
  state.orderNote = $('#order-note')?.value ?? state.orderNote;
  pref.set(guestKey, JSON.stringify({ name: g.name, phone: g.phone, address: g.address }));
}
const orderRef = () => (state.orderRef ||= `NN-${Date.now().toString(36).slice(-5).toUpperCase()}`);
const upiLink = (total) => {
  const w = waCfg();
  const q = new URLSearchParams({ pa: w.upi, pn: (data.name || '').slice(0, 40), am: Number(total).toFixed(2), cu: 'INR', tn: `Order ${orderRef()}` });
  return `upi://pay?${q.toString().replace(/\+/g, '%20')}`;
};

function payHtml(total, open = false) {
  if (!hasPay()) return '';
  const w = waCfg();
  const upi = UPI_OK.test(w.upi || '');
  return `
    <details class="pay-box"${open ? ' open' : ''}>
      <summary>Show payment QR <small>UPI · ${esc(rupees(total))}</small></summary>
      <div class="pay-inner">
        <div class="pay-qr" ${upi ? `data-upi="${esc(upiLink(total))}"` : ''}>${upi ? '' : `<img src="${esc(w.qr)}" alt="${esc(data.name)} payment QR code">`}</div>
        <p class="muted small">${upi ? `Scan with any UPI app, or pay to <b>${esc(w.upi)}</b>. The amount is filled in.` : `Scan with any UPI app and pay <b>${esc(rupees(total))}</b>.`}</p>
        <div class="pay-btns">
          ${upi ? `<a class="btn sm" href="${esc(upiLink(total))}">Pay ${esc(rupees(total))} in a UPI app</a>
          <button type="button" class="btn ghost sm" data-copy="${esc(w.upi)}">${icons.copy}Copy UPI ID</button>` : ''}
        </div>
        <p class="muted small">After paying, send the payment screenshot in the WhatsApp chat.</p>
      </div>
    </details>`;
}

let qrLib;
async function fillPayQr() {
  const box = $('#sheet .pay-qr[data-upi]');
  if (!box || box.firstChild) return;
  try {
    qrLib ||= new Promise((res, rej) => {
      if (window.qrcode) return res();
      document.head.append(Object.assign(document.createElement('script'), { src: 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js', onload: res, onerror: rej }));
    });
    await qrLib;
    const qr = window.qrcode(0, 'M');
    qr.addData(box.dataset.upi);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2},${r + 2}h1v1h-1z`;
    box.innerHTML = `<svg viewBox="0 0 ${n + 4} ${n + 4}" shape-rendering="crispEdges" role="img" aria-label="UPI payment QR code"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  } catch {
    qrLib = null;
    box.innerHTML = '<p class="muted small">Couldn\'t load the QR code. Use the button below or the UPI ID.</p>';
  }
}

function waCartHtml(lines) {
  const g = guest();
  const w = waCfg();
  const total = cartTotal();
  const pay = hasPay() ? (g.pay || 'upi') : 'cod';
  return `
    <div class="sheet-body cart wa">
      <h2 id="sheet-title">Your order</h2>
      <ul class="cart-lines">${lines.map(({ d, q, size, ex, extras, price }) => `
        <li><span class="cl-name">${vegMark(d)}<span class="cl-txt">${esc(d.name)}${size ? `<small class="cl-size">${esc(size)}</small>` : ''}${extras?.length ? `<small class="cl-size">${esc(extrasLabel(extras))}</small>` : ''}</span></span>${addControl(d, false, size || undefined, ex)}<span class="cl-price">${esc(fmtPrice(price * q))}</span></li>`).join('')}
      </ul>
      <button type="button" class="more-items" data-close>+ Add more items</button>
      <div class="cart-total"><span>Total</span><strong>${esc(fmtPrice(total))}</strong></div>
      ${w.note ? `<p class="cart-note">${esc(w.note)}</p>` : ''}
      <h3 class="cart-h">Delivery details</h3>
      <label class="cart-field">Your name<input id="g-name" autocomplete="name" maxlength="60" value="${esc(g.name || '')}" placeholder="e.g. Riya Sharma"></label>
      <label class="cart-field">Phone number<input id="g-phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="16" value="${esc(g.phone || '')}" placeholder="10-digit mobile number"></label>
      <label class="cart-field">Delivery address<textarea id="g-address" rows="3" maxlength="300" autocomplete="street-address" placeholder="Flat / house no., building, street, area, landmark">${esc(g.address || '')}</textarea></label>
      <label class="cart-field">Notes for the kitchen <small>(optional)</small>
        <textarea id="order-note" rows="2" maxlength="300" placeholder="Less sugar, no onion, extra hot…">${esc(state.orderNote || '')}</textarea></label>
      ${hasPay() ? `
        <fieldset class="pay-choice"><legend>Payment</legend>
          <label><input type="radio" name="g-pay" value="upi" ${pay === 'upi' ? 'checked' : ''}><span>Pay now by UPI</span></label>
          <label><input type="radio" name="g-pay" value="cod" ${pay === 'cod' ? 'checked' : ''}><span>Pay on delivery</span></label>
        </fieldset>
        ${payHtml(total)}` : ''}
      <p class="cart-err" id="order-err" role="alert"></p>
      <button type="button" class="btn place wa-send" id="wa-send">${icons.whatsapp}Send order on WhatsApp · ${esc(fmtPrice(total))}</button>
      <p class="cart-foot">Opens WhatsApp with your order for ${esc(data.name)}. Tap send there, and they'll confirm your order in the chat.</p>
    </div>`;
}

/** A 10-digit Indian mobile number from what the guest typed (drops +91 / 0), or '' if it isn't one. */
function tenDigits(v) {
  let digits = String(v || '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  return digits.length === 10 ? digits : '';
}

const orderItems = () => cartLines().map(({ d, size, ex, q }) => ({ id: d.id, qty: q, ...(size ? { size } : {}), ...(ex?.length ? { extras: ex } : {}) }));

/* Save a WhatsApp order so the restaurant sees it in its dashboard (needs extras-and-whatsapp-orders.sql).
   Never holds up WhatsApp: it runs in the background and a failure is only logged. */
async function logWhatsAppOrder(payload) {
  if (menuSource !== 'supabase' || !supabaseEnabled()) return;
  try {
    const sb = await getSupabase();
    const { error } = await sb.rpc('place_whatsapp_order', payload);
    if (error) console.warn('WhatsApp order not saved:', error.message);
  } catch (e) { console.warn('WhatsApp order not saved:', e); }
}

function sendWhatsApp() {
  keepGuest();
  const g = guest();
  const err = $('#order-err');
  const name = (g.name || '').trim();
  let digits = (g.phone || '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  const address = (g.address || '').trim();
  const fail = (msg, id) => { err.textContent = msg; $(id)?.focus(); };
  if (!name) return fail('Please enter your name.', '#g-name');
  if (digits.length !== 10) return fail('Please enter a 10-digit phone number.', '#g-phone');
  if (address.length < 8) return fail('Please enter your full delivery address.', '#g-address');
  err.textContent = '';
  const lines = cartLines();
  const total = cartTotal();
  const pay = hasPay() ? (g.pay || 'upi') : 'cod';
  const note = ($('#order-note')?.value || '').trim();
  const ref = orderRef();
  const text = [
    `Hi ${data.name}! I'd like to order:`,
    '',
    ...lines.map(({ d, q, size, extras, price }) => `${q} × ${d.name}${size ? ` (${size})` : ''}${extras?.length ? ` ${extrasLabel(extras)}` : ''}: ${rupees(price * q)}`),
    '',
    `*Total: ${rupees(total)}*`,
    '',
    `*Name:* ${name}`,
    `*Phone:* ${digits.replace(/(\d{5})(\d{5})/, '$1 $2')}`,
    `*Deliver to:* ${address.replace(/\s*\n\s*/g, ', ')}`,
    ...(note ? [`*Notes:* ${note}`] : []),
    `*Payment:* ${pay === 'upi' ? 'UPI (paying now, screenshot to follow)' : 'On delivery'}`,
    `Order ref: ${ref}`,
  ].join('\n');
  const url = `https://wa.me/${waPhone()}?text=${encodeURIComponent(text)}`;
  logWhatsAppOrder({ p_slug: slug, p_items: orderItems(), p_name: name, p_phone: digits, p_address: address, p_note: note || null, p_pay: pay, p_ref: ref });
  if (!window.open(url, '_blank')) location.href = url;
  cart.clear();
  saveCart();
  state.orderNote = '';
  state.orderRef = null;
  refreshAllAddControls();
  syncCartBar();
  openSheet(`
    <div class="sheet-body order-status wa-sent">
      <p class="eyebrow">Order ${esc(ref)} · ${esc(rupees(total))}</p>
      <h2 id="sheet-title">Finish in WhatsApp</h2>
      <p class="muted">Your order is ready in WhatsApp. Tap <b>Send</b> there, and ${esc(data.name)} will confirm it in the chat.</p>
      <a class="btn place wa-send" href="${esc(url)}" target="_blank" rel="noopener">${icons.whatsapp}Open WhatsApp again</a>
      ${pay === 'upi' ? payHtml(total, true) : ''}
      <button type="button" class="btn ghost" data-reorder>Back to the menu</button>
    </div>`, { kind: 'wa-sent', replace: true });
  fillPayQr();
}

async function placeOrder() {
  const btn = $('#place-order');
  const err = $('#order-err');
  // No number is fine (takeaway, counter): the order then goes in under the guest's name.
  const typed = ($('#order-table')?.value || '').trim().replace(/^(table|room)\s*/i, '').replace(/[^\w-]/g, '');
  const table = tableNo || (typed ? (placeKind() === 'room' ? roomId(typed) : typed.slice(0, 12)) : '');
  keepGuest();
  const name = (guest().name || '').trim();
  const phone = tenDigits(guest().phone);
  if (!name) { err.textContent = 'Please enter your name.'; $('#g-name')?.focus(); return; }
  if (!phone) { err.textContent = 'Please enter a 10-digit phone number.'; $('#g-phone')?.focus(); return; }
  btn.disabled = true;
  btn.textContent = 'Sending…';
  err.textContent = '';
  try {
    const sb = await getSupabase();
    const { data: res, error } = await sb.rpc('place_order', {
      p_slug: slug,
      p_table: table || null,
      p_items: orderItems(),
      p_note: $('#order-note')?.value || null,
      p_name: name,
      p_phone: phone,
    });
    if (error) throw new Error(error.message.replace(/^.*?:\s*/, '') || 'Could not send your order.');
    saveOrder({ id: res.id, number: res.number, total: res.total, status: 'new', pay: null, table, at: Date.now() });
    cart.clear();
    saveCart();
    state.orderNote = '';
    state.upiAgain = false;
    refreshAllAddControls();
    syncCartBar();
    openOrderStatus(true);
  } catch (e) {
    err.textContent = navigator.onLine === false ? "You're offline. Check your connection and try again." : e.message;
    btn.disabled = false;
    btn.textContent = `Place order · ${fmtPrice(cartTotal())}`;
  }
}

/* ---------- Pay by UPI for table orders (needs supabase/upi-payments.sql) ----------
   The UPI app opens with the restaurant's own UPI ID and the order total filled in, so the money goes straight
   to the restaurant. A UPI app never tells a website whether the payment went through, so the guest taps
   "I've paid" and the staff confirm it on their order board. */
const tableUpiOn = () => UPI_OK.test(data?.payments?.upi || '');
const UPI_APPS = [
  ['gpay', 'GPay'],
  ['phonepe', 'PhonePe'],
  ['paytm', 'Paytm'],
  ['upi', 'Any UPI app'],
];
// Android apps, so each button opens that exact app (a plain upi:// link opens the phone's default UPI app,
// which can be WhatsApp Pay).
const UPI_ANDROID = { gpay: 'com.google.android.apps.nbu.paisa.user', phonepe: 'com.phonepe.app', paytm: 'net.one97.paytm' };
function tableUpiLink(due, app) {
  const p = data.payments;
  const total = due.reduce((a, o) => a + Number(o.total || 0), 0);
  const place = tableNo || due[0]?.table;
  const nums = due.map((o) => o.number).reverse().join('+');
  const q = new URLSearchParams({
    pa: p.upi, pn: (p.name || data.name || '').slice(0, 40), am: total.toFixed(2), cu: 'INR',
    tn: `${(data.name || 'Order').slice(0, 30)} order${due.length > 1 ? 's' : ''} ${nums}${place ? ` ${placeLabel(place)}` : ''}`.slice(0, 60),
  }).toString().replace(/\+/g, '%20').replace(/%40/g, '@');
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/i.test(navigator.userAgent);
  if (android && UPI_ANDROID[app]) {
    return `intent://pay?${q}#Intent;scheme=upi;package=${UPI_ANDROID[app]};end`;
  }
  return {
    gpay: ios ? `gpay://upi/pay?${q}` : `tez://upi/pay?${q}`,
    phonepe: `phonepe://pay?${q}`,
    paytm: `paytmmp://pay?${q}`,
    upi: `upi://pay?${q}`,
  }[app];
}
// Orders the guest can pay for now: not cancelled, not confirmed paid, and not already reported paid
// (unless they said the payment didn't go through).
const dueOrders = (list) => list.filter((o) => orderUnpaid(o) && (o.pay !== 'upi_claimed' || state.upiAgain));
const sumOf = (list) => list.reduce((a, o) => a + Number(o.total || 0), 0);
const numsText = (list) => list.map((o) => `#${o.number}`).reverse().join(' and ');

/** One payment for every unpaid order on this phone, so ordering twice still means paying once. */
function tablePayHtml(list) {
  const live = list.filter((o) => o.status !== 'cancelled');
  if (!live.length) return '';
  const total = esc(rupees(sumOf(live)));
  if (!tableUpiOn()) return `<p class="muted small">Total ${total} · pay at the counter</p>`;
  const due = dueOrders(live);
  if (!due.length) {
    if (live.every((o) => o.pay === 'paid')) return `<p class="upi-done">${icons.check}<span>Paid ${total} by UPI. Thank you!</span></p>`;
    const sent = live.filter((o) => o.pay === 'upi_claimed');
    return `
      <div class="upi-pay sent">
        <p><b>Payment of ${esc(rupees(sumOf(sent)))} sent.</b> The staff will confirm it in a moment.</p>
        <button type="button" class="link-btn" data-upi-again>It didn't go through? Pay again</button>
      </div>`;
  }
  const p = data.payments;
  const amount = esc(rupees(sumOf(due)));
  const tapped = state.upiTapped && due.some((o) => o.id === state.upiTapped);
  return `
    <div class="upi-pay">
      <p class="upi-h">Pay ${amount} by UPI</p>
      <p class="muted small">${due.length > 1 ? `For orders ${esc(numsText(due))}. ` : ''}Opens your UPI app with the amount filled in. Paid to <b>${esc(p.name || data.name || '')}</b> · ${esc(p.upi)}</p>
      <div class="upi-apps">
        ${UPI_APPS.map(([k, l]) => `<a class="btn ${k === 'upi' ? 'ghost' : ''} sm" data-upi-app="${k}" href="${esc(tableUpiLink(due, k))}">${esc(l)}</a>`).join('')}
      </div>
      <button type="button" class="btn ${tapped ? '' : 'ghost'} upi-paid-btn" data-upi-paid>I've paid ${amount}</button>
      <p class="muted small">No UPI? Pay at the counter. <button type="button" class="link-btn" data-copy="${esc(p.upi)}">Copy UPI ID</button></p>
      <p class="upi-err" role="alert"></p>
    </div>`;
}
function rerenderStatus() {
  if ($('#sheet').dataset.kind === 'status') $('#sheet .sheet-scroll').innerHTML = statusHtml(ordersToShow());
}
async function orderPay(o, payState) {
  const sb = await getSupabase();
  const { data: res, error } = await sb.rpc('order_pay', { p_id: o.id, p_state: payState });
  if (error) throw new Error(error.message.replace(/^.*?:\s*/, '') || 'Something went wrong.');
  o.pay = res?.pay ?? payState;
  saveOrder(o);
}
function onUpiApp() {
  // The link itself opens the UPI app; this just tells the staff a UPI payment is on its way.
  const due = dueOrders(ordersToShow());
  if (!due.length) return;
  state.upiTapped = due[0].id;
  for (const o of due) if (!o.pay) orderPay(o, 'upi_pending').catch(() => {});
  setTimeout(rerenderStatus, 400); // "I've paid" turns solid for when they come back
}
async function claimUpiPaid() {
  const due = dueOrders(ordersToShow());
  if (!due.length) return;
  const btn = $('#sheet [data-upi-paid]');
  const err = $('#sheet .upi-err');
  if (btn) { btn.disabled = true; btn.textContent = 'Telling the staff…'; }
  try {
    for (const o of due) await orderPay(o, 'upi_claimed');
    state.upiAgain = false;
    rerenderStatus();
  } catch (e) {
    rerenderStatus();
    const err2 = $('#sheet .upi-err');
    if (err2) err2.textContent = navigator.onLine === false ? "You're offline. Check your connection and try again." : e.message;
  }
}

let statusTimer;
const PAY_TAG = { paid: 'Paid', upi_claimed: 'Payment sent' };
function stepsHtml(o) {
  const at = ['new', 'accepted', 'ready', 'served'].indexOf(o.status);
  return o.status === 'cancelled' ? '' : `<ol class="steps">${['Sent', 'Preparing', 'Ready', !o.table && !tableNo ? 'Collected' : 'Served'].map((l, i) => `<li class="${i <= at ? 'done' : ''}">${i <= at ? icons.check : ''}<span>${l}</span></li>`).join('')}</ol>`;
}
function statusHtml(list) {
  const place = tableNo || list[0]?.table;
  if (list.length <= 1) {
    const o = list[0];
    if (!o) return `<div class="sheet-body order-status"><h2 id="sheet-title">No open orders</h2><button type="button" class="btn ghost" data-reorder>Back to the menu</button></div>`;
    const [title, sub] = statusOf(o);
    return `
    <div class="sheet-body order-status">
      <p class="eyebrow">Order #${esc(o.number)} · ${place ? esc(placeLabel(place)) : 'Takeaway'}</p>
      <h2 id="sheet-title">${esc(title)}</h2>
      <p class="muted">${esc(sub)}</p>
      ${stepsHtml(o)}
      ${tablePayHtml(list)}
      <button type="button" class="btn ghost" data-reorder>Back to the menu</button>
    </div>`;
  }
  return `
    <div class="sheet-body order-status">
      <p class="eyebrow">${list.length} orders${place ? ` · ${esc(placeLabel(place))}` : ''}</p>
      <h2 id="sheet-title">Your orders</h2>
      <ul class="my-orders">${list.map((o) => `
        <li class="mo st-${esc(o.status)}">
          <div class="mo-top"><b>Order #${esc(o.number)}</b><span>${esc(rupees(o.total))}</span></div>
          <p class="mo-st">${esc(statusOf(o)[0])}${tableUpiOn() && PAY_TAG[o.pay] && o.status !== 'cancelled' ? ` · <span class="mo-pay">${PAY_TAG[o.pay]}</span>` : ''}</p>
          ${stepsHtml(o)}
        </li>`).join('')}
      </ul>
      ${tablePayHtml(list)}
      <button type="button" class="btn ghost" data-reorder>Back to the menu</button>
    </div>`;
}

function openOrderStatus(replace = false) {
  if (!ordersToShow().length) return;
  openSheet(statusHtml(ordersToShow()), { kind: 'status', replace });
  clearInterval(statusTimer);
  const done = (o) => o.status === 'cancelled' || (o.status === 'served' && (!tableUpiOn() || o.pay === 'paid'));
  const poll = async () => {
    if (!state.sheetOpen || $('#sheet').dataset.kind !== 'status') return clearInterval(statusTimer);
    if (document.hidden) return;
    const list = ordersToShow();
    let changed = false;
    try {
      const sb = await getSupabase();
      for (const o of list.filter((x) => !done(x))) {
        const { data: st } = await sb.rpc('order_status', { p_id: o.id });
        if (st?.status && (st.status !== o.status || (st.pay ?? null) !== (o.pay ?? null))) {
          o.status = st.status;
          o.pay = st.pay ?? null;
          saveOrder(o);
          changed = true;
        }
      }
    } catch { /* try again next tick */ }
    if (changed) {
      $('#sheet .sheet-scroll').innerHTML = statusHtml(list);
      syncCartBar();
      if (navigator.vibrate && navigator.userActivation?.hasBeenActive) navigator.vibrate(120);
    }
    if (list.every(done)) clearInterval(statusTimer);
  };
  statusTimer = setInterval(poll, 8000);
  poll();
}

/* ---------- Table service: call waiter, ask for the bill, water, cutlery ----------
   Shown to guests who scanned a table code, when the restaurant takes table orders (or switched it on by itself),
   unless the owner switched it off. Requests go to request_service() and ring in the dashboard like orders. */
const SERVICE = [
  { kind: 'bill', label: 'Ask for the bill', icon: 'receipt', sent: 'Your bill is on its way' },
  { kind: 'waiter', label: 'Call waiter', icon: 'bell', sent: 'A waiter is on the way' },
  { kind: 'water', label: 'Ask for water', icon: 'glass', sent: 'Water is on the way' },
  { kind: 'cutlery', label: 'Ask for cutlery', icon: 'cutlery', sent: 'Cutlery is on the way' },
];
function serviceOn() {
  if (!tableNo || !supabaseEnabled() || data.service?.enabled === false) return false;
  return Boolean(data.ordering?.enabled || data.service?.enabled);
}
const serviceKey = (kind) => `svc:${slug}:${tableNo}:${kind}`;
const recentlySent = (kind) => Date.now() - Number(pref.get(serviceKey(kind)) || 0) < 2 * 60e3;
function serviceBtn(x, wide) {
  const sent = recentlySent(x.kind);
  return `<button type="button" class="svc-btn${wide ? ' wide' : ''}${sent ? ' sent' : ''}" data-svc="${x.kind}" ${sent ? 'aria-disabled="true"' : ''}>
    ${sent ? icons.check : icons[x.icon]}<span>${esc(sent ? x.sent : x.label)}</span></button>`;
}
function openService() {
  const [bill, ...rest] = SERVICE;
  openSheet(`
    <div class="sheet-body svc">
      <h2 id="sheet-title">${esc(placeLabel(tableNo))}</h2>
      <p class="muted">Tap and the staff get it straight away.</p>
      <p class="svc-h">Your table</p>
      ${serviceBtn(bill, true)}
      <p class="svc-h">Assistance</p>
      <div class="svc-grid">
        ${rest.map((x) => serviceBtn(x)).join('')}
        ${data.wifi?.ssid ? `<button type="button" class="svc-btn" data-svc-wifi>${icons.wifi}<span>Wi-Fi details</span></button>` : ''}
      </div>
      <p class="svc-err" role="alert"></p>
    </div>`, { kind: 'service' });
  const body = $('.sheet-body.svc');
  body.addEventListener('click', async (e) => {
    if (e.target.closest('[data-svc-wifi]')) return openWifi();
    const btn = e.target.closest('[data-svc]');
    if (!btn || btn.getAttribute('aria-disabled') === 'true') return;
    const x = SERVICE.find((s) => s.kind === btn.dataset.svc);
    const err = $('.svc-err', body);
    err.textContent = '';
    btn.setAttribute('aria-disabled', 'true');
    btn.querySelector('span').textContent = 'Sending…';
    try {
      const sb = await getSupabase();
      const { error } = await sb.rpc('request_service', { p_slug: slug, p_table: tableNo, p_kind: x.kind });
      if (error) throw new Error(error.message.replace(/^.*?:\s*/, '') || 'Could not send that.');
      pref.set(serviceKey(x.kind), String(Date.now()));
      btn.outerHTML = serviceBtn(x, x.kind === 'bill');
      if (navigator.vibrate && navigator.userActivation?.hasBeenActive) navigator.vibrate(60);
    } catch (ex) {
      btn.removeAttribute('aria-disabled');
      btn.querySelector('span').textContent = x.label;
      err.textContent = navigator.onLine === false ? "You're offline. Check your connection and try again."
        : /schema cache|function|permission/i.test(ex.message) ? "Couldn't reach the staff right now. Please ask a waiter." : ex.message;
    }
  });
}

/* ---------- Wi-Fi details ---------- */
function openWifi() {
  const w = data.wifi;
  openSheet(`
    <div class="sheet-body wifi">
      <h2 id="sheet-title">Free Wi-Fi</h2>
      <p class="muted">Tip: the Wi-Fi code on your table card joins automatically. Scan it with your camera.</p>
      <dl>
        <div><dt>Network</dt><dd>${esc(w.ssid)}</dd><button type="button" class="btn ghost sm" data-copy="${esc(w.ssid)}">${icons.copy}Copy</button></div>
        ${w.password ? `<div><dt>Password</dt><dd>${esc(w.password)}</dd><button type="button" class="btn ghost sm" data-copy="${esc(w.password)}">${icons.copy}Copy</button></div>` : '<div><dt>Password</dt><dd>None (open network)</dd></div>'}
      </dl>
    </div>`, { kind: 'wifi' });
}
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); btn.innerHTML = `${icons.check}Copied`; } catch { btn.textContent = 'Press and hold to copy'; }
}

/* ---------- Filter sheet ---------- */
const FILTER_GROUPS = [
  { title: 'Diet', items: [['veg', 'Vegetarian'], ['vegan', 'Vegan'], ['noEgg', 'No egg'], ['nonveg', 'Non-veg']] },
  { title: 'Leave out', items: [['noDairy', 'Dairy'], ['noGluten', 'Gluten'], ['noNuts', 'Nuts'], ['noCoffee', 'Coffee']] },
  { title: 'Drinks', items: [['temp:hot', 'Hot'], ['temp:cold', 'Cold']] },
  { title: 'More', items: [['quick', 'Ready in ≤10 min'], ['notSpicy', 'Not spicy'], ['spicy', 'Spicy'], ['light', 'Light (≤400 kcal)']] },
];

function filterSheetHtml() {
  const f = state.sheetFilters;
  const on = (key) => (key.startsWith('temp:') ? f.temp === key.slice(5) : Boolean(f[key]));
  return `
    <div class="sheet-body filters">
      <h2 id="sheet-title">Filters</h2>
      ${FILTER_GROUPS.map((g) => `
        <fieldset>
          <legend>${g.title}</legend>
          <div class="toggles">${g.items.map(([k, l]) => `<button type="button" class="chip" data-f="${k}" aria-pressed="${on(k)}">${l}</button>`).join('')}</div>
        </fieldset>`).join('')}
      <fieldset>
        <legend>Video</legend>
        <label class="switch"><input type="checkbox" id="autoplay" ${state.autoplay ? 'checked' : ''}><span>Autoplay dish videos</span></label>
        <p class="hint">Videos are always muted and can be paused. Turn this off to save data.</p>
      </fieldset>
      <div class="filter-actions">
        <button type="button" class="link-btn" data-freset>Reset</button>
        <button type="button" class="btn" data-close id="apply">Show ${countMatches()} results</button>
      </div>
    </div>`;
}

function countMatches() {
  const { parsed, filters } = currentFilters();
  return data.dishes.filter((d) => matchDish(d, filters, ctx) && scoreDish(d, parsed.terms, ctx) > 0).length;
}

function openFilters() {
  openSheet(filterSheetHtml(), { kind: 'filters' });
}

function refreshFilterSheet() {
  $$('#sheet [data-f]').forEach((b) => {
    const k = b.dataset.f;
    b.setAttribute('aria-pressed', k.startsWith('temp:') ? state.sheetFilters.temp === k.slice(5) : Boolean(state.sheetFilters[k]));
  });
  const apply = $('#apply');
  if (apply) apply.textContent = `Show ${countMatches()} results`;
  syncChips();
}

function onFilterClick(e) {
  const b = e.target.closest('[data-f]');
  if (b) {
    const k = b.dataset.f;
    const f = state.sheetFilters;
    if (k.startsWith('temp:')) f.temp = f.temp === k.slice(5) ? undefined : k.slice(5);
    else {
      f[k] = !f[k] || undefined;
      if (k === 'veg' && f.veg) f.nonveg = undefined;
      if (k === 'nonveg' && f.nonveg) { f.veg = undefined; f.vegan = undefined; }
      if (k === 'spicy' && f.spicy) f.notSpicy = undefined;
      if (k === 'notSpicy' && f.notSpicy) f.spicy = undefined;
    }
    return refreshFilterSheet();
  }
  if (e.target.closest('[data-freset]')) {
    state.sheetFilters = {};
    refreshFilterSheet();
  }
}

function onFilterInput(e) {
  if (e.target.id === 'autoplay') {
    state.autoplay = e.target.checked;
    pref.set('autoplay', state.autoplay ? '1' : '0');
  }
}

init();
