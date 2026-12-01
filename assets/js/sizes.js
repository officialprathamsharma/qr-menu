/* Dish sizes (500 g / 1 kg, Small / Large, Regular / Big …).
   A dish with sizes keeps one entry in the menu: dish.sizes = [{ label, price, available? }], sorted by price,
   and dish.price is the lowest. Imported menus often list each size as its own item, e.g.
   "Choco Truffle Cake (1 kg)" and "Choco Truffle Cake (Small, 500 grams)": findSizeGroups() spots those and
   mergeSizeGroups() turns each group into one dish. */

const UNIT = String.raw`(?:kgs?|kilo(?:gram)?s?|g|gm|gms|gr|grams?|ml|l|ltrs?|litres?|liters?|lbs?|oz|pcs?|pieces?|slices?|bowls?|inch(?:es)?|in|"|cm|people|persons?|pax|servings?|tins?|jars?|boxes?|cups?|scoops?|shots?)`;
const WORD = '(?:small|medium|regular|large|big|mini|half|full|single|double|triple|petite|grande|tall|venti|family|personal|kids?)';
// A parenthesis/bracket counts as a size only if every word in it belongs to the size vocabulary.
const SIZE_TOKEN = new RegExp(String.raw`^(?:\d+(?:\.\d+)?\s*${UNIT}|${WORD}|serves\s*\d+|\d+(?:\.\d+)?|and|&|x|-)$`, 'i');
const TAIL_UNIT = new RegExp(String.raw`[\s-]*(\d+(?:\.\d+)?\s*${UNIT})\s*$`, 'i'); // "Viral Cookie Tin 550g"
const TAIL_WORD = new RegExp(String.raw`[\s-]+(${WORD})\s*$`, 'i'); // "Lemon Cupcake Big" (only at the very end)

const tidy = (s) => s.replace(/\s+/g, ' ').replace(/\s*[,·-]\s*$/, '').trim();

