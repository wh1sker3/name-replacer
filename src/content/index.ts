/**
 * Content script entry. Runs at document_start in every frame, before any page script.
 * Patches are installed synchronously (so the page can't grab unpatched functions first);
 * they stay inert until something is actually replaced.
 */
import { defaultSettings, effectiveSettings } from '../shared/defaults.ts';
import { targetTerms } from '../shared/matcher.ts';
import { loadSettings, onSettingsChanged, type Message, type PageStatus, type PageStatusRequest } from '../shared/storage.ts';
import type { Settings } from '../shared/types.ts';
import { installClipboard } from './clipboard.ts';
import { P, debug } from './env.ts';
import { installPatches, retirePatches } from './patches.ts';
import * as replacer from './replacer.ts';
import { fontReport, isOurFace, startFontMode, stopFontMode } from './fontmode.ts';
import { timings } from './metrics.ts';

let settings: Settings = defaultSettings();

function siteHost(): string {
  try {
    if (location.hostname) return location.hostname;
    return window.parent.location.hostname; // about:blank / srcdoc frames
  } catch {
    return '';
  }
}

function send(msg: Message) {
  browser.runtime.sendMessage(msg).catch(() => {});
}

/** This window is gone (see the pagehide listener): nothing may start again. */
let retired = false;

function apply(all: Settings) {
  if (retired) return;
  const s = effectiveSettings(all, siteHost());
  settings = s;
  const active = s.enabled;
  const fontMode = active && s.renderMode === 'font';
  // Font mode off first, so the replacer doesn't leave text to fonts that are going away.
  if (!fontMode) stopFontMode();
  if (active) replacer.start(s);
  else replacer.stop();
  if (fontMode) startFontMode(() => replacer.refreshAll());
}

/** Names you type yourself may be sent; tell the request guard. */
function installTypedTracking() {
  const onInput = (ev: Event) => {
    if (!replacer.isRunning()) return;
    const target = ev.composedPath()[0] as HTMLElement | undefined;
    if (!target) return;
    let value = '';
    if ('value' in target && typeof (target as HTMLInputElement).value === 'string') value = (target as HTMLInputElement).value;
    else if (target.isContentEditable) value = target.textContent ?? '';
    const lower = value.toLowerCase();
    const found = targetTerms(settings).filter((t) => lower.includes(t));
    if (found.length) send({ type: 'allow', terms: found });
  };
  document.addEventListener('input', onInput, true);
  document.addEventListener('change', onInput, true);
}

if (P) {
  installPatches({
    onShadowRoot: (root) => replacer.onShadowRoot(root),
    onDesignModeChange: () => replacer.onDesignModeChange(),
  });
  replacer.setNaturalTermsCallback((terms) => send({ type: 'allow', terms }));
  installClipboard(() => settings.copyMode);
  // Font loading events about only our injected fonts never reach the page. Registered
  // now, before any page script, so this listener runs first.
  for (const type of ['loading', 'loadingdone', 'loadingerror']) {
    document.fonts.addEventListener(type, (ev) => {
      // A plain Event (e.g. one the page dispatches itself) has no fontfaces.
      const faces = (ev as Partial<FontFaceSetLoadEvent>).fontfaces;
      if (faces?.length && faces.every(isOurFace)) ev.stopImmediatePropagation();
    });
  }
  installTypedTracking();
  // When this window goes away for good (frame removed or navigated, tab closing), Firefox
  // destroys this content script, while the page may go on using what it took from the window.
  // Leave the window as it was: original text, and proxies that just call their natives.
  window.addEventListener(
    'pagehide',
    (ev) => {
      if (!ev.isTrusted || ev.target !== document || ev.persisted) return; // persisted: may come back from the back/forward cache
      retired = true;
      stopFontMode();
      replacer.stop();
      retirePatches();
    },
    true,
  );
  if (window === window.top) {
    browser.runtime.onMessage.addListener((msg: PageStatusRequest) => {
      if (msg?.type !== 'pageStatus') return;
      const counts = replacer.countNames();
      const status: PageStatus = {
        host: siteHost(),
        enabled: settings.enabled,
        mode: settings.renderMode,
        domNames: counts.dom,
        fontNames: counts.font,
        fonts: fontReport(),
        timings: timings(),
      };
      return Promise.resolve(status);
    });
  }
  loadSettings().then(apply, (e) => debug('settings', e));
  onSettingsChanged(apply);
}
