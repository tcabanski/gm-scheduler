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
const filterLabels = ['Skipped sessions', 'Paused campaigns', 'Setup campaigns'];
const views = ['timeline', 'agenda'];
export function calendarContext(search) {
  const query = new URLSearchParams(search);
  const date = calendarDate(query);
  const requested = query.get('show')?.split(',') ?? [];
  const show = filters.filter(flag => requested.includes(flag)).join(',');
  const view = query.get('view');
  return { ...(date && { date }), ...(show && { show }), ...(views.includes(view) && { view }) };
}
const monthLabel = (day) => day.toLocaleString(undefined, { month: 'long' });
const outside = (day, min, max) => day < min || day > max;
const clamp = (day, min, max) => day < min ? min : day > max ? max : day;
const campaignStatus = (row) => row.status === 'ended' ? 'archived' : row.status;
const flags = (row) => [campaignStatus(row), row.extra && 'extra', row.skipped && 'skipped'].filter(Boolean);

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
  useEffect(() => {
    dialog.current.showModal();
    dialog.current.querySelector('h2').focus({ preventScroll: true });
    dialog.current.scrollTop = 0;
  }, []);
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
      <h2 id="calendar-session" tabIndex={-1}>{row.name}</h2>
      <div className="actions">{flags(row).map((flag) => <Badge key={flag} status={flag} />)}</div>
      <dl>
        <dt>When · {zone}</dt><dd>{format.format(row.start)} – {format.format(row.end)}</dd>
        <dt>Duration</dt><dd>{row.duration} minutes</dd>
        <dt>GM</dt><dd>{row.gm || '—'}</dd>
      </dl>
      {row.title && <h3>{row.title}</h3>}
      {row.teaser && <p className="calendar-teaser">{row.teaser}</p>}
      <div className="actions">
        <a className="button primary" href={`/campaigns/${encodeURIComponent(row.campaignId)}?${new URLSearchParams({ around: row.id, ...context })}`}
          onClick={() => dialog.current.close()}>View in campaign</a>
        <form method="dialog"><button>Close</button></form>
      </div>
    </dialog>
  );
}

function CalendarBoard({ week, zone, included, open, mode }) {
  const visible = (row) => filters.every((flag) => included[flag] || (flag === 'skipped' ? !row.skipped : row.status !== flag));
  const rows = week.rows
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
  const shown = rows.filter(visible);
  const slots = days.flatMap((day) => day.slots.filter(({ row }) => visible(row)));
  const firstHour = slots.reduce((hour, slot) => Math.min(hour, Math.floor(slot.left / 60)), slots.length ? 23 : 8);
  const lastHour = slots.reduce((hour, slot) => Math.max(hour, Math.ceil(slot.right / 60)), slots.length ? firstHour + 1 : 20);
  const step = Math.ceil((lastHour - firstHour) / 7);
  const percent = (minutes) => (minutes / 60 - firstHour) / (lastHour - firstHour) * 100;
  const ticks = [];
  for (let hour = firstHour; hour + step <= lastHour; hour += step) ticks.push(hour);
  if (ticks.length > 1 && lastHour - ticks.at(-1) < step / 2) ticks.pop();
  ticks.push(lastHour);
  const time = new Intl.DateTimeFormat(undefined, { ...clock, timeZone: zone });
  const withOffset = new Intl.DateTimeFormat(undefined, { ...clock, timeZone: zone, timeZoneName: 'shortOffset' });
  return (
    <>
      <p className="calendar-summary" role="status">
        <strong>{shown.length} {shown.length === 1 ? 'entry' : 'entries'}</strong> · {rows.length - shown.length} hidden by filters
      </p>
      {!shown.length && <p className="panel">{rows.length ? 'All entries are hidden. Turn on the filters to see them.' : 'No games scheduled this week.'}</p>}
      <div className={`calendar-board ${mode}`}>
        {mode === 'timeline' && <div className="calendar-ruler" aria-hidden="true">
          <span>Day</span><span>Campaign &amp; session</span>
          <div>
            {ticks.map((hour) => <span key={hour} style={{ left: `${percent(hour * 60)}%` }}>{tickLabel.format(hour * 3600000)}</span>)}
          </div>
        </div>}
      {days.map(({ day, slots, clockChange }) => {
        const iso = day.toString();
        const current = iso === week.today;
        const unavailable = outside(iso, week.minDate, week.maxDate);
        // ponytail: one row per occurrence keeps names readable; pack lanes only if density demands it.
        const events = slots.filter(({ row }) => visible(row)).map(({ row, from, to, left, right }) => {
          const notes = [row.extra && 'extra', from > row.start && 'continued', to < row.end && 'continues'].filter(Boolean).join(' · ');
          const display = crossesOffset(from, to, zone) ? withOffset : time;
          const range = `${display.format(from)}–${display.format(to)}`;
          const name = `${row.name} · ${session(row)}`;
          const status = campaignStatus(row);
          const description = [name, status, row.title, range, row.number != null && row.skipped && 'skipped', notes].filter(Boolean).join(' · ');
          return (
            <button key={row.id} className="calendar-slot" type="button"
              title={description} aria-label={description} onClick={() => open(row)}
              style={{
                '--bar-left': `${percent(left)}%`,
                '--bar-width': `${percent(right) - percent(left)}%`,
                '--hue': campaignHue(row.campaignId),
              }}>
              <span className="calendar-slot-name">
                <strong>{row.name}</strong>
                <span className="calendar-slot-meta">
                  {row.number == null && row.skipped ? null : <span>{session(row)}</span>}
                  <Badge status={status} />
                  {row.skipped && <Badge status="skipped" />}
                </span>
                {row.title && <span className="calendar-slot-title">{row.title}</span>}
                <small>{range}{notes && ` · ${notes}`}</small>
              </span>
              {mode === 'timeline' && <span className="calendar-track" aria-hidden="true">
                {ticks.slice(1, -1).map((hour) => <i key={hour} style={{ left: `${percent(hour * 60)}%` }} />)}
                <span className="calendar-duration" />
              </span>}
            </button>
          );
        });
        if (mode === 'agenda' && !events.length) return null;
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
            <div className="calendar-events">
              {events.length ? events : <span className="calendar-empty quiet">{unavailable ? 'Outside date range' : slots.length ? 'Hidden by filters' : 'No games'}</span>}
            </div>
          </section>
        );
      })}
      </div>
    </>
  );
}