/** Neat size label: "500 grams" → "500 g", "1 kg", "small" → "Small". */
export function niceSize(raw) {
  return tidy(String(raw))
    .split(/\s*,\s*/)
    .map((part) => part
      .replace(/(\d+(?:\.\d+)?)\s*(?:grams?|gms?|gm|gr|g)\b/i, '$1 g')
      .replace(/(\d+(?:\.\d+)?)\s*(?:kgs?|kilo(?:gram)?s?)\b/i, '$1 kg')
      .replace(/(\d+(?:\.\d+)?)\s*(?:ltrs?|litres?|liters?|l)\b/i, '$1 L')
      .replace(/(\d+(?:\.\d+)?)\s*ml\b/i, '$1 ml')
      .replace(/(\d+(?:\.\d+)?)\s*(?:pcs?|pieces?)\b/i, (m, n) => `${n} ${Number(n) === 1 ? 'piece' : 'pieces'}`)
      .replace(/(\d+(?:\.\d+)?)\s*(?:inch(?:es)?|in|")(?=\s|$)/i, '$1"')
      .replace(/^[a-z]/, (c) => c.toUpperCase()))
    .join(', ');
}

/** Split "Choco Truffle Cake (Small, 500 grams)" into { base: "Choco Truffle Cake", size: "Small, 500 g" }. size is '' if none. */
export function splitSize(name) {
  const s = String(name || '').trim();
  const bracket = s.match(/^(.*?)\s*[([]\s*([^()[\]]*?)\s*[)\]]\s*$/);
  if (bracket) {
    const words = bracket[2].split(/[\s,/]+/).filter(Boolean);
    // Keep number+unit together ("500 grams" is two words but one token).
    const joined = bracket[2].replace(/(\d)\s+(?=[a-z"])/gi, '$1').split(/[\s,/]+/).filter(Boolean);
    if (words.length && joined.every((w) => SIZE_TOKEN.test(w.replace(/(\d)([a-z"])/i, '$1 $2')) || SIZE_TOKEN.test(w)) && !joined.every((w) => /^\d+$/.test(w))) {
      return { base: tidy(bracket[1]), size: niceSize(bracket[2]) };
    }
  }
  const u = s.match(TAIL_UNIT);
  if (u && u.index > 2) return { base: tidy(s.slice(0, u.index)), size: niceSize(u[1]) };
  const w = s.match(TAIL_WORD);
  if (w && w.index > 2 && !/^(double|triple)$/i.test(w[1])) return { base: tidy(s.slice(0, w.index)), size: niceSize(w[1]) };
  return { base: s, size: '' };
}

const keyOf = (base) => base.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

/** Groups of 2+ dishes in the same category that are one dish in different sizes. Each group is
    { base, category, members: [{ id, name, size, price }] } with members sorted by price. */
export function findSizeGroups(dishes) {
  const by = new Map();
  for (const d of dishes || []) {
    if (d.sizes?.length) continue; // already has sizes
    const { base, size } = splitSize(d.name);
    // Same section is enough: menus often file sizes under sub-categories ("Cakes · 1 kg" / "Cakes · Small Cakes").
    const top = String(d.category || '').split(' · ')[0];
    const k = `${top}||${keyOf(base)}`;
    if (!by.has(k)) by.set(k, { base, category: d.category, members: [] });
    by.get(k).members.push({ id: d.id, name: d.name, size, price: Number(d.price) || 0 });
  }
  const groups = [];
  for (const g of by.values()) {
    if (g.members.length < 2) continue;
    const sized = g.members.filter((m) => m.size);
    if (!sized.length) continue; // same name twice, no sizes: not ours to merge
    if (g.members.length - sized.length > 1) continue; // more than one unsized entry: ambiguous
    // An entry with no size in its name often has it in its category ("Cupcakes (Small)", "Cakes (1 kg)").
    for (const m of g.members) {
      if (m.size) continue;
      const cat = String(dishes.find((d) => d.id === m.id)?.category || '').split(' · ').pop();
      m.size = splitSize(cat).size || 'Regular';
    }
    const labels = new Set(g.members.map((m) => m.size.toLowerCase()));
    if (labels.size !== g.members.length) continue; // two entries with the same size: leave alone
    g.category = g.members[0] && dishes.find((d) => d.id === g.members[0].id)?.category; // stays where it first appears
    g.keepId = g.members[0].id;
    g.members.sort((a, b) => a.price - b.price);
    groups.push(g);
  }
  return groups;
}

/** Merge the given groups in place. The cheapest entry stays (its id, so links and order history keep working);
    photos/videos/tags come from whichever entry has them. Returns the number of entries removed. */
export function mergeSizeGroups(menu, groups) {
  let removed = 0;
  for (const g of groups) {
    const ds = g.members.map((m) => menu.dishes.find((d) => d.id === m.id)).filter(Boolean);
    if (ds.length < 2) continue;
    const keep = ds.find((d) => d.id === g.keepId) || ds[0];
    ds.splice(ds.indexOf(keep), 1);
    ds.unshift(keep);
    const withVideo = ds.find((d) => d.video);
    const withPhoto = ds.find((d) => d.image);
    keep.name = g.base;
    keep.sizes = g.members.map((m) => {
      const d = ds.find((x) => x.id === m.id);
      return { label: m.size, price: m.price, ...(d?.available === false ? { available: false } : {}) };
    });
    keep.price = Math.min(...keep.sizes.map((s) => s.price));
    keep.available = keep.sizes.some((s) => s.available !== false);
    if (!keep.video && withVideo) keep.video = withVideo.video;
    if (!keep.image && withPhoto) { keep.image = withPhoto.image; if (withPhoto.thumb) keep.thumb = withPhoto.thumb; }
    if (!keep.description) keep.description = ds.find((d) => d.description)?.description || '';
    keep.tags = [...new Set(ds.flatMap((d) => d.tags || []))];
    keep.badges = [...new Set(ds.flatMap((d) => d.badges || []))];
    const gone = new Set(ds.slice(1).map((d) => d.id));
    menu.dishes = menu.dishes.filter((d) => !gone.has(d.id));
    removed += gone.size;
    // Point everything that referenced a merged entry at the one that stays.
    for (const s of menu.sections || []) if (Array.isArray(s.order)) s.order = [...new Set(s.order.map((id) => (gone.has(id) ? keep.id : id)))];
    for (const d of menu.dishes) if (d.pairings) d.pairings = d.pairings.map((p) => (gone.has(p.dishId) ? { ...p, dishId: keep.id } : p)).filter((p, i, a) => p.dishId !== d.id && a.findIndex((q) => q.dishId === p.dishId) === i);
    if (menu.hero?.dishId && gone.has(menu.hero.dishId)) menu.hero.dishId = keep.id;
  }
  return removed;
}

/** The size entry for a label, or the first one. */
export const sizeOf = (d, label) => (d?.sizes?.length ? d.sizes.find((s) => s.label === label) || null : null);
