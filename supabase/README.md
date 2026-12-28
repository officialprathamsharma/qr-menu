# Pilot backend (Supabase, free tier)

Without this, the dashboard runs in **demo mode**, where edits and uploads stay in the browser they were made in.
With it, restaurant owners sign in at `/admin/`, and their menu, photos and videos are saved online and shown to every guest.

The free tier covers a pilot comfortably: 500 MB database, 1 GB file storage, 5 GB bandwidth a month, 50 MB per file.
Videos use the most bandwidth. Ask owners for 720p clips under about 15 MB.

## One-time setup (about 10 minutes)

1. Create a project at <https://supabase.com> (free plan). Pick the region closest to your guests, e.g. **Mumbai (ap-south-1)**.
2. **SQL Editor → New query**: paste [`schema.sql`](schema.sql) and run it. Then do the same with
   [`orders.sql`](orders.sql) (table ordering: orders table, `place_order` function, live updates).
3. **Project Settings → API**: copy the **Project URL** and the **anon public** key into
   [`assets/js/config.js`](../assets/js/config.js):
   ```js
   export const CONFIG = {
     supabaseUrl: 'https://xxxx.supabase.co',
     supabaseAnonKey: 'eyJ…',
     mediaBucket: 'menu-media',
   };
   ```
   The anon key is meant to be public. Row Level Security in `schema.sql` controls what it can do.
   **Never** put the `service_role` key in the site.
4. **Authentication → URL Configuration**: set the Site URL to your dashboard, e.g.
   `https://menu.heynomnom.in/admin/`, so password-reset emails link back to it.
5. Commit and push. GitHub Pages redeploys in about a minute.

## Onboarding a restaurant (super admin)

One-time: run [`admin.sql`](admin.sql) (makes the login that owns the `demo` menu a super admin) and deploy
[`functions/invite-owner`](functions/invite-owner/index.ts) and [`functions/welcome-link`](functions/welcome-link/index.ts)
as Edge Functions, and run [`welcome-links.sql`](welcome-links.sql).

1. Sign in at `https://menu.heynomnom.in/admin/`. Super admins land on **Partners**: every restaurant with its status,
   dish/video/photo counts, owner contact and last sign-in, menu link and main QR code (PNG poster or SVG).