function CalendarWeek({ api, zone, initial }) {
  const [origin] = useState(() => calendarContext(location.search));
  const [anchor, setAnchor] = useState(() => origin.date ? clamp(origin.date, initial.minDate, initial.maxDate) : '');
  const [included, setIncluded] = useState(() =>
    Object.fromEntries((origin.show?.split(',') ?? []).map(flag => [flag, true])),
  );
  const show = filters.filter(flag => included[flag]).join(',');
  const [defaultMode] = useState(() => matchMedia('(max-width: 760px)').matches ? 'agenda' : 'timeline');
  const [preferred, setPreferred] = useState(origin.view || '');
  const mode = preferred || defaultMode;
  const [jumpOpen, setJumpOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => {
    const url = new URL(location.href);
    if (anchor) url.searchParams.set('date', anchor);
    else url.searchParams.delete('date');
    if (show) url.searchParams.set('show', show);
    else url.searchParams.delete('show');
    if (preferred) url.searchParams.set('view', preferred);
    else url.searchParams.delete('view');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }, [anchor, show, preferred]);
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
      <header className="calendar-heading">
        <div><h1>Campaign calendar</h1><p className="quiet">{zone} · Read-only</p></div>
        <div className="calendar-views" role="group" aria-label="Calendar view">
          {views.map((value) => <button key={value} aria-pressed={mode === value} onClick={() => setPreferred(value === defaultMode ? '' : value)}>{value === 'timeline' ? 'Timeline' : 'Agenda'}</button>)}
        </div>
      </header>
      <div className="calendar-controls panel">
        <div className="calendar-datebar">
          <button aria-label="Previous week" onClick={() => jump(monday.subtract({ days: 7 }))} disabled={monday.toString() <= minDate}>‹</button>
          <h2 aria-live="polite">{label(monday)} – {label(sunday)}</h2>
          <button aria-label="Next week" onClick={() => jump(monday.add({ days: 7 }))} disabled={sunday.toString() >= maxDate}>›</button>
        </div>
        <div className="calendar-tools">
          <button onClick={() => jump(date(today))} disabled={!outside(today, monday.toString(), sunday.toString())}>This week</button>
          <button className="calendar-expand" aria-expanded={jumpOpen} aria-controls="calendar-jump" onClick={() => setJumpOpen(!jumpOpen)}>Jump to</button>
          <button className="calendar-expand" aria-expanded={filtersOpen} aria-controls="calendar-filters" onClick={() => setFiltersOpen(!filtersOpen)}>Filters ({filters.filter(flag => included[flag]).length})</button>
        </div>
        <div id="calendar-jump" className="calendar-jump" data-expanded={jumpOpen}>
          <label>Month <select aria-label="Month" value={view.month} onChange={(e) => jump(months[Number(e.target.value) - 1])}>
            {months.map((month) => <option key={month.month} value={month.month} disabled={outside(month.toString().slice(0, 7), minMonth, maxMonth)}>{monthLabel(month)}</option>)}
          </select></label>
          <label>Year <select aria-label="Year" value={view.year} onChange={(e) => jumpYear(Number(e.target.value))}>
            {Array.from({ length: last.year - first.year + 1 }, (_, i) => <option key={first.year + i}>{first.year + i}</option>)}
          </select></label>
        </div>
        <fieldset id="calendar-filters" className="calendar-filters" data-expanded={filtersOpen}>
          <legend>Also show</legend>
          {filters.map((flag, i) => <Check key={flag} label={filterLabels[i]} checked={!!included[flag]}
            onChange={(e) => setIncluded({ ...included, [flag]: e.target.checked })} />)}
          {show && <button onClick={() => setIncluded({})}>Clear filters</button>}
        </fieldset>
      </div>
      <State state={visible}>
        {({ week }) => <CalendarBoard week={week} zone={zone} included={included} open={select} mode={mode} />}
      </State>
      {selected && <SessionDialog row={selected} zone={zone}
        context={{ date: view.toString(), ...(show && { show }), ...(preferred && { view: preferred }) }} close={() => select(null)} />}
    </>
  );
}

export function Calendar({ api, zone }) {
  const state = useLoad(() => api('/admin/calendar'), [zone]);
  return (
    <div className="admin-calendar">
      {!state.value && <h1>Campaign calendar</h1>}
      <State state={state}>{(initial) => <CalendarWeek api={api} zone={zone} initial={initial} />}</State>
    </div>
  );
}
