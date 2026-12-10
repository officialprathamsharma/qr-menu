// Supabase Edge Function: invite-manager
// Called from the dashboard's Outlets tab by an outlet's owner (or a NomNom super admin).
//   POST { slug, email }  →  { status: 'invited' | 'linked', email, welcome_url, expires, email_sent }
// - Checks the caller owns the outlet (public.owns_outlet).
// - Makes the same 7-day welcome link as invite-owner (menu.heynomnom.in/admin/?welcome=<token>), so the manager
//   chooses a password and lands in that outlet's dashboard. Uses the same two email templates.
// - Adds the login to public.menu_members for that outlet. A manager never becomes the menu's owner.
// Needs supabase/outlets.sql. Deploy: Supabase dashboard → Edge Functions → New function "invite-manager", paste, Deploy.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const DASHBOARD = 'https://menu.heynomnom.in/admin/';
const MENU = 'https://menu.heynomnom.in/';
const VALID_DAYS = 7;
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sha256(text: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  let slug = '';
  let email = '';
  try {
    const b = await req.json();
    slug = String(b.slug || '');
    email = String(b.email || '').trim().toLowerCase();
  } catch { /* handled below */ }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'Enter a valid email address.' }, 400);

  const url = Deno.env.get('SUPABASE_URL')!;
  const asCaller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
  });
  const { data: owns, error: ownErr } = await asCaller.rpc('owns_outlet', { p_slug: slug });
  if (ownErr || !owns) return json({ error: 'Only the owner can invite managers to this outlet.' }, 403);
  const { data: caller } = await asCaller.auth.getUser();

  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  const { data: menu } = await admin.from('menus').select('slug, owner_id, outlet_label, data, brands(name)').eq('slug', slug).maybeSingle();
  if (!menu) return json({ error: 'No outlet with that link name.' }, 404);
  // deno-lint-ignore no-explicit-any
  const brandName = (menu as any).brands?.name || menu.data?.name || slug;
  const restaurant = menu.outlet_label ? `${brandName} · ${menu.outlet_label}` : brandName;

  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(Date.now() + VALID_DAYS * 86400e3);
  const expires = expiresAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const welcomeUrl = `${DASHBOARD}?welcome=${token}`;
  const meta = {
    restaurant, slug, menu_url: `${MENU}?r=${slug}`, dashboard_url: DASHBOARD,
    welcome_url: welcomeUrl, welcome_expires: expires, welcome_days: VALID_DAYS, role: 'manager',
  };

  let userId = '';
  let status: 'invited' | 'linked' = 'invited';
  let emailSent = true;
  const limited = (m: string) => /only request this after|rate limit|too many/i.test(m);
  const inv = await admin.auth.admin.inviteUserByEmail(email, { redirectTo: DASHBOARD, data: meta });
  if (inv.error) {
    if (!/already|registered|exists/i.test(inv.error.message) && !limited(inv.error.message)) return json({ error: inv.error.message }, 502);
    const found = await admin.auth.admin.generateLink({ type: 'magiclink', email });
    if (found.error || !found.data.user) return json({ error: found.error?.message || 'Could not find that login.' }, 502);
    userId = found.data.user.id;
    status = 'linked';
    const upd = await admin.auth.admin.updateUserById(userId, { user_metadata: { ...(found.data.user.user_metadata || {}), ...meta } });
    if (upd.error) return json({ error: upd.error.message }, 502);
    if (limited(inv.error.message)) emailSent = false;
    else {
      const sent = await admin.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: DASHBOARD } });
      if (sent.error && !limited(sent.error.message)) return json({ error: sent.error.message }, 502);
      if (sent.error) emailSent = false;
    }
  } else {
    userId = inv.data.user.id;
  }
  if (userId === menu.owner_id) return json({ error: 'That email is the owner. Owners already see every outlet.' }, 400);

  const { error: mErr } = await admin.from('menu_members')
    .upsert({ slug, user_id: userId, role: 'manager', invited_by: caller?.user?.id || null }, { onConflict: 'slug,user_id' });
  if (mErr) return json({ error: `Run supabase/outlets.sql first (${mErr.message})` }, 500);

  await admin.from('welcome_links').delete().eq('slug', slug).eq('email', email).eq('kind', 'manager');
  const { error: wlErr } = await admin.from('welcome_links').insert({
    token_hash: await sha256(token), slug, email, user_id: userId, expires_at: expiresAt.toISOString(), kind: 'manager',
  });
  if (wlErr) return json({ error: wlErr.message }, 500);
  return json({ status, email, welcome_url: welcomeUrl, expires, email_sent: emailSent });
});
