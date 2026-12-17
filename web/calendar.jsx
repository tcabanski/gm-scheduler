import { useEffect, useRef, useState } from 'react';
import { Temporal } from '@js-temporal/polyfill';
import { Badge, Check, State, useLoad } from './common.jsx';
import './calendar.css';

const date = (value) => Temporal.PlainDate.from(value);
function calendarDate(query) {
  const values = query.getAll('date');
  if (values.length !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(values[0])) return '';
  try { return date(values[0]).toString(); } catch { return ''; }
}
const minute = 60_000;
const clock = { hour: 'numeric', minute: '2-digit' };
const zoned = (ms, zone) => Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone);
const crossesOffset = (from, to, zone) => zoned(from, zone).offsetNanoseconds !== zoned(to, zone).offsetNanoseconds;
const tickLabel = new Intl.DateTimeFormat(undefined, { hour: 'numeric', timeZone: 'UTC' });
const session = (row) => row.number == null ? (row.skipped ? 'Skipped' : 'Unnumbered') : `Session ${row.number}`;
const filters = ['skipped', 'paused', 'setup'];
export function calendarContext(search) {
  const query = new URLSearchParams(search);
  const date = calendarDate(query);
  const requested = query.get('show')?.split(',') ?? [];
  const show = filters.filter(flag => requested.includes(flag)).join(',');
  return { ...(date && { date }), ...(show && { show }) };
}
const monthLabel = (day) => day.toLocaleString(undefined, { month: 'long' });
const outside = (day, min, max) => day < min || day > max;
const clamp = (day, min, max) => day < min ? min : day > max ? max : day;
const flags = (row) => [row.status === 'ended' ? 'archived' : row.status !== 'active' && row.status,
  row.extra && 'extra', row.number != null && row.skipped && 'skipped'].filter(Boolean);

function campaignHue(id) {
  let hash = 0;
  for (const char of String(id)) hash = (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0;
  return (hash * 137.508) % 360;
}

function calendarDay(day, zone, rows) {
  const midnight = day.toZonedDateTime(zone);
  const start = midnight.epochMilliseconds;
  const end = day.add({ days: 1 }).toZonedDateTime(zone).epochMilliseconds;
  const transition = midnight.getTimeZoneTransition('next');
  const repeated = transition && transition.epochMilliseconds < end
    ? (transition.subtract({ nanoseconds: 1 }).offsetNanoseconds - transition.offsetNanoseconds) / 60e9
    : 0;
  const position = (ms) => {
    if (ms === start && midnight.hour === 0 && midnight.minute === 0) return 0;
    if (ms === end) return 1440;
    const local = zoned(ms, zone);
    const wall = local.hour * 60 + local.minute + local.second / 60 + local.millisecond / 60_000;
    // Share the repeated hour between both occurrences so the fall-back timeline stays monotonic.
    if (repeated > 0) {
      const elapsed = (ms - transition.epochMilliseconds) / minute;
      if (elapsed >= -repeated && elapsed < repeated) {
        return transition.hour * 60 + transition.minute + (elapsed + repeated) / 2;
      }
    }
    return wall;
  };
  const slots = rows.flatMap((row) => {
    if (row.end <= start || row.start >= end || start === end) return [];
    const from = Math.max(start, row.start);
    const to = Math.min(end, row.end);
    return [{ row, from, to, left: position(from), right: position(to) }];
  });
  return { day, slots, clockChange: end - start !== 1440 * minute };
}

function SessionDialog({ row, zone, context, close }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current.showModal(); }, []);
  const options = { ...clock, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: zone };
  const short = new Intl.DateTimeFormat(undefined, { ...options, timeZoneName: 'short' });
  const zoneName = (ms) => short.formatToParts(ms).find((part) => part.type === 'timeZoneName')?.value;
  const startName = zoneName(row.start);
  const endName = zoneName(row.end);
  const format = !startName || !endName || (startName === endName && crossesOffset(row.start, row.end, zone))
    ? new Intl.DateTimeFormat(undefined, { ...options, timeZoneName: 'shortOffset' }) : short;
  return (
    <dialog ref={dialog} className="calendar-dialog panel" aria-labelledby="calendar-session" onClose={close}>
      <p className="eyebrow">{session(row)}</p>
      <h2 id="calendar-session">{row.name}</h2>
      {row.title && <h3>{row.title}</h3>}
      {row.teaser && <p className="calendar-teaser">{row.teaser}</p>}
      <div className="actions">{[row.status === 'active' && 'active', ...flags(row)].filter(Boolean).map((flag) => <Badge key={flag} status={flag} />)}</div>
      <dl>
        <dt>GM</dt><dd>{row.gm || '—'}</dd>
        <dt>When · {zone}</dt><dd>{format.format(row.start)} – {format.format(row.end)}</dd>
        <dt>Duration</dt><dd>{row.duration} minutes</dd>
      </dl>
      <div className="actions">
        <a className="button primary" href={`/campaigns/${encodeURIComponent(row.campaignId)}?${new URLSearchParams({ around: row.id, ...context })}`}
          onClick={() => dialog.current.close()}>View in campaign</a>
        <form method="dialog"><button autoFocus>Close</button></form>
      </div>
    </dialog>
  );
}

