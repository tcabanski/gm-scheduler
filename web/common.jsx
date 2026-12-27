import { cloneElement, useEffect, useId, useState } from 'react';
import { Temporal } from '@js-temporal/polyfill';

export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
export const zones = ['UTC', ...Intl.supportedValuesOf('timeZone')];
export const today = (zone) => Temporal.Now.plainDateISO(zone).toString();
export function hasClockTransition(date, zone) {
  if (!/^20\d\d-\d\d-\d\d$/.test(date) || !/^[A-Za-z]/.test(zone)) return null;
  try {
    const first = Temporal.PlainDate.from(date);
    const start = first.toZonedDateTime(zone);
    const end = first.add({ months: 12 }).toZonedDateTime(zone);
    const next = start.subtract({ nanoseconds: 1 }).getTimeZoneTransition('next');
    return next !== null && Temporal.ZonedDateTime.compare(next, end) < 0;
  } catch {
    return null;
  }
}
export const wall = (iso, zone) =>
  Temporal.Instant.from(iso).toZonedDateTimeISO(zone).toPlainDateTime().toString({ smallestUnit: 'minute' });
export const utc = (local, zone) =>
  new Date(Temporal.PlainDateTime.from(local).toZonedDateTime(zone).epochMilliseconds).toISOString();
export const when = (iso, zone, dateStyle = 'medium') =>
  iso
    ? new Intl.DateTimeFormat(undefined, { dateStyle, timeStyle: 'short', timeZone: zone }).format(
        new Date(iso),
      )
    : '—';
export async function request(path, method = 'GET', data, csrf) {
  const response = await fetch(`/api/ui${path}`, {
    method,
    headers: {
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(method === 'GET' || !csrf ? {} : { 'X-CSRF-Token': csrf }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (response.status === 204) return null;
  const json = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(json.error || 'Request failed'), { status: response.status });
  return json;
}
export function useLoad(load, deps) {
  const [state, set] = useState({ loading: true });
  useEffect(() => {
    let live = true;
    set({ loading: true });
    load().then(
      (value) => live && set({ value }),
      (error) => live && set({ error }),
    );
    return () => {
      live = false;
    };
  }, deps);
  return state;
}
export function State({ state, children }) {
  if (state.loading) return <p role="status">Consulting the ledger…</p>;
  if (state.error)
    return (
      <p role="alert" className="error">
        {state.error.message}
      </p>
    );
  return children(state.value);
}
export function Task({ children, success = 'Saved.', onBusy, errorAction }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(false);
  async function run(fn) {
    if (busy) return;
    setBusy(true);
    onBusy?.(true);
    setError(null);
    setDone(false);
    try {
      setDone((await fn()) !== false);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }
  return (
    <>
      {children(run, busy)}
      {error && (errorAction ? (
        <div role="alert" className="error task-error">
          <span>{error.message}</span>
          {errorAction}
        </div>
      ) : (
        <p role="alert" className="error">
          {error.message}
        </p>
      ))}
      {done && success && (
        <p role="status" className="success">
          {success}
        </p>
      )}
    </>
  );
}
export function Form({ onSave, children, label = 'Save', className, success }) {
  return (
    <Task success={success}>
      {(run, busy) => (
        <form
          className={className}
          onInvalid={(event) => {
            for (let section = event.target.closest('details'); section; section = section.parentElement.closest('details')) {
              section.open = true;
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            run(() => onSave(data, form.elements));
          }}
        >
          <fieldset disabled={busy}>
            {children}
            <div className="actions">
              <button className="primary">{busy ? 'Saving…' : label}</button>
            </div>
          </fieldset>
        </form>
      )}
    </Task>
  );
}
export function RequiredMarker() {
  return <span className="required-marker" aria-hidden="true">&nbsp;*</span>;
}
export function Field({ label, children, ...props }) {
  const labelId = useId();
  return (
    <label className="field">
      <span>
        <span id={labelId}>{label}</span><RequiredMarker />
      </span>
      {/* Reference only the label text so exact label lookups exclude the marker. */}
      {children
        ? cloneElement(children, { 'aria-labelledby': labelId })
        : <input {...props} aria-labelledby={labelId} />}
    </label>
  );
}
export function Check({ label, checked, onChange, ...props }) {
  return (
    <label className="check">
      <input
        type="checkbox"
        {...props}
        checked={onChange ? checked : undefined}
        defaultChecked={onChange ? undefined : checked}
        onChange={onChange}
      />{' '}{label}
    </label>
  );
}
export function Badge({ status }) {
  return <span className={`badge ${status}`}>{status}</span>;
}
export function PageNav({ offset, more, size, set }) {
  return (
    <div className="actions">
      <button disabled={!offset} onClick={() => set(Math.max(0, offset - size))}>
        Previous
      </button>
      <span className="quiet">Page {Math.floor(offset / size) + 1}</span>
      <button disabled={!more} onClick={() => set(offset + size)}>
        Next page
      </button>
    </div>
  );
}
