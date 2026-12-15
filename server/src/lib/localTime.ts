/**
 * Wall-clock time of the business (its time zone, Africa/Casablanca by default), whatever the server's own zone.
 * Used where a person types or reads a day and a time, such as the expected completion of a repair.
 */
const parts = (d: Date, timeZone: string) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, second: Number(p.second) };
};

/** A valid IANA zone, or the default one. */
export function zoneOf(timeZone: string | null | undefined, fallback = 'Africa/Casablanca'): string {
  try {
    if (timeZone) new Intl.DateTimeFormat('en', { timeZone }).format(0);
    return timeZone || fallback;
  } catch {
    return fallback;
  }
}

/** The day (YYYY-MM-DD) and time (HH:mm, 24 h) a moment shows on the business's clocks. */
export function toLocal(d: Date, timeZone: string): { date: string; time: string } {
  const { date, time } = parts(d, timeZone);
  return { date, time };
}

/** The moment the business's clocks show `date` at `time` (HH:mm). Correct across daylight-saving changes. */
export function fromLocal(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const wanted = Date.UTC(y!, mo! - 1, d!, h!, mi!);
  let t = wanted;
  // Two passes: the offset of the zone at the guess, then at the corrected moment.
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(t), timeZone);
    const [py, pmo, pd] = p.date.split('-').map(Number);
    const [ph, pmi] = p.time.split(':').map(Number);
    t += wanted - Date.UTC(py!, pmo! - 1, pd!, ph!, pmi!, p.second);
  }
  return new Date(t);
}
