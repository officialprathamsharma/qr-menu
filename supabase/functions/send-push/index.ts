// NomNom send-push: delivers web push alerts to a restaurant's dashboard devices.
// Called by the database (push_notify, on every new order / table request) with the x-push-secret header, or by a
// signed-in dashboard user with { test: true, slug } to send a test alert to their own devices.
// Keys come from private.push_config through the push_config() function (service role only). Deploy with
// "Enforce JWT verification" on; the database sends the anon key as its bearer token.
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-push-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
  const { data: cfg, error: cfgErr } = await admin.rpc('push_config');
  if (cfgErr || !cfg?.vapid_private) return json({ error: 'Push is not set up' }, 500);

  let body: { slug?: string; title?: string; body?: string; tag?: string; test?: boolean };
  try { body = await req.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const slug = String(body.slug || '');
  if (!slug) return json({ error: 'slug required' }, 400);

  let query = admin.from('push_subscriptions').select('endpoint, p256dh, auth').eq('slug', slug);
  let payload: Record<string, string>;
  if (body.test) {
    // A signed-in user testing their own devices.
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: u } = await admin.auth.getUser(token);
    if (!u?.user) return json({ error: 'Sign in first' }, 401);
    query = query.eq('user_id', u.user.id);
    payload = { title: 'NomNom alerts are working', body: 'New orders and table requests will pop up here.', tag: 'nomnom-test' };
  } else {
    if (req.headers.get('x-push-secret') !== cfg.push_secret) return json({ error: 'Not allowed' }, 403);
    payload = { title: String(body.title || 'NomNom'), body: String(body.body || ''), tag: String(body.tag || '') };
  }
  payload.url = '/admin/';

  const { data: subs, error } = await query;
  if (error) return json({ error: error.message }, 500);
  webpush.setVapidDetails('mailto:info@heynomnom.in', cfg.vapid_public, cfg.vapid_private);

  let sent = 0;
  const gone: string[] = [];
  await Promise.all((subs || []).map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload),
        { TTL: 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) gone.push(s.endpoint); // the device unsubscribed or the browser was reset
    }
  }));
  if (gone.length) await admin.from('push_subscriptions').delete().in('endpoint', gone);
  return json({ sent, removed: gone.length, devices: subs?.length || 0 });
});
