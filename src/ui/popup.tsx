import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { siteEntry } from '../shared/defaults.ts';
import type { PageStatus, StatusResponse } from '../shared/storage.ts';
import { SiteControls } from './site.tsx';
import { useSettings } from './useSettings.ts';

type Load<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'unavailable' };

function PageState({ status }: { status: Load<PageStatus> }) {
  if (status.state === 'loading') return <p class="sub">Checking this page…</p>;
  if (status.state === 'unavailable') return <p class="sub">Name Replacer can't run on this page.</p>;
  const s = status.value;
  if (!s.enabled) return <p class="state off">Off on this page</p>;
  const activeFonts = s.fonts.filter((f) => f.state === 'active');
  const failedFonts = s.fonts.filter((f) => f.state === 'failed');
  return (
    <div class="state">
      <div class="state-row">
        <span class={'pill ' + (s.domNames ? 'on' : '')}>Text</span>
        {s.domNames ? `${s.domNames} name${s.domNames === 1 ? '' : 's'} replaced in the text` : 'not in use'}
      </div>
      {s.mode === 'font' && (
        <div class="state-row">
          <span class={'pill ' + (s.fontNames ? 'on' : '')}>Font</span>
          {s.fontNames ? `${s.fontNames} name${s.fontNames === 1 ? '' : 's'} drawn by patched fonts` : activeFonts.length ? 'ready, no names in these fonts' : 'no usable web fonts here'}
        </div>
      )}
      {s.mode === 'font' && (activeFonts.length > 0 || failedFonts.length > 0) && (
        <ul class="fonts">
          {activeFonts.map((f) => (
            <li key={f.family}>
              ✓ {f.family}
              {f.missing ? <span class="sub"> ({f.missing} forms need text fallback)</span> : null}
            </li>
          ))}
          {failedFonts.map((f) => (
            <li key={f.family} class="sub">
              ✕ {f.family}: couldn't patch, using text
            </li>
          ))}
        </ul>
      )}
      {!s.domNames && !s.fontNames && <p class="sub">No names found on this page.</p>}
    </div>
  );
}

function Popup() {
  const [settings, update] = useSettings();
  const [tab, setTab] = useState<{ id: number; host: string } | null>(null);
  const [status, setStatus] = useState<Load<PageStatus>>({ state: 'loading' });
  const [guard, setGuard] = useState<StatusResponse | null>(null);

  const refresh = (tabId: number) =>
    browser.tabs
      .sendMessage(tabId, { type: 'pageStatus' }, { frameId: 0 })
      .then((value: PageStatus | undefined) => setStatus(value ? { state: 'ok', value } : { state: 'unavailable' }))
      .catch(() => setStatus({ state: 'unavailable' }));

  useEffect(() => {
    browser.tabs.query({ active: true, currentWindow: true }).then(async ([t]) => {
      if (t?.id === undefined) return;
      let host = '';
      try {
        const u = new URL(t.url ?? '');
        if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname;
      } catch {
        /* no URL */
      }
      setTab({ id: t.id, host });
      refresh(t.id);
      setGuard(await browser.runtime.sendMessage({ type: 'status', tabId: t.id }));
    });
  }, []);

  // Settings apply live; look again shortly after a change.
  useEffect(() => {
    if (!tab) return;
    const timer = setTimeout(() => refresh(tab.id), 600);
    return () => clearTimeout(timer);
  }, [settings]);

  if (!settings) return null;
  const entry = tab?.host ? siteEntry(settings, tab.host) : null;
  // New entries cover the whole site, not just "www.".
  const siteKey = entry?.key ?? (tab?.host ?? '').replace(/^www\./, '');
  const events = guard?.events ?? [];

  return (
    <main class="popup">
      <header>
        <h1>Name Replacer</h1>
        <label class="switch" title="On/off everywhere">
          <input type="checkbox" checked={settings.enabled} onChange={(e) => update((s) => ({ ...s, enabled: e.currentTarget.checked }))} />
          {settings.enabled ? 'On' : 'Off'}
        </label>
      </header>

      {tab?.host ? (
        <>
          <section>
            <h2>This page</h2>
            <PageState status={status} />
          </section>
          <section>
            <h2>
              Settings for <span class="host">{siteKey}</span>
            </h2>
            {entry && entry.key !== tab.host && <p class="sub">Set for {entry.key}, also applies here.</p>}
            <SiteControls settings={settings} siteKey={siteKey} update={update} />
          </section>
        </>
      ) : (
        <p class="sub">Name Replacer only runs on web pages.</p>
      )}

      <section>
        <h2>Request guard</h2>
        {events.length === 0 ? (
          <p class="sub">Nothing caught in this tab.</p>
        ) : (
          <ul class="events">
            {events.slice(0, 8).map((e, i) => (
              <li key={i}>
                <span class={'badge ' + e.action}>{e.action}</span> “{e.term}” → {safeHost(e.url)}
              </li>
            ))}
          </ul>
        )}
      </section>
      <button onClick={() => browser.runtime.openOptionsPage().then(() => window.close())}>Names, defaults & all sites</button>
    </main>
  );
}

function safeHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

render(<Popup />, document.getElementById('app')!);