function Timeline({ week, zone, included, open }) {
  const rows = week.rows
    .filter((row) => filters.every((flag) => included[flag] || (flag === 'skipped' ? !row.skipped : row.status !== flag)))
    .map((row) => {
      const start = Temporal.Instant.from(row.startsAt).epochMilliseconds;
      return { ...row, start, end: start + row.duration * minute };
    })
    .sort((a, b) => a.start - b.start);
  const monday = date(week.monday);
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = monday.add({ days: i });
    return calendarDay(day, zone, day.toString() > week.maxDate ? [] : rows);
  });
  const slots = days.flatMap((day) => day.slots);
  const firstHour = slots.reduce((hour, slot) => Math.min(hour, Math.floor(slot.left / 60)), slots.length ? 23 : 8);
  const lastHour = slots.reduce((hour, slot) => Math.max(hour, Math.ceil(slot.right / 60)), slots.length ? firstHour + 1 : 20);
  const step = Math.ceil((lastHour - firstHour) / 7);
  const percent = (minutes) => (minutes / 60 - firstHour) / (lastHour - firstHour) * 100;
  const ticks = [];
  for (let hour = firstHour; hour + step <= lastHour; hour += step) ticks.push(hour);
  ticks.push(lastHour);
  const time = new Intl.DateTimeFormat(undefined, { ...clock, timeZone: zone });
  const withOffset = new Intl.DateTimeFormat(undefined, { ...clock, timeZone: zone, timeZoneName: 'shortOffset' });
  return (
    <div className="calendar-board">
      <div className="calendar-ruler" aria-hidden="true">
        <span>{rows.length} {rows.length === 1 ? 'session' : 'sessions'}</span>
        <div>
          {ticks.map((hour) => <span key={hour} style={{ left: `${percent(hour * 60)}%` }}>{tickLabel.format(hour * 3600000)}</span>)}
        </div>
      </div>
      {days.map(({ day, slots, clockChange }) => {
        const iso = day.toString();
        const current = iso === week.today;
        const unavailable = outside(iso, week.minDate, week.maxDate);
        const lanes = [];
        const events = slots.map(({ row, from, to, left, right }) => {
          const barStart = percent(left);
          const barEnd = percent(right);
          // Reserve room for short labels and touch targets without inflating the duration stripe.
          const start = Math.min(barStart, 72);
          const end = Math.max(barEnd, start + 28);
          let lane = lanes.findIndex((edge) => edge <= start);
          if (lane === -1) lane = lanes.length;
          lanes[lane] = end;
          const notes = [...flags(row), from > row.start && 'continued', to < row.end && 'continues'].filter(Boolean).join(' · ');
          const display = crossesOffset(from, to, zone) ? withOffset : time;
          const range = `${display.format(from)}–${display.format(to)}`;
          const name = `${row.name} · ${session(row)}`;
          const description = [name, row.title, range, notes].filter(Boolean).join(' · ');
          return (
            <button key={row.id} className="calendar-slot" type="button"
              title={description} aria-label={description} onClick={() => open(row)}
              style={{
                '--slot-left': `${start}%`, '--slot-width': `${end - start}%`, '--lane': lane,
                '--bar-left': `${(barStart - start) / (end - start) * 100}%`,
                '--bar-width': `${(barEnd - barStart) / (end - start) * 100}%`,
                '--hue': campaignHue(row.campaignId),
              }}>
              <span className="calendar-slot-name"><strong>{row.name}</strong><span>{session(row)}</span></span>
              {row.title && <span className="calendar-slot-title">{row.title}</span>}
              <small>{range}{notes && ` · ${notes}`}</small>
            </button>
          );
        });
        return (
          <section key={iso} aria-labelledby={`calendar-${iso}`} className="calendar-day" data-today={current} data-outside={unavailable}>
            <h3 id={`calendar-${iso}`}>
              <time dateTime={iso} aria-current={current ? 'date' : undefined}>
                <strong>{day.toLocaleString(undefined, { weekday: 'long' })}</strong>
                <span>{day.toLocaleString(undefined, { month: 'short', day: 'numeric' })}</span>
              </time>
              {current && <small>Today</small>}
              {unavailable && <small>Outside date range</small>}
              {clockChange && <small>Clock change</small>}
            </h3>
            <div className="calendar-track" style={{ '--lanes': Math.max(1, lanes.length) }}>
              {ticks.slice(1, -1).map((hour) => <i key={hour} aria-hidden="true" style={{ left: `${percent(hour * 60)}%` }} />)}
              {events.length ? events : !unavailable && <span className="calendar-empty quiet">No visible sessions</span>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function CalendarWeek({ api, zone, initial }) {
  const [origin] = useState(() => calendarContext(location.search));
  const [anchor, setAnchor] = useState(() => origin.date ? clamp(origin.date, initial.minDate, initial.maxDate) : '');
  const [included, setIncluded] = useState(() =>
    Object.fromEntries((origin.show?.split(',') ?? []).map(flag => [flag, true])),
  );
  const show = filters.filter(flag => included[flag]).join(',');
  useEffect(() => {
    const url = new URL(location.href);
    if (anchor) url.searchParams.set('date', anchor);
    else url.searchParams.delete('date');
    if (show) url.searchParams.set('show', show);
    else url.searchParams.delete('show');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }, [anchor, show]);
  const [selected, select] = useState(null);
  const state = useLoad(async () => ({
    anchor, week: anchor ? await api(`/admin/calendar?date=${anchor}`) : initial,
  }), [anchor]);
  const { today, minDate, maxDate } = state.value?.week ?? initial;
  const view = date(anchor || today);
  const monday = view.subtract({ days: view.dayOfWeek - 1 });
  const sunday = monday.add({ days: 6 });
  const first = date(minDate);
  const last = date(maxDate);
  const minMonth = minDate.slice(0, 7);
  const maxMonth = maxDate.slice(0, 7);
  const months = Array.from({ length: 12 }, (_, i) => date({ year: view.year, month: i + 1, day: 1 }));
  const jump = (day) => setAnchor(clamp(day.toString(), minDate, maxDate));
  const jumpYear = (year) => {
    const target = date({ year, month: view.month, day: 1 }).toString().slice(0, 7);
    jump(date(`${clamp(target, minMonth, maxMonth)}-01`));
  };
  const label = (day) => day.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const visible = state.value && state.value.anchor !== anchor ? { loading: true } : state;
  return (
    <>
      <div className="calendar-controls panel">
        <div className="actions">
          <button onClick={() => jump(monday.subtract({ days: 7 }))} disabled={monday.toString() <= minDate}>Previous week</button>
          <button onClick={() => jump(date(today))} disabled={!outside(today, monday.toString(), sunday.toString())}>This week</button>
          <button onClick={() => jump(monday.add({ days: 7 }))} disabled={sunday.toString() >= maxDate}>Next week</button>
        </div>
        <div className="actions">
          <label>Month <select aria-label="Month" value={view.month} onChange={(e) => jump(months[Number(e.target.value) - 1])}>
            {months.map((month) => <option key={month.month} value={month.month} disabled={outside(month.toString().slice(0, 7), minMonth, maxMonth)}>{monthLabel(month)}</option>)}
          </select></label>
          <label>Year <select aria-label="Year" value={view.year} onChange={(e) => jumpYear(Number(e.target.value))}>
            {Array.from({ length: last.year - first.year + 1 }, (_, i) => <option key={first.year + i}>{first.year + i}</option>)}
          </select></label>
        </div>
        <fieldset className="actions calendar-filters">
          <legend>Also show</legend>
          {filters.map((flag) => <Check key={flag} label={flag} checked={!!included[flag]}
            onChange={(e) => setIncluded({ ...included, [flag]: e.target.checked })} />)}
        </fieldset>
      </div>
      <div className="calendar-heading">
        <h2 aria-live="polite">{label(monday)} – {label(sunday)}</h2>
        <span className="quiet">{zone}</span>
      </div>
      <State state={visible}>
        {({ week }) => <Timeline week={week} zone={zone} included={included} open={select} />}
      </State>
      {selected && <SessionDialog row={selected} zone={zone}
        context={{ date: view.toString(), ...(show && { show }) }} close={() => select(null)} />}
    </>
  );
}

export function Calendar({ api, zone }) {
  const state = useLoad(() => api('/admin/calendar'), [zone]);
  return (
    <div className="admin-calendar">
      <header className="hero">
        <h1>Campaign calendar</h1>
      </header>
      <State state={state}>{(initial) => <CalendarWeek api={api} zone={zone} initial={initial} />}</State>
    </div>
  );
}
