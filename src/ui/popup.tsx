import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { siteEntry } from '../shared/defaults.ts';
import type { FontCacheInfo, FontTiming, PageStatus, StatusResponse } from '../shared/storage.ts';
import { SiteControls } from './site.tsx';
import { useSettings } from './useSettings.ts';

type Load<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'unavailable' };

const ms = (v: number) => (v < 1 ? '<1 ms' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`);
const num = (n: number) => n.toLocaleString();

/** One line per font family: its faces' timings summed up. */
interface FamilyTime {
  ms: number;
  faces: number;
  fresh: boolean; // patched now (not from the patch cache)
  downloaded: boolean; // the extension had to download it again
  notLoaded: boolean; // the page never loaded it, so it's left to text
}

function byFamily(fonts: FontTiming[]): Map<string, FamilyTime> {
  const out = new Map<string, FamilyTime>();
  for (const f of fonts) {
    const t = out.get(f.family) ?? { ms: 0, faces: 0, fresh: false, downloaded: false, notLoaded: false };
    t.ms += f.ms;
    t.faces++;
    t.fresh ||= f.patch === 'new';
    t.downloaded ||= f.source === 'network';
    t.notLoaded ||= f.source === 'not loaded by page';
    out.set(f.family, t);
  }
  return out;
}

function familyNote(t: FamilyTime | undefined, failed: boolean, missing: number): string {
  const parts: string[] = [];
  if (t && t.faces > 1) parts.push(`${t.faces} faces`);
  if (failed) parts.push(t?.notLoaded ? 'not loaded by page, using text' : "couldn't patch, using text");
  else if (t) parts.push((t.fresh ? 'patched' : 'cached') + (t.downloaded ? ', downloaded' : ''));
  if (missing) parts.push(`${missing} forms via text`);
  return parts.join(' · ');
}

function FontList({ fonts, timings }: { fonts: PageStatus['fonts']; timings: FontTiming[] }) {
  const times = byFamily(timings);
  const active = fonts.filter((f) => f.state === 'active').length;
  const rows = [...fonts].sort((a, b) => (a.state === b.state ? a.family.localeCompare(b.family) : a.state === 'active' ? -1 : 1));
  const list = (
    <ul class="fonts">
      {rows.map((f) => {
        const t = times.get(f.family);
        return (
          <li key={f.family} class={f.state === 'failed' ? 'failed' : ''} title={timings.filter((x) => x.family === f.family).map((x) => x.url).join('\n')}>
            <span>
              {f.state === 'active' ? '✓' : '✕'} {f.family} <span class="sub">{familyNote(t, f.state === 'failed', f.missing)}</span>
            </span>
            <span>{t ? ms(t.ms) : ''}</span>
          </li>
        );
      })}
    </ul>
  );
  // Short lists stay open; long ones would make the popup scroll.
  if (rows.length <= 3) return list;
  return (
    <details class="fonts">
      <summary>
        {active} of {rows.length} web fonts patched
      </summary>
      {list}
    </details>
  );
}

function PageState({ status }: { status: Load<PageStatus> }) {
  if (status.state === 'loading') return <p class="sub">Checking this page…</p>;
  if (status.state === 'unavailable') return <p class="sub">Name Replacer can't run on this page.</p>;
  const s = status.value;
  if (!s.enabled) return <p class="state off">Off on this page</p>;
  const activeFonts = s.fonts.filter((f) => f.state === 'active');
  const t = s.timings;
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
      {s.mode === 'font' && s.fonts.length > 0 && <FontList fonts={s.fonts} timings={t?.fonts ?? []} />}
      {!s.domNames && !s.fontNames && <p class="sub">No names found on this page.</p>}
      {t && (
        <div class="timings">
          <div class="timing-row">
            <span>First pass</span>
            <span>{t.firstPassMs === null ? '–' : ms(t.firstPassMs)}</span>
          </div>
          <div class="timing-row">
            <span>Page changes ({num(t.updates)})</span>
            <span>{ms(t.updatesMs)}</span>
          </div>
          <div class="timing-row" title="Text reads by the page's scripts through the hidden patches, and the extra time they cost">
            <span>Page reads ({num(t.reads)})</span>
            <span>+{ms(t.readsMs)}</span>
          </div>
          {s.mode === 'font' && (
            <div class="timing-row" title="From asking for patched fonts until they were active (per-font times are in the list above)">
              <span>Fonts ready</span>
              <span>{t.fontReadyMs === null ? (t.fonts.length ? 'not yet' : '–') : ms(t.fontReadyMs)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** This site's font cache (font mode), with a button to forget it. */
function CacheRow({ site, tabId, onReload }: { site: string; tabId: number; onReload: () => void }) {
  const [info, setInfo] = useState<FontCacheInfo | null>(null);
  const [cleared, setCleared] = useState(false);
  useEffect(() => {
    setCleared(false);
    browser.runtime.sendMessage({ type: 'fontCache', site }).then(setInfo, () => setInfo(null));
  }, [site]);
  if (!info) return null;
  const empty = info.fonts + info.patched === 0;
  // Firefox may still hold the fonts in its own memory cache, and then the page wouldn't
  // download them again for us to capture. A reload that bypasses the cache does.
  const clear = async () => {
    await browser.runtime.sendMessage({ type: 'clearFontCache', site });
    setInfo({ fonts: 0, patched: 0 });
    setCleared(true);
    await browser.tabs.reload(tabId, { bypassCache: true });
    onReload();
  };
  return (
    <div class="cache-row" title="Captured web fonts and their patched copies (font mode), kept to show this site faster">
      <span class="sub">
        {cleared
          ? 'Cleared, page reloaded'
          : empty
            ? 'No fonts cached for this site'
            : `Font cache: ${info.fonts} font${info.fonts === 1 ? '' : 's'}, ${info.patched} patched`}
      </span>
      <button class="ghost" disabled={empty} onClick={clear} title="Forgets this site's fonts and reloads the page, so they are captured and patched again">
        Clear &amp; reload
      </button>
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
            <CacheRow site={siteKey} tabId={tab.id} onReload={() => setTimeout(() => refresh(tab.id), 1500)} />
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
