import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Badge,
  browserZone,
  Check,
  Field,
  Form,
  PageNav,
  request,
  RequiredMarker,
  State,
  Task,
  useLoad,
  when,
} from './common.jsx';
import { CampaignForm, ZoneList } from './forms.jsx';
import { Campaign } from './campaign.jsx';
import { Calendar, calendarContext } from './calendar.jsx';
import './style.css';

function Dashboard({ api, me }) {
  const state = useLoad(() => api('/campaigns'), [me.timezone]);
  return (
    <>
      <header className="hero">
        <p className="eyebrow">The Campaign Ledger / 01</p>
        <h1>Your campaigns</h1>
        <p className="quiet">Keep the party together, one session at a time.</p>
      </header>
      <State state={state}>
        {(rows) =>
          rows.length ? (
            <div className="grid">
              {rows.map((c) => (
                <a className="card campaign" key={c.id} href={`/campaigns/${c.id}`}>
                  <div className="section-head">
                    <span className="eyebrow">{c.shortName}</span>
                    <Badge status={c.status} />
                  </div>
                  <h2>{c.name}</h2>
                  <p className="quiet">
                    {c.system} · GM {c.gm}
                  </p>
                  <strong>{c.recurrence}</strong>
                  <div className="next">
                    <small>NEXT SESSION</small>
                    {c.next ? (
                      <>
                        <strong>
                          Session {c.next.number}
                          {c.next.content?.title && ` · ${c.next.content.title}`}
                        </strong>
                        <time dateTime={c.next.startsAt}>{when(c.next.startsAt, me.timezone, 'full')}</time>
                      </>
                    ) : (
                      <span>Nothing scheduled</span>
                    )}
                  </div>
                </a>
              ))}
            </div>
          ) : (
            <p className="panel">No campaigns assigned to this Discord ID.</p>
          )
        }
      </State>
      {me.admin && (
        <details className="panel create">
          <summary>Create a campaign</summary>
          <CampaignForm
            api={api}
            bot={me.botLookup}
            save={async (data) => {
              const row = await api('/campaigns', 'POST', data);
              location.assign(`/campaigns/${row.id}`);
            }}
          />
        </details>
      )}
    </>
  );
}
const scopes = ['schedule:read', 'workflow:read', 'processing:write', 'content:write'];
function Keys({ api, me }) {
  const [version, set] = useState(0);
  const [fresh, reveal] = useState(null);
  const state = useLoad(() => api('/admin/keys'), [version]);
  const update = async (path, method, data) => {
    const row = await api(path, method, data);
    if (row?.key) reveal(row.key);
    set((v) => v + 1);
  };
  return (
    <>
      <header className="hero">
        <p className="eyebrow">Superadmin / Access</p>
        <h1>API keys</h1>
        <p className="quiet">
          Keys grant the selected scopes across campaigns. Only issue the scopes a client needs.
        </p>
      </header>
      <div className="stack">
        {fresh && (
          <section className="panel reveal" role="status">
            <h2>Copy your new key now</h2>
            <p>It will not be shown again.</p>
            <code>{fresh}</code>
            <div className="actions">
              <Task>
                {(run, busy) => (
                  <button disabled={busy} onClick={() => run(() => navigator.clipboard.writeText(fresh))}>
                    Copy key
                  </button>
                )}
              </Task>
              <button onClick={() => reveal(null)}>Dismiss</button>
            </div>
          </section>
        )}
        <section className="panel">
          <h2>Issue a key</h2>
          <Form
            label="Issue key"
            onSave={(f) => {
              const selected = f.getAll('scope');
              if (!selected.length) throw new Error('Select at least one scope.');
              return update('/admin/keys', 'POST', { label: f.get('label'), scopes: selected });
            }}
          >
            <Field label="Label" name="label" required maxLength={100} />
            <fieldset className="scope-fields">
              <legend>Scopes<RequiredMarker /> (select at least one)</legend>
              <div className="fields">
                {scopes.map((scope) => (
                  <label key={scope} className="check">
                    <input type="checkbox" name="scope" value={scope} />
                    {scope}
                  </label>
                ))}
              </div>
            </fieldset>
          </Form>
        </section>
        <State state={state}>
          {(rows) =>
            rows.length ? (
              rows.map((row) => (
                <article key={row.id} className="card">
                  <div className="section-head">
                    <h3>{row.label}</h3>
                    <Badge status={row.revokedAt ? 'revoked' : 'active'} />
                  </div>
                  <p className="quiet">{row.scopes.join(' · ')}</p>
                  <small>
                    Issued {when(row.createdAt, me.timezone)}
                    {row.revokedAt && ` · Revoked ${when(row.revokedAt, me.timezone)}`}
                  </small>
                  {!row.revokedAt && (
                    <Task>
                      {(run, busy) => (
                        <div className="actions">
                          <button
                            disabled={busy}
                            onClick={() =>
                              confirm('Rotate this key? Its existing token will stop working.') &&
                              run(() => update(`/admin/keys/${row.id}/rotate`, 'POST'))
                            }
                          >
                            Rotate
                          </button>
                          <button
                            disabled={busy}
                            onClick={() =>
                              confirm('Revoke this key?') &&
                              run(() => update(`/admin/keys/${row.id}`, 'DELETE'))
                            }
                          >
                            Revoke
                          </button>
                        </div>
                      )}
                    </Task>
                  )}
                </article>
              ))
            ) : (
              <p className="quiet">No API keys issued.</p>
            )
          }
        </State>
      </div>
    </>
  );
}
function Processing({ api, me }) {
  const [status, setStatus] = useState('failed');
  const [offset, setOffset] = useState(0);
  const [version, refresh] = useState(0);
  const state = useLoad(
    () => api(`/admin/processing?status=${status}&offset=${offset}`),
    [status, offset, version],
  );
  return (
    <>
      <header className="hero">
        <p className="eyebrow">Superadmin / Workflows</p>
        <h1>Processing</h1>
        <p className="quiet">Review external workflow results. A retry request can be claimed once.</p>
      </header>
      <div className="actions">
        <Field label="Status">
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setOffset(0);
            }}
          >
            {['failed', 'processing', 'succeeded', 'pending'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </Field>
        <button onClick={() => refresh((v) => v + 1)}>Refresh</button>
      </div>
      <State state={state}>
        {({ rows, more }) => (
          <>
            <div className="stack">
              {rows.length ? (
                rows.map((row) => (
                  <article key={row.id} className="card">
                    <div className="section-head">
                      <h3>
                        <a href={`/campaigns/${row.campaignId}`}>{row.campaignName}</a> · Session {row.number}
                      </h3>
                      <Badge status={row.processStatus} />
                    </div>
                    <dl>
                      <div>
                        <dt>Session</dt>
                        <dd>{when(row.startsAt, me.timezone)}</dd>
                      </div>
                      <div>
                        <dt>Attempts</dt>
                        <dd>{row.attempts}</dd>
                      </div>
                      <div>
                        <dt>Updated</dt>
                        <dd>{when(row.processUpdatedAt, me.timezone)}</dd>
                      </div>
                      <div>
                        <dt>Reason</dt>
                        <dd>{row.reason || '—'}</dd>
                      </div>
                      <div>
                        <dt>Last error</dt>
                        <dd className="prose">{row.lastError || '—'}</dd>
                      </div>
                      <div>
                        <dt>Retry requested</dt>
                        <dd>{when(row.retryRequestedAt, me.timezone)}</dd>
                      </div>
                      <div>
                        <dt>Retry claimed</dt>
                        <dd>{when(row.retryClaimedAt, me.timezone)}</dd>
                      </div>
                    </dl>
                    {row.canRetry && (
                      <Task>
                        {(run, busy) => (
                          <button
                            disabled={busy}
                            onClick={() =>
                              run(async () => {
                                await api(`/admin/processing/${row.id}/retry`, 'POST');
                                refresh((v) => v + 1);
                              })
                            }
                          >
                            Request retry
                          </button>
                        )}
                      </Task>
                    )}
                  </article>
                ))
              ) : (
                <p className="panel">No matching sessions.</p>
              )}
            </div>
            <PageNav offset={offset} more={more} size={50} set={setOffset} />
          </>
        )}
      </State>
    </>
  );
}
function SignedIn({ initial }) {
  const [me, set] = useState(initial);
  const api = (path, method, data) => request(path, method, data, me.csrf);
  const route = location.pathname;
  const id = /^\/campaigns\/([^/]+)$/.exec(route)?.[1];
  const origin = id ? calendarContext(location.search) : {};
  const calendarQuery = new URLSearchParams(origin);
  return (
    <>
      <header className="top">
        <div className="bar">
          <div className="identity">
            <a href="/" className="brand">
              <span className="sigil" aria-hidden="true">
                ◈
              </span>{' '}
              GM Scheduler
            </a>
            <small className="build-label">{__BUILD_VERSION__}</small>
          </div>
          <nav aria-label="Main navigation">
            <a href="/">Campaigns</a>
            {me.admin && (
              <>
                <a href={calendarQuery.size ? `/admin/calendar?${calendarQuery}` : '/admin/calendar'} aria-current={route === '/admin/calendar' ? 'page' : undefined}>Calendar</a>
                <a href="/admin/processing">Processing</a>
                <a href="/admin/keys">API keys</a>
              </>
            )}
            <details className="profile">
              <summary>{me.handle}</summary>
              <div className="profile-panel">
                <Form
                  label="Save timezone"
                  onSave={async (data) =>
                    set({ ...me, ...(await api('/me', 'PATCH', { timezone: data.get('timezone') })) })
                  }
                >
                  <Field
                    label="Your IANA timezone"
                    name="timezone"
                    list="iana-zones"
                    required
                    defaultValue={me.timezone}
                  />
                </Form>
                <Task>
                  {(run, busy) => (
                    <button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await api('/logout', 'POST');
                          location.assign('/');
                        })
                      }
                    >
                      Sign out
                    </button>
                  )}
                </Task>
              </div>
            </details>
          </nav>
        </div>
      </header>
      <main id="main">
        <ZoneList />
        {id ? (
          <Campaign id={id} me={me} api={api} origin={origin} />
        ) : route === '/' ? (
          <Dashboard api={api} me={me} />
        ) : !me.admin ? (
          <p role="alert">Superadmin access required.</p>
        ) : route === '/admin/keys' ? (
          <Keys api={api} me={me} />
        ) : route === '/admin/calendar' ? (
          <Calendar api={api} key={me.timezone} zone={me.timezone} />
        ) : route === '/admin/processing' ? (
          <Processing api={api} me={me} />
        ) : (
          <p>Page not found.</p>
        )}
      </main>
      <footer>
        The Campaign Ledger <span>◈</span> All times in {me.timezone}
      </footer>
    </>
  );
}
function App() {
  const state = useLoad(() => request('/me'), []);
  if (state.error?.status === 401)
    return (
      <main id="main" className="entry">
        <div className="hero">
          <div className="crest" aria-hidden="true">
            ◈
          </div>
          <p className="eyebrow">The Campaign Ledger</p>
          <h1>GM Scheduler</h1>
          <p>Make time for the next adventure.</p>
          <a className="button primary" href={`/auth/login?tz=${encodeURIComponent(browserZone)}`}>
            Sign in with Discord
          </a>
          <p className="quiet">For campaign GMs and superadmins.</p>
        </div>
      </main>
    );
  return <State state={state}>{(initial) => <SignedIn initial={initial} />}</State>;
}
const loginQuery = new URLSearchParams(location.search);
if (/^\/auth\/login\/?$/i.test(location.pathname) && !loginQuery.has('tz')) {
  const query = new URLSearchParams({ tz: browserZone });
  const modes = loginQuery.getAll('mode');
  if (modes.length === 1 && modes[0] === 'gm') query.set('mode', 'gm');
  location.replace(`/auth/login?${query}`);
} else {
  createRoot(document.getElementById('root')).render(
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <App />
    </>,
  );
}
