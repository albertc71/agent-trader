// Standard five-field cron: minute, hour, day of month, month, day of week. Each field is *, a
// number, a range a-b, a step */n or a-b/n or a/n, or a comma list of those; months and weekdays
// also take their three-letter English names, and weekday 7 is Sunday as 0 is. When both the day of
// month and the day of week are restricted, a day matching either one fires, as in Vixie cron and
// its descendants. The @ shortcuts and the seconds and year fields some schedulers add are refused.

export class CronError extends Error {}

export interface Cron {
  source: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  // Whether the day-of-month and day-of-week fields were *, which decides how they combine.
  anyDay: boolean;
  anyWeekday: boolean;
}

const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WEEKDAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

interface FieldSpec { name: string; min: number; max: number; names?: string[]; namesFrom?: number }

const FIELDS: FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, namesFrom: 1 },
  { name: 'day of week', min: 0, max: 7, names: WEEKDAY_NAMES, namesFrom: 0 },
];

function value(text: string, spec: FieldSpec): number {
  const upper = text.toUpperCase();
  if (spec.names) {
    const at = spec.names.indexOf(upper);
    if (at >= 0) return at + spec.namesFrom!;
  }
  if (!/^\d+$/.test(text)) throw new CronError(`The ${spec.name} field has "${text}", which is not a number${spec.names ? ' or a name' : ''}`);
  const number = Number(text);
  if (number < spec.min || number > spec.max) throw new CronError(`The ${spec.name} field has ${number}, outside ${spec.min} to ${spec.max}`);
  return number;
}

function parseField(text: string, spec: FieldSpec): Set<number> {
  const out = new Set<number>();
  if (text === '') throw new CronError(`The ${spec.name} field is empty`);
  for (const item of text.split(',')) {
    if (item === '') throw new CronError(`The ${spec.name} field has an empty list item`);
    const [range, stepText, extra] = item.split('/');
    if (extra !== undefined) throw new CronError(`The ${spec.name} field has two steps in "${item}"`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new CronError(`The ${spec.name} field's step in "${item}" must be a whole number from 1`);
      step = Number(stepText);
    }
    let low: number;
    let high: number;
    if (range === '*') { low = spec.min; high = spec.max; } else if (range.includes('-')) {
      const parts = range.split('-');
      if (parts.length !== 2) throw new CronError(`The ${spec.name} field has a range "${range}" that cannot be read`);
      low = value(parts[0], spec); high = value(parts[1], spec);
      if (low > high) throw new CronError(`The ${spec.name} field's range ${range} runs backwards`);
    } else {
      low = value(range, spec);
      // a/n runs from a to the field's end.
      high = stepText !== undefined ? spec.max : low;
    }
    for (let n = low; n <= high; n += step) out.add(n);
  }
  return out;
}

export function parseCron(source: string): Cron {
  if (typeof source !== 'string') throw new CronError('The schedule must be text');
  const text = source.trim();
  if (text.startsWith('@')) throw new CronError('Shortcuts such as @daily are not taken; write the five fields');
  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new CronError(`A schedule has five fields (minute, hour, day of month, month, day of week); this one has ${text === '' ? 0 : fields.length}`);
  const [minutes, hours, days, months, weekdaysRaw] = fields.map((field, i) => parseField(field, FIELDS[i]));
  const weekdays = new Set([...weekdaysRaw].map(day => day % 7));
  return { source: fields.join(' '), minutes, hours, days, months, weekdays, anyDay: fields[2] === '*' || fields[2] === '*/1', anyWeekday: fields[4] === '*' || fields[4] === '*/1' };
}

export interface LocalMinute { year: number; month: number; day: number; weekday: number; hour: number; minute: number }

export function matches(cron: Cron, at: LocalMinute): boolean {
  if (!cron.minutes.has(at.minute) || !cron.hours.has(at.hour) || !cron.months.has(at.month)) return false;
  const dayOk = cron.days.has(at.day);
  const weekdayOk = cron.weekdays.has(at.weekday);
  if (cron.anyDay && cron.anyWeekday) return true;
  if (cron.anyDay) return weekdayOk;
  if (cron.anyWeekday) return dayOk;
  return dayOk || weekdayOk;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string) {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    formatters.set(zone, format);
  }
  return format;
}

