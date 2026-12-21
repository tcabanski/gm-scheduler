import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Badge,
  browserZone,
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
import { Attendance, DiscordSettings, Notifications } from './discord.jsx';
import './style.css';

function ReadState({ state, retry, children }) {
  return <>
    <State state={state}>{children}</State>
    {state.error && <button onClick={retry}>Try again</button>}
  </>;
}

function Dashboard({ api, me }) {
  const [filter, setFilter] = useState('all');
  const [version, refresh] = useState(0);
  const state = useLoad(() => api('/campaigns'), [me.timezone, version]);
  return (
    <>
      <header className="hero">
        <h1>Your campaigns</h1>
        <p className="quiet">Regular schedule and next game · {me.timezone}</p>
      </header>
      {me.admin && (
        <details className="panel create">
          <summary className="button primary">Create a campaign</summary>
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
      <ReadState state={state} retry={() => refresh(v => v + 1)}>
        {(rows) => {
          const shown = rows.filter(c => filter === 'all' || c.status === filter);
          return <>
            <div className="section-head campaign-filter">
              <p role="status" className="quiet">{shown.length} {shown.length === 1 ? 'campaign' : 'campaigns'}</p>
              <Field label="Status">
                <select value={filter} onChange={e => setFilter(e.target.value)}>
                  {Object.entries({ all: 'All', active: 'Active', setup: 'Setup', paused: 'Paused', ended: 'Archived' }).map(([value, label]) =>
                    <option key={value} value={value}>{label}</option>)}
                </select>
              </Field>
            </div>
            <div className="campaign-list">
              {shown.length > 0 && <div className="campaign-list-head" aria-hidden="true">
                <span>Campaign</span><span>Regular schedule</span><span>Next session</span><span>Status</span>{me.admin && <span>Settings</span>}
              </div>}
              {shown.map(c => (
                <article className="campaign-row" key={c.id}>
                  <div>
                    <a href={`/campaigns/${c.id}`}><h2>{c.name}</h2></a>
                    <small>{c.shortName} · {c.system} · GM {c.gm}</small>
                  </div>
                  <div><small className="campaign-column-label">Regular schedule</small><span>{c.recurrence}</span></div>
                  <div>
                    <small className="campaign-column-label">Next session</small>
                    {c.status === 'ended' ? <span className="quiet">No future sessions</span> : c.next ? <>
                      <time dateTime={c.next.startsAt}>{when(c.next.startsAt, me.timezone, 'full')}</time>
                      <small>Session {c.next.number}{c.next.content?.title && ` · ${c.next.content.title}`}</small>
                    </> : <span className="quiet">Nothing scheduled</span>}
                  </div>
                  <Badge status={c.status === 'ended' ? 'Archived' : c.status} />
                  {me.admin && <a className="button" href={`/campaigns/${c.id}?tab=configure`} aria-label={`Configure ${c.name}`}>Configure</a>}
                </article>
              ))}
              {!shown.length && <p className="panel">{rows.length ? 'No campaigns match this status.' : me.admin ? 'No campaigns yet. Create a campaign to get started.' : 'No campaigns assigned to this Discord ID.'}</p>}
            </div>
          </>;
        }}
      </ReadState>
    </>
  );
}
const scopes = ['schedule:read', 'workflow:read', 'processing:write', 'content:write', 'notes:write'];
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
              <Task key={fresh} success="Key copied.">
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
        <ReadState state={state} retry={() => set(v => v + 1)}>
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
        </ReadState>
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
        <p className="quiet">Review external workflow results. Request a retry for an external worker to claim once; this does not run processing immediately.</p>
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
      <ReadState state={state} retry={() => refresh(v => v + 1)}>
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
                        <dt>Last reported progress</dt>
                        <dd>{row.progressStage && row.progressState ? `${row.progressStage} · ${row.progressState}` : 'Not reported'}</dd>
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
      </ReadState>
    </>
  );
}
function SignedIn({ initial }) {
  const [me, set] = useState(initial);
  const [profileOpened, openProfile] = useState(false);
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
            {!me.playerOnly && <a href="/" aria-current={route === '/' || id ? 'page' : undefined}>Campaigns</a>}
            <a href="/attendance" aria-current={route === '/attendance' || me.playerOnly ? 'page' : undefined}>{me.playerOnly ? 'Your schedule' : 'Attendance'}</a>
            {me.admin && !me.playerOnly && (
              <>
                <a href={calendarQuery.size ? `/admin/calendar?${calendarQuery}` : '/admin/calendar'} aria-current={route === '/admin/calendar' ? 'page' : undefined}>Calendar</a>
                <a href="/admin/processing" aria-current={route === '/admin/processing' ? 'page' : undefined}>Processing</a>
                <a href="/admin/keys" aria-current={route === '/admin/keys' ? 'page' : undefined}>API keys</a>
                <a href="/admin/discord" aria-current={route === '/admin/discord' ? 'page' : undefined}>Discord settings</a>
              </>
            )}
          </nav>
            <details className="profile" onToggle={event => { if (event.currentTarget.open) openProfile(true); }}>
              <summary><span>{me.handle}</span></summary>
              <div className="profile-panel">
                <p className="quiet">{me.playerOnly ? 'Player · assigned campaigns' : me.admin ? 'Superadmin · all campaigns' : 'GM · assigned campaigns'}</p>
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
                {!me.playerOnly && profileOpened && <Notifications api={api} />}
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
        </div>
      </header>
      <main id="main">
        <ZoneList />
        {me.playerOnly ? (
          route === '/' || route === '/attendance' ? <Attendance api={api} me={me} /> : <p role="alert">Player access is limited to your schedule. <a href="/attendance">Return to your schedule</a></p>
        ) : route === '/attendance' ? (
          <Attendance api={api} me={me} />
        ) : id ? (
          <Campaign id={id} me={me} api={api} origin={origin} />
        ) : route === '/' ? (
          <Dashboard api={api} me={me} />
        ) : !me.admin ? (
          <p role="alert">Superadmin access required.</p>
        ) : route === '/admin/discord' ? (
          <DiscordSettings api={api} />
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
  const [version, refresh] = useState(0);
  const state = useLoad(() => request('/me'), [version]);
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
          <p className="quiet">For campaign GMs, superadmins and players.</p>
        </div>
      </main>
    );
  if (!state.value) return <main id="main" className="entry"><div><ReadState state={state} retry={() => refresh(v => v + 1)} /></div></main>;
  return <SignedIn initial={state.value} />;
}
const loginQuery = new URLSearchParams(location.search);
if (/^\/auth\/login\/?$/i.test(location.pathname) && !loginQuery.has('tz')) {
  const query = new URLSearchParams({ tz: browserZone });
  const modes = loginQuery.getAll('mode');
  if (modes.length === 1 && ['gm', 'player'].includes(modes[0])) query.set('mode', modes[0]);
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
