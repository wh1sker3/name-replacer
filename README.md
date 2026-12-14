# Name Replacer (Firefox, MV3)

Shows other names in place of the ones you choose. Your screen shows the replacements,
but the website's own scripts only ever see the original text, so they can't send the
replacements anywhere.

## Development

```sh
npm install
npm run dev        # build + launch a fresh Firefox with the extension (web-ext run)
npm run watch      # rebuild on change
npm test           # unit tests + end-to-end tests in real (headless) Firefox
npm run typecheck
npm run package    # dist → web-ext-artifacts/*.zip
```

Requires Firefox 140+. The e2e tests use `/Applications/Firefox.app` (override with `FIREFOX_BIN`,
show the browser with `HEADFUL=1`). Selenium downloads geckodriver automatically.

To load it manually: `npm run build`, then `about:debugging` → This Firefox → Load Temporary Add-on → `dist/manifest.json`.

## Settings

- **Settings page** (toolbar popup → "Names, defaults & all sites"): the names, the defaults
  (method, clipboard, request guard, grammar) and a list of per-site settings.
- **Popup**: what's happening on the current page (names replaced in the text, names drawn by
  patched fonts, which web fonts could be patched), timings (first pass, keeping up with page
  changes, extra time page reads cost, fonts ready and per-font patch time), plus this site's settings.
- A site setting overrides on/off, method, clipboard and request guard for that site and its
  subdomains; the most specific entry wins. "Default (…)" means: use the default.

## How it works

| Layer | File | What it does |
|---|---|---|
| Grammar | `src/shared/grammar.ts` | Generates forms per name: English possessive/plural, German genitive (`Annas`, `Hans'`), adjectives (`Merkel'sche`), plus custom forms |
| Matching | `src/shared/matcher.ts` | One regex per page language (from `lang` attributes), whole words, longest match first, case handling |
| Replacing | `src/content/replacer.ts` | Walks text nodes (incl. open and closed shadow roots) and follows DOM changes. Skips editable areas, form fields, `<option>`, `<textarea>` and scripts |
| Bookkeeping | `src/content/registry.ts` | Original text and replacement positions per text node. Can show the originals for the duration of a single native call |
| **Page patches** | `src/content/patches.ts` | Wraps every DOM read API (`textContent`, `innerHTML`, `innerText`, `data`, ranges, selection, `cloneNode`, XPath, `XMLSerializer`, …) so page scripts get the original text. The wrappers are Proxies made in the page's realm; `Function.prototype.toString` shows them as native code |
| Observer hiding | `src/content/observers.ts` | Our DOM writes never reach the page's `MutationObserver`s; the page's own changes still do, in order |
| Copy/drag | `src/content/clipboard.ts` | The clipboard gets the original names (configurable) |
| Request guard | `src/background/index.ts` | Backstop: blocks (or flags) requests whose URL, headers or body contain a replacement name. Names the site itself shows, or that you typed in that tab, are allowed |

All of this runs at `document_start`, before any page script, in every frame. New
same-origin `about:blank` iframes get our script synchronously, so a page can't take
unpatched functions from a fresh iframe.

## Font mode (default)

The default method (Settings → Defaults → *Method*; "Text only" switches it off). The text stays "Alice" in the DOM;
modified copies of the site's own web fonts *draw* "Alice" as "Zelda". Page scripts,
copy/paste and Ctrl+F all see the original, because the original is all there is.

| Step | File | What happens |
|---|---|---|
| Capture | `src/background/fonts.ts` | Copies every web font download as it passes by (`filterResponseData`), so there are no extra requests. Cached in IndexedDB. Fonts served from Firefox's memory cache don't pass by; those are downloaded once as a fallback, but only URLs the page itself downloaded (its resource timing list), only http(s), and never local-network addresses from a public page. So a page can't make the extension fetch anything it didn't load itself |
| Decode | `src/font/woff.ts`, `woff2.ts` | WOFF/WOFF2 → TTF/OTF using the browser's built-in deflate/Brotli. No WebAssembly |
| Patch | `src/font/rules.ts`, `gsub.ts` | Adds OpenType rules: ligature `A l i c e → Z`, then `Z → Z e l d a`, applied by a contextual rule that skips names inside words. Our rules run *before* the font's own (so "Steffi" works despite the "ffi" ligature). All grammar forms and capitalizations; `lang="de"`/`"en"` pick the matching forms via the font's language systems. Everything else in the font stays byte-identical |
| Install | `src/content/fontmode.ts` | The content script adds the patched faces with the `FontFace` API (binary source: a site's CSP `font-src` can't block it) and hides them from `document.fonts`, its events and iterators |
| Fallback | `src/content/replacer.ts` | Text replacement keeps covering everything else: system fonts, fonts that fail to download or patch, names with letters the font lacks, `font-feature-settings: "rlig" 0`. A font only takes over text once our copy has verifiably loaded |

Verified with HarfBuzz in the unit tests: the patched font shapes "Alice" into exactly
the glyphs and positions (incl. kerning) that the original font gives "Zelda". Patched
fonts also pass OTS, the sanitizer Firefox runs on every web font (checked with
`pip install opentype-sanitizer`, not part of `npm test`).

Font mode limits:
- Only works where the site uses its own web fonts. Many big sites use system fonts → text replacement.
- `letter-spacing` spaces a replaced name as one unit (slightly tighter).
- Text drawn into a `<canvas>` in that font shows the replacement too.
- Patched fonts and captured font files are cached in the extension's IndexedDB (up to 80 each), which also means a list of font URLs from sites you visited in font mode.

## Known limits

### What a site that targets this extension can find out

Ordinary sites and trackers don't look for this extension. A site written specifically to
unmask its users, though, can learn more than you might expect. If that is your situation,
weigh these before relying on it:

- **Which names you replace.** Replaced names change text width (in both methods). A page can
  measure many candidate names it renders itself and see which ones changed, which reveals the
  original names on your list and roughly how long each replacement is.
- **Which replacement names you use**, with the request guard on *Block*: a page can send
  requests containing guessed names and see which ones fail. *Flag only* or *Off* avoids this,
  at the cost of the guard's protection against accidental leaks.
- **The length of a replacement:** `Selection.getComposedRanges()` offsets and SVG text
  measurement (`getNumberOfChars()`, `getComputedTextLength()`, …) still report replaced text.
- **That the extension is active:** timing, layout, and in font mode a second, cookieless
  download of a font the page loaded (when it isn't cached yet).

### Everything else

- **Layout:** if the replacement has a different length, element sizes change (see above).
- **Brief flash on load:** settings load asynchronously, so original names might be visible
  for a moment before the first paint on a slow start.
- **Not replaced:** attributes (tooltips, `alt`, `aria-label`), images, canvas, CSS `content`,
  and names split across elements (`<b>Alice</b> Smith` only replaces "Alice").
- **Ranges** that a page puts *inside* a name (not at its edges) may shift to the name's edge.
- **Guard blind spots:** WebSocket messages, binary/compressed/encrypted payloads, and
  replacement names glued into compound words.
- The goal is that no page can *read* the replacement names through any DOM API; the e2e
  suites check that. Inference through the channels above is not prevented yet.

The e2e suites (`test/e2e/pages/probe.js`, `test/e2e/fontmode.test.ts`) are effectively a list
of the attacks we defend against. Add to them when you find a new one.

Test fonts: Lato by Łukasz Dziedzic, SIL Open Font License (`test/fixtures/fonts/Lato-OFL.txt`).
