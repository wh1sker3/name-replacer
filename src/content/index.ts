/**
 * Content script entry. Runs at document_start in every frame, before any page script.
 * Patches are installed synchronously (so the page can't grab unpatched functions first);
 * they stay inert until something is actually replaced.
 */
import { isSiteExcluded, defaultSettings } from '../shared/defaults.ts';
import { targetTerms } from '../shared/matcher.ts';
import { loadSettings, onSettingsChanged, type Message } from '../shared/storage.ts';
import type { Settings } from '../shared/types.ts';
import { installClipboard } from './clipboard.ts';
import { P, debug } from './env.ts';
import { installPatches } from './patches.ts';
import * as replacer from './replacer.ts';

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

function apply(s: Settings) {
  settings = s;
  const active = s.enabled && !isSiteExcluded(s, siteHost());
  if (active) replacer.start(s);
  else replacer.stop();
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
  installTypedTracking();
  loadSettings().then(apply, (e) => debug('settings', e));
  onSettingsChanged(apply);
}