2. **Add restaurant**: name, link name (the `?r=` slug), owner's email, phone and city.
3. Build the menu: **Import a menu** (Excel, CSV or a Zomato link), **Start from sample** (`data/<slug>.json` if it
   exists, otherwise `data/demo.json`) or **Blank menu**, then **Save & publish** (you're asked to confirm).
4. After the first publish the dashboard offers to send the owner's **welcome email** (also on each partner card).
   It's sent from info@heynomnom.in and links to `/admin/?welcome=…`, a NomNom link that works for **7 days** (the
   email says until when). Opening it swaps it for a fresh one-time Supabase token, so it never goes stale; the token
   is only used when the owner submits their new password, so email link scanners can't use it up. The owner chooses
   a password and lands straight in their dashboard; afterwards the link says "already set, sign in below".
   Re-sending replaces the old link. After sending, the dialog shows the link with **Copy** and **Send on WhatsApp**.
   Supabase allows one email per address per minute; a quicker re-send still makes a new link, just without an email.
   - Email templates (Authentication → Emails): **Invite user** (new logins) and **Magic link** (existing logins)
     use `{{ .Data.welcome_url }}` and `{{ .Data.welcome_expires }}`. **Reset password** links to
     `/admin/?token_hash=…&type=recovery` and lasts 24 hours (Email OTP expiration = 86400 s, Supabase's maximum).
5. Main QR: `https://menu.heynomnom.in/?r=<slug>`. Table QR cards: open the menu → **Tables & QR**
   (`?r=<slug>&t=<table number>`).

**Pause menu** (on each partner card, e.g. when a restaurant hasn't paid): after you confirm, the menu link and every
QR code (main and table cards) show "Menu unavailable" and table ordering stops. Nothing is deleted. The owner can still
sign in and sees a "paused" banner. Paused restaurants are listed in their own **Paused** section below the active
ones. **Resume menu** turns everything back on. Needs
[`pause-and-cleanup.sql`](pause-and-cleanup.sql) (run once).

**Archive** (on each partner card, e.g. a restaurant that left): it moves to an **Archived** section at the bottom,
and its menu link, QR codes and ordering are off, as with a pause. From there, **Restore** makes it live again, and
**Delete for good** (type the link name to confirm) removes the menu, its photos and videos, partner details and
orders. The owner's login is kept. Needs [`archive.sql`](archive.sql) (run once, after pause-and-cleanup.sql).

Paused and archived menus stay off even in a browser where you're signed in to the dashboard.

**WhatsApp Ordering** (switch on each partner card, e.g. for cloud kitchens): guests add dishes to a cart, enter
their name, phone and delivery address, and **Send order on WhatsApp** opens WhatsApp addressed to the restaurant with
the order, total, their details and an order ref. At checkout they can choose **Pay now by UPI** (a QR with the amount
filled in from the restaurant's UPI ID, a "Pay in a UPI app" button, or the restaurant's own uploaded QR image) or
**Pay on delivery**. Turning it on uses the owner's phone from Details as the WhatsApp number; the owner (or you) can
change it, add a UPI ID, a payment QR image and a note for guests in the menu's **Orders** tab, then Save & publish.
If table ordering is also on, it wins everywhere (generic QR included): guests enter a table or room number, orders go
to the dashboard and nothing goes to WhatsApp. Only super admins can turn it
on or off: [`whatsapp-ordering.sql`](whatsapp-ordering.sql) (run once) keeps the switch as it was when an owner
publishes. Stored in `menus.data.whatsappOrdering` `{ enabled, phone, upi, qr, note }`.

**Table service** (guests at a table QR, `&t=`): a bell button and a "Table 5 · Service" chip open a drawer with Ask for
the bill, Call waiter, Ask for water, Ask for cutlery and the Wi-Fi details. Requests go through `request_service()`
(the same open request isn't repeated; 12 per table every 10 minutes at most) and show in the dashboard's Orders tab as
"Tables asking for you", ringing like orders until someone taps Done. On by default where table ordering is on; the
Orders tab has a Table service switch (`menus.data.service.enabled`). Needs [`service-requests.sql`](service-requests.sql).

**UPI payments for table orders** (Orders tab → UPI payments: the owner's own UPI ID, `menus.data.payments.upi`): after
ordering, the guest's order screen offers GPay, PhonePe, Paytm and "Any UPI app" buttons (on Android each opens that exact app) that open the app with that
UPI ID and the order total filled in, so the money goes straight to the restaurant (free: no gateway). A UPI app never
tells a website whether a payment went through, so the guest taps "I've paid" (`order_pay()`), the order card shows
"Says paid by UPI: please check" and rings, and staff tap **Mark paid** after checking their UPI app. Guests can't mark
an order paid; only the owner's login or a super admin can. Needs
[`upi-payments.sql`](upi-payments.sql). Use a business UPI ID: UPI apps often block website payments to personal IDs. A guest who orders more than once sees all
their orders from that phone (kept 12 hours) and pays the unpaid ones in one UPI payment.

**Guest name and phone** (table orders): the cart asks for both (remembered on the guest's phone); they show on the order
card (tap to call), the KOT, alerts and the CSV export. Needs [`guest-details.sql`](guest-details.sql) (run once, after
sizes.sql; it replaces `place_order`).

**Orders without a table** (main QR, takeaway): the table or room number is optional; the order then shows as
"Takeaway" with the guest's name. Needs [`takeaway-orders.sql`](takeaway-orders.sql) (run once, after
extras-and-whatsapp-orders.sql and push.sql; it replaces `place_order`).

**Printing**: every order has Print; **Auto-print** (Orders tab, saved per device) prints each new order by itself. For
no print dialog, the Orders tab offers a Windows launcher and a Mac command that open Chrome with `--kiosk-printing`
(set the slip printer as the default). Phones and tablets always show the print dialog.

**Push alerts**: "Turn on alerts on this device" in the Orders tab subscribes the device (Chrome/Edge on computers and
Android; iPhone/iPad only after Add to Home Screen). New orders and table requests then pop up even with the dashboard
closed. Needs [`push.sql`](push.sql) (with its keys filled in, never committed) and the
[`send-push`](functions/send-push/index.ts) Edge Function (JWT verification on). The VAPID public key is in
`assets/js/config.js`.

Editing a partner's menu always asks first, shows a banner while you edit, and asks again before publishing or
switching table ordering. Owners still only see their own restaurant.

### Email (Authentication → Emails)
- **SMTP Settings**: host `smtp.zoho.in`, port 465, username `pratham@heynomnom.in` (a Zoho app password),
  sender `info@heynomnom.in`, name NomNom.
- **Templates → Invite user / Reset password**: NomNom-branded; buttons link to
  `https://menu.heynomnom.in/admin/?token_hash={{ .TokenHash }}&type=invite` (or `type=recovery`).

## Brands with several outlets (outlets.sql + invite-manager)

1. **SQL Editor** → run `outlets.sql` (after every other file here; it is safe to run again). It adds brands, outlet
   labels, approval and branch managers, and replaces the owner-only access rules with `can_edit(slug)`
   (super admin, the outlet's owner, the brand's owner, or a manager of that outlet).
2. **Edge Functions** → New function `invite-manager`, paste `functions/invite-manager/index.ts`, Deploy.
   Also redeploy `invite-owner` (it now keeps managers' invite links when the owner is re-invited).

How it works:
- An owner opens **Outlets** in their dashboard → **Add an outlet** (a copy of this outlet's menu, or empty, then import).
  The first time, their restaurant becomes a brand; its link name is the brand link, `menu.heynomnom.in/?b=<slug>`,
  for Instagram. Old QR codes keep opening the first outlet.
- New outlets are **pending**: guests can't open them and they aren't on the brand link. Approve them in
  **Partners** (filter "Waiting for approval" → **Approve outlet**). Bill each outlet, or set the brand's bulk deal
  under **Brand & deal**.
- Copied outlets share photo and video files; publishing one outlet never deletes files another still uses.

## Staff logins (staff-access.sql + invite-manager)

Run [`staff-access.sql`](staff-access.sql) once, after outlets.sql. Owners add people in **Staff** and pick a role
(Server / kitchen, Cashier, Manager) or tick exactly what they can do: orders, sold out, items, bills, insights, menu
settings. A person sees only those tabs of that one outlet, and the database checks the same access with `can_do(slug, perm)`.
Only the owner can add staff, change bill details or change the UPI ID. Managers invited before this file keep everything
they had; a new invite starts with orders and sold out only.

## Bills (bills.sql)

Run [`bills.sql`](bills.sql) once, after staff-access.sql. The owner fills in **Bills → Bill details** (legal name,
address, GSTIN, tax rates, number prefix); then anyone with bills access makes a GST bill from a table's or room's orders,
or from scratch, and prints it (A4 or 80 mm slip) or downloads it as HTML.

- Numbers run without gaps per outlet and financial year (`HAM/2627/00001`, 16 characters at most). A bill can't be edited
  or deleted: cancel it (its number stays used) and make a new one.
- Rates: food 5% (18% for "specified premises"), rooms 5% up to ₹7,500 a night and 18% above, alcohol VAT set by the
  owner. All sales are intra-state (CGST + SGST/UTGST): the place of supply is the restaurant or hotel. `admin/gst.js`
  does the maths and `issue_bill()` checks it again.
- Not covered: e-invoices (IRN) for businesses over ₹5 crore billing other businesses, and credit notes.

## Demo account

The `demo` store (`?r=demo`, "Little Bean Café", 21 items) belongs to the project owner's login and is for showing
the dashboard to prospects. Edits there never affect a real restaurant's menu.

## Import from a link (Edge Function)

`functions/import-menu/index.ts` powers the dashboard's **Import → From a listing link**. It is deployed as the
`import-menu` Edge Function (Supabase dashboard → Edge Functions → Deploy a new function → Via editor, then paste the
file). It only fetches Zomato, AirMenus, EazyDiner and Swiggy Dineout pages.

- **Zomato**: the full item list (name, category, price, description, veg/non-veg) and item photos, for restaurants
  with online ordering. When the import is applied, each photo is downloaded through the same function (its
  `{ image }` mode, Zomato image servers only), resized in the browser like any upload (≤1280 px WebP plus a small card
  copy) and saved in the restaurant's own `photos/` folder, so the menu never loads images from Zomato or AirMenus. Items that
  already have a photo keep it, and photos that can't be copied are left empty to add by hand.
- **AirMenus** (any `airmenus.in/<restaurant>/…` link): every item with its category, price (sale price when one is
  on; for size options the lowest, with the options added to the description), description, veg/egg mark, photo,
  tag (e.g. "Must try" becomes a badge) and stock (out-of-stock items come in as unavailable), from AirMenus's public
  menu API. A dish listed in two categories is imported once. Photos are copied like Zomato's.
- **EazyDiner / Dineout**: these sites only publish photos of the printed menu, so the dashboard shows those photos for
  the owner to copy into the spreadsheet template.
- Only import a restaurant's listing with that restaurant's permission, and expect these sites to change their pages
  or block requests now and then; the spreadsheet import always works.

**Sizes** (500 g / 1 kg, Small / Large, Regular / Big): a dish can have `sizes: [{ label, price, available? }]`.
Guests see “from ₹…”, tap Add, and pick a size; the cart, WhatsApp message and table order show it. The dashboard's
item editor has a Sizes block, and **Items → Combine sizes** finds entries that are one dish in different sizes
(“Cake (500 g)”, “Cake (1 kg)”, “Cupcake” / “Cupcake (Big)”, also across sub-categories of one section) and merges
them. Imports do this automatically, a spreadsheet **Size** column is understood, and AirMenus size options come in
as sizes. Table orders price sizes on the server: run [`sizes.sql`](sizes.sql) once (it replaces `place_order`).

Spreadsheet and link imports: an item without a veg/non-veg mark is imported as veg, and no prep time is guessed
(guests only see a prep time the restaurant gave).

## How data flows

- Guest menu: reads `menus.data` for the slug. If Supabase is unreachable or the row is empty, it falls back to
  `data/<slug>.json`.
- Dashboard: **Save & publish** writes the whole menu JSON. Photos are resized in the browser (max 1280 px, WebP)
  before upload. Videos upload as-is, up to 50 MB.
- Files are stored as `menu-media/<slug>/{photos,videos,brand}/…`. Owners can only write inside their own folder.
- Item videos can be up to 15 seconds; longer clips are refused at upload with a note to trim them.
- Clean-up: after each **Save & publish**, files in `<slug>/` that the published menu no longer uses are deleted
  (a replaced or removed photo/video goes straight away; unused uploads that were never published go after a day).
