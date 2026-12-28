/* GST for restaurant and hotel bills (no DOM here, so it can be tested on its own).
   Rules used (from 22 September 2025, "GST 2.0"):
   - Restaurant food and drink: 5% (2.5 + 2.5), no input tax credit. 18% only for a restaurant inside "specified
     premises" (a hotel that charged over ₹7,500 a night for any room last year, or declared itself one).
   - Hotel rooms: 5% up to ₹7,500 a night (the price actually charged, extra bed included), 18% above it.
   - The place of supply for a meal or a stay is where the restaurant or hotel is, so tax is always CGST + SGST
     (UTGST in union territories without a legislature), never IGST, even for a guest from another state.
   - Alcohol for drinking is outside GST: state VAT.
   - A composition dealer or an unregistered business can't charge GST. */

export const STATES = { '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim', 12: 'Arunachal Pradesh', 13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram', 16: 'Tripura', 17: 'Meghalaya', 18: 'Assam', 19: 'West Bengal', 20: 'Jharkhand', 21: 'Odisha', 22: 'Chhattisgarh', 23: 'Madhya Pradesh', 24: 'Gujarat', 26: 'Dadra and Nagar Haveli and Daman and Diu', 27: 'Maharashtra', 29: 'Karnataka', 30: 'Goa', 31: 'Lakshadweep', 32: 'Kerala', 33: 'Tamil Nadu', 34: 'Puducherry', 35: 'Andaman and Nicobar Islands', 36: 'Telangana', 37: 'Andhra Pradesh', 38: 'Ladakh' };
export const stateList = Object.entries(STATES).sort((a, b) => a[1].localeCompare(b[1]));
const UT = ['04', '26', '31', '35', '38']; // union territories without their own SGST law
export const stateTaxName = (code) => (UT.includes(String(code)) ? 'UTGST' : 'SGST');

export const ROOM_LIMIT = 7500;
export const SAC = { food: '996331', roomservice: '996332', room: '996311', other: '9997' };
export const NEEDS_NAME = 50000; // from this taxable value, an unregistered customer's name, address and state are required

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** GSTIN: 2-digit state, PAN, entity number, Z, check character (mod 36). Returns '' when fine, or what's wrong. */
export function gstinError(v) {
  const s = String(v || '').trim().toUpperCase();
  if (s.length !== 15) return 'A GSTIN has 15 characters.';
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(s)) return 'That doesn\'t look like a GSTIN (e.g. 07AAAAA0000A1Z5).';
  if (!STATES[s.slice(0, 2)]) return 'The first two digits aren\'t a state code.';
  const cs = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) { const p = cs.indexOf(s[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  return cs[(36 - (sum % 36)) % 36] === s[14] ? '' : 'Check the GSTIN: one of its characters is wrong.';
}

/**
 * Work out a bill.
 * lines: [{ name, kind: 'food'|'room'|'other'|'liquor', qty, price (each, as entered), gst: number|'auto' }]
 * o: { scheme, inclusive, foodRate, vat, discount: { type: 'pct'|'amt', value }, service (%), roundOff, advance }
 * Tax is worked out per rate on the total, not line by line, so a tax-inclusive bill adds back up to the menu prices.
 */
export function compute(lines, o) {
  const taxed = (o.scheme || 'regular') === 'regular';
  const incl = Boolean(o.inclusive);
  const list = lines.map((l) => ({ ...l, qty: Math.max(0, num(l.qty)), price: Math.max(0, num(l.price)) }))
    .map((l) => ({ ...l, amount: r2(l.qty * l.price) }));
  const gross = r2(list.reduce((a, l) => a + l.amount, 0));
  const dv = Math.max(0, num(o.discount?.value));
  const discount = Math.min(gross, r2(o.discount?.type === 'amt' ? dv : gross * Math.min(100, dv) / 100));
  // The discount is shared across the lines by value; the last line takes the leftover paise.
  let left = discount;
  const live = list.filter((l) => l.amount > 0);
  live.forEach((l, i) => {
    const cut = i === live.length - 1 ? left : Math.min(left, r2(discount * l.amount / gross));
    left = r2(left - cut);
    l.net = r2(l.amount - cut);
  });
  for (const l of list) {
    l.net ??= 0;
    if (!taxed) l.rate = 0;
    else if (l.kind === 'liquor') l.rate = 0;
    else if (l.gst === 'auto' || l.gst == null || l.gst === '') {
      if (l.kind === 'room') {
        const night = l.qty ? l.net / l.qty : 0;
        l.rate = (incl ? night / 1.05 : night) <= ROOM_LIMIT + 0.004 ? 5 : 18;
      } else l.rate = num(o.foodRate ?? 5);
    } else l.rate = num(l.gst);
    l.vat = l.kind === 'liquor' ? Math.max(0, num(o.vat)) : 0;
  }
  const serviceBase = list.filter((l) => l.kind === 'food' || l.kind === 'liquor').reduce((a, l) => a + l.net, 0);
  const service = r2(serviceBase * Math.max(0, Math.min(20, num(o.service))) / 100);

  const groups = new Map();
  const put = (rate, vat, net) => { if (net <= 0) return; const k = `${rate}|${vat}`; const g = groups.get(k) || { gst: rate, vat, net: 0 }; g.net = r2(g.net + net); groups.set(k, g); };
  for (const l of list) put(l.rate, l.kind === 'liquor' ? `v${l.vat}` : '', l.net);
  if (service) put(taxed ? num(o.foodRate ?? 5) : 0, '', service);
  const rates = [...groups.values()].sort((a, b) => a.gst - b.gst || String(a.vat).localeCompare(String(b.vat))).map((g) => {
    const vatRate = g.vat ? num(String(g.vat).slice(1)) : 0;
    const all = g.gst + vatRate;
    const share = (r) => r2(incl ? g.net * r / (100 + all) : g.net * r / 100);
    const cgst = share(g.gst / 2);
    const vat = share(vatRate);
    return { gst: g.gst, taxable: r2(incl ? g.net - 2 * cgst - vat : g.net), cgst, sgst: cgst, vat, vatRate, liquor: Boolean(g.vat) };
  });
  if (!rates.length) rates.push({ gst: 0, taxable: 0, cgst: 0, sgst: 0, vat: 0, vatRate: 0, liquor: false });
  const sum = (k) => r2(rates.reduce((a, x) => a + x[k], 0));
  const exact = r2(sum('taxable') + sum('cgst') + sum('sgst') + sum('vat'));
  const total = o.roundOff === false ? exact : Math.round(exact);
  const advance = Math.min(total, Math.max(0, r2(o.advance)));
  return {
    lines: list, gross, discount, service, rates, taxable: sum('taxable'), gstValue: r2(rates.filter((x) => !x.liquor).reduce((a, x) => a + x.taxable, 0)),
    cgst: sum('cgst'), sgst: sum('sgst'), vat: sum('vat'), roundOff: r2(total - exact), total, advance, due: r2(total - advance),
  };
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const two = (n) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);
const three = (n) => [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : '', two(n % 100)].filter(Boolean).join(' ');
function whole(n) {
  if (!n) return 'Zero';
  const out = [];
  const crore = Math.floor(n / 1e7);
  if (crore) out.push(`${whole(crore)} Crore`);
  const lakh = Math.floor((n % 1e7) / 1e5);
  if (lakh) out.push(`${two(lakh)} Lakh`);
  const th = Math.floor((n % 1e5) / 1e3);
  if (th) out.push(`${two(th)} Thousand`);
  if (n % 1e3) out.push(three(n % 1e3));
  return out.join(' ');
}
/** 1234567.5 → "Rupees Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven and Fifty Paise only" */
export function inWords(v) {
  const p = Math.round(num(v) * 100);
  const paise = p % 100;
  return `Rupees ${whole(Math.floor(p / 100))}${paise ? ` and ${two(paise)} Paise` : ''} only`;
}

export const SCHEMES = [
  ['regular', 'Registered for GST (regular)', 'Tax invoice'],
  ['composition', 'Composition scheme', 'Bill of supply'],
  ['none', 'Not registered for GST', 'Bill'],
];
export const docTitle = (scheme) => ({ regular: 'Tax Invoice', composition: 'Bill of Supply' })[scheme] || 'Bill';
/** The bill number's prefix: letters, digits and dashes, 4 at most, so prefix/2627/00001 stays within 16 characters. */
export const cleanPrefix = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 4);