export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone === '') return false;
  try { formatter(zone); return true; } catch { return false; }
}

// The wall-clock minute a moment shows in a time zone.
export function localMinute(ms: number, zone: string): LocalMinute {
  const parts = Object.fromEntries(formatter(zone).formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  const year = Number(parts.year), month = Number(parts.month), day = Number(parts.day);
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(), hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

// How far the zone's wall clock runs ahead of UTC at a moment, in whole minutes.
function offsetMinutes(ms: number, zone: string): number {
  const local = localMinute(ms, zone);
  const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  return Math.round((wall - Math.floor(ms / MINUTE_MS) * MINUTE_MS) / MINUTE_MS);
}

const DAY_MS = 24 * HOUR_MS;

// A fast reader of the wall-clock minute in a zone. A zone's offset changes at most once in a UTC day,
// so a day whose first and last minutes share an offset is read by arithmetic; a day where it changes
// is read minute by minute through Intl.
function zoneClock(zone: string) {
  const days = new Map<number, number | null>();
  // The first minute of a clock-change day that shows the day's last offset.
  const changes = new Map<number, number>();
  function offsetAt(ms: number) {
    const day = Math.floor(ms / DAY_MS);
    let offset = days.get(day);
    if (offset === undefined) {
      const first = offsetMinutes(day * DAY_MS, zone);
      offset = first === offsetMinutes(day * DAY_MS + DAY_MS - MINUTE_MS, zone) ? first : null;
      if (days.size >= 4096) days.clear();
      days.set(day, offset);
    }
    return offset;
  }
  function read(ms: number) {
    const offset = offsetAt(ms);
    if (offset === null) return localMinute(ms, zone);
    const wall = new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS + offset * MINUTE_MS);
    return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate(), weekday: wall.getUTCDay(), hour: wall.getUTCHours(), minute: wall.getUTCMinutes() };
  }
  // The end of the span of constant offset holding `ms`: the clock change later that UTC day, if
  // any, else the next UTC day, whose offset may differ from this one's from its first minute.
  function offsetHoldsUntil(ms: number): number {
    const day = Math.floor(ms / DAY_MS);
    const next = (day + 1) * DAY_MS;
    if (offsetAt(ms) !== null) return next;
    let change = changes.get(day);
    if (change === undefined) {
      // A binary search over the day's minutes: the day's first minute shows the earlier offset
      // and its last the later one, with the one change between them.
      const later = offsetMinutes(next - MINUTE_MS, zone);
      let before = day * DAY_MS;
      let after = next - MINUTE_MS;
      while (after - before > MINUTE_MS) {
        const middle = before + Math.floor((after - before) / MINUTE_MS / 2) * MINUTE_MS;
        if (offsetMinutes(middle, zone) === later) after = middle;
        else before = middle;
      }
      change = after;
      if (changes.size >= 4096) changes.clear();
      changes.set(day, change);
    }
    return ms < change ? change : next;
  }
  return { read, offsetAt, offsetHoldsUntil };
}

export function localizer(zone: string): (ms: number) => LocalMinute {
  return zoneClock(zone).read;
}

// Overlapping schedule windows share UTC day offsets, never the fires of a particular cron.
const clocks = new Map<string, ReturnType<typeof zoneClock>>();
function clockFor(zone: string) {
  let clock = clocks.get(zone);
  if (!clock) { clock = zoneClock(zone); clocks.set(zone, clock); }
  return clock;
}

