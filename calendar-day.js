// All boards use the same Pacific calendar. Building a timezone formatter
// for every row costs much more than formatting the date itself.
const zone = 'America/Los_Angeles';
let display, numeric;

export function catalogDay(now = Date.now()) {
  display ||= new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'numeric', day: 'numeric', year: '2-digit' });
  return display.format(now);
}

export function pacificIsoDay(now = Date.now()) {
  numeric ||= new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = numeric.formatToParts(new Date(now));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
