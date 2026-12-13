import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { isSiteExcluded } from '../shared/defaults.ts';
import type { StatusResponse } from '../shared/storage.ts';
import { useSettings } from './useSettings.ts';

function Popup() {
  const [settings, update] = useSettings();
  const [host, setHost] = useState('');
  const [status, setStatus] = useState<StatusResponse | null>(null);

  useEffect(() => {
    browser.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      try {
        setHost(tab?.url ? new URL(tab.url).hostname : '');
      } catch {
        setHost('');
      }
      if (tab?.id !== undefined) setStatus(await browser.runtime.sendMessage({ type: 'status', tabId: tab.id }));
    });
  }, []);

  if (!settings) return null;
  const excluded = host !== '' && isSiteExcluded(settings, host);
  const toggleSite = () =>
    update((s) => ({
      ...s,
      excludedSites: excluded
        ? s.excludedSites.filter((e) => !isSiteExcluded({ ...s, excludedSites: [e] }, host))
        : [...s.excludedSites.filter((e) => e.trim()), host],
    }));
  const events = status?.events ?? [];

  return (
    <main class="popup">
      <header>
        <h1>Name Replacer</h1>
        <label class="switch">
          <input type="checkbox" checked={settings.enabled} onChange={(e) => update((s) => ({ ...s, enabled: e.currentTarget.checked }))} />
          {settings.enabled ? 'On' : 'Off'}
        </label>
      </header>
      {host && (
        <label class="check">
          <input type="checkbox" checked={!excluded} onChange={toggleSite} />
          Active on <b>{host}</b>
        </label>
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
      <button onClick={() => browser.runtime.openOptionsPage().then(() => window.close())}>Edit names & settings</button>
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