// Every moment from `from` up to, not including, `to` at which the cron fires in the zone, each on a
// whole minute. A wall-clock time the zone skips when its clocks go forward does not fire, and one it
// repeats when they go back fires each time it is shown.
export function fireTimes(cron: Cron, zone: string, from: number, to: number, limit = Infinity): number[] {
  const out: number[] = [];
  const clock = clockFor(zone);
  const minutes = [...cron.minutes].sort((a, b) => a - b);
  let ms = Math.ceil(from / MINUTE_MS) * MINUTE_MS;
  // The end of the span of constant offset that held at the last skip. Every later moment before it
  // lies in the same span, so the clock is asked again only once the scan passes it.
  let holdsUntil = -Infinity;
  while (ms < to && out.length < limit) {
    const at = clock.read(ms);
    if (matches(cron, at)) { out.push(ms); ms += MINUTE_MS; continue; }
    // Skips to the next wall-clock minute that could match: the next hour when this hour is not listed,
    // else the next listed minute. The wall clock keeps pace only while the zone's offset holds, so a
    // skip stops where the offset may change and reads the wall clock again there. Pacific/Chatham
    // changes inside an hour, at 02:45 and 03:45: a skip across the change would pass wall times
    // shown just after it.
    let step = 1;
    if (!cron.hours.has(at.hour)) step = 60 - at.minute;
    else {
      const next = minutes.find(m => m > at.minute);
      step = next === undefined ? 60 - at.minute : next - at.minute;
    }
    if (ms >= holdsUntil) holdsUntil = clock.offsetHoldsUntil(ms);
    ms = Math.min(ms + step * MINUTE_MS, holdsUntil);
  }
  return out;
}

// The latest fire at or before `at`, looking back no further than `lookbackMs`; null when none.
export function lastFireAtOrBefore(cron: Cron, zone: string, at: number, lookbackMs: number): number | null {
  const clock = clockFor(zone);
  for (let ms = Math.floor(at / MINUTE_MS) * MINUTE_MS; ms >= at - lookbackMs; ms -= MINUTE_MS) {
    const local = clock.read(ms);
    if (matches(cron, local)) return ms;
    // An unlisted hour cannot contain a fire. The offset is known to be constant only
    // within this UTC day, and on clock-change days every minute still needs checking.
    if (!cron.hours.has(local.hour) && clock.offsetAt(ms) !== null) {
      ms = Math.max(ms - local.minute * MINUTE_MS, Math.floor(ms / DAY_MS) * DAY_MS);
    }
  }
  return null;
}

const WEEKDAY_WORDS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_WORDS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const two = (n: number) => String(n).padStart(2, '0');
function list(words: string[]): string {
  return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}
// Consecutive runs written as ranges: 1,2,3,5 reads "1 to 3 and 5".
function runs(values: number[], word: (n: number) => string): string {
  const parts: string[] = [];
  for (let i = 0; i < values.length;) {
    let j = i;
    while (j + 1 < values.length && values[j + 1] === values[j] + 1) j++;
    parts.push(j - i >= 2 ? `${word(values[i])} to ${word(values[j])}` : j === i ? word(values[i]) : `${word(values[i])} and ${word(values[j])}`);
    i = j + 1;
  }
  return list(parts);
}
const sorted = (set: ReadonlySet<number>) => [...set].sort((a, b) => a - b);

// A plain-English reading of the cron, such as "At 11:00 and 15:00, Monday to Friday".
export function describeCron(cron: Cron): string {
  const minutes = sorted(cron.minutes);
  const hours = sorted(cron.hours);
  let time: string;
  if (minutes.length === 60 && hours.length === 24) time = 'Every minute';
  else if (minutes.length === 60) time = `Every minute during ${runs(hours, h => `${two(h)}:00-${two(h)}:59`)}`;
  else if (hours.length === 24) time = `Every hour at ${list(minutes.map(m => `:${two(m)}`))}`;
  else if (minutes.length * hours.length <= 6) time = `At ${list(hours.flatMap(h => minutes.map(m => `${two(h)}:${two(m)}`)))}`;
  else time = `At ${list(minutes.map(m => `:${two(m)}`))} past each hour of ${runs(hours, h => `${two(h)}:00`)} (${hours.length} hours)`;
  const weekdays = sorted(cron.weekdays);
  const weekdayText = weekdays.length === 5 && weekdays.join() === '1,2,3,4,5' ? 'Monday to Friday' : runs(weekdays, d => WEEKDAY_WORDS[d]);
  const dayText = `on day ${runs(sorted(cron.days), String)} of the month`;
  let days: string;
  if (cron.anyDay && cron.anyWeekday) days = 'every day';
  else if (cron.anyDay) days = weekdayText;
  else if (cron.anyWeekday) days = dayText;
  else days = `${dayText}, and on ${weekdayText}`;
  const months = sorted(cron.months);
  const monthText = months.length === 12 ? '' : `, in ${runs(months, m => MONTH_WORDS[m - 1])}`;
  return `${time}, ${days}${monthText}`;
}
