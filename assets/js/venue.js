/* Venue types: how a restaurant takes orders. Set by NomNom when the partner is added (Partners → Details),
   stored in the menu as menu.venueType so the guest page and the dashboard behave to match.
   Rooms on QR codes are written "room-104"; tables are plain ("7", "Patio 1"). */
export const VENUE_TYPES = [
  ['restaurant', 'Restaurant / café', 'Dine-in tables'],
  ['hotel', 'Hotel / stay', 'Room service only'],
  ['hotel_restaurant', 'Hotel with restaurant', 'Rooms and dine-in tables'],
  ['delivery', 'Cloud kitchen / delivery', 'No dine-in: orders by WhatsApp'],
];
export const venueType = (m) => (VENUE_TYPES.some(([k]) => k === m?.venueType) ? m.venueType : 'restaurant');
export const venueLabel = (t) => VENUE_TYPES.find(([k]) => k === t)?.[1] || VENUE_TYPES[0][1];
export const hasRooms = (m) => ['hotel', 'hotel_restaurant'].includes(venueType(m));
export const hasTables = (m) => ['restaurant', 'hotel_restaurant'].includes(venueType(m));
export const isRoom = (t, m) => /^room/i.test(String(t || '').trim()) || (venueType(m) === 'hotel' && Boolean(String(t || '').trim()));
/** The value put on a room's QR code and order: "104" → "room-104". */
export const roomId = (label) => `room-${String(label).trim().replace(/^room[\s-]*/i, '').replace(/[^\w-]/g, '')}`.slice(0, 12);
/** "7" → "Table 7", "room-104" → "Room 104"; at a hotel (rooms only) a plain "104" is "Room 104". */
export function placeLabel(t, m) {
  const s = String(t ?? '').trim();
  if (!s) return '';
  if (/^room/i.test(s)) return `Room ${s.replace(/^room[\s-]*/i, '')}`;
  if (venueType(m) === 'hotel') return `Room ${s}`;
  return /^\d+$/.test(s) ? `Table ${s}` : s;
}
/** Where an order came from: 'whatsapp', 'room', 'table', or 'takeaway' (sent without a table or room number). */
export const orderKind = (o, m) => (o.source === 'whatsapp' ? 'whatsapp' : !String(o.table_no || '').trim() ? 'takeaway' : isRoom(o.table_no, m) ? 'room' : 'table');
