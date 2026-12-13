import type { FaceSpec } from './storage.ts';

/**
 * Our injected @font-face rules carry `font-feature-settings: "nrpl" 1` (a tag no font
 * uses, so it does nothing). It lets the content script recognize our faces in
 * document.fonts and hide them from the page.
 */
export const MARKER_FEATURE = 'nrpl';

export function normFamily(family: string): string {
  return family.trim().replace(/^(['"])(.*)\1$/, '$2').trim().toLowerCase();
}

/** First family of a computed `font-family` list. */
export function firstFamily(list: string): string {
  const m = list.match(/^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,]+)/);
  return m ? normFamily(m[1]) : '';
}

export function parseSrcUrls(src: string, base: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)\s]*))\s*\)/g)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
    if (!raw) continue;
    try {
      out.push(new URL(raw, base).href);
    } catch {
      /* invalid URL */
    }
  }
  return out;
}

const FONT_FACE_RULE = 5;
const IMPORT_RULE = 3;

/** Collects @font-face rules (recursing into @import, @media, @supports, @layer, …). */
export function facesFromRules(rules: CSSRuleList, base: string, out: FaceSpec[], unreadable: string[], depth = 0) {
  if (depth > 8) return;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.type === FONT_FACE_RULE) {
      const st = (rule as CSSFontFaceRule).style;
      const family = normFamily(st.getPropertyValue('font-family'));
      const urls = parseSrcUrls(st.getPropertyValue('src'), base);
      if (!family || !urls.length) continue;
      out.push({
        family,
        urls,
        weight: st.getPropertyValue('font-weight') || 'normal',
        style: st.getPropertyValue('font-style') || 'normal',
        stretch: st.getPropertyValue('font-stretch') || 'normal',
        unicodeRange: st.getPropertyValue('unicode-range') || '',
      });
    } else if (rule.type === IMPORT_RULE) {
      const sheet = (rule as CSSImportRule).styleSheet;
      if (!sheet) continue;
      const href = sheet.href ?? base;
      try {
        facesFromRules(sheet.cssRules, href, out, unreadable, depth + 1);
      } catch {
        unreadable.push(href);
      }
    } else if ('cssRules' in rule) {
      facesFromRules((rule as CSSGroupingRule).cssRules, base, out, unreadable, depth + 1);
    }
  }
}

export function faceKey(f: FaceSpec): string {
  return [f.family, f.weight, f.style, f.stretch, f.unicodeRange, f.urls.join(' ')].join('|');
}
