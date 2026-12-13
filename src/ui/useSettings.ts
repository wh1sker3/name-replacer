import { useEffect, useRef, useState } from 'preact/hooks';
import { loadSettings, onSettingsChanged, saveSettings } from '../shared/storage.ts';
import type { Settings } from '../shared/types.ts';

/** Settings state that saves itself (debounced) and follows changes made elsewhere. */
export function useSettings(): [Settings | null, (update: (s: Settings) => Settings) => void] {
  const [settings, setSettings] = useState<Settings | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const pending = useRef<Settings | null>(null);

  useEffect(() => {
    loadSettings().then(setSettings);
    onSettingsChanged((s) => {
      if (!pending.current) setSettings(s);
    });
  }, []);

  const update = (fn: (s: Settings) => Settings) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const next = fn(prev);
      pending.current = next;
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        const s = pending.current;
        pending.current = null;
        if (s) saveSettings(s);
      }, 250);
      return next;
    });
  };
  return [settings, update];
}
