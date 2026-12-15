# Name Replacer

A Firefox extension that shows other names in place of the ones you choose. Your screen shows
the replacements, but the website's own scripts only ever see the original text, so they can't
send the replacements anywhere. Text you type yourself is never changed.

## Install

1. Open the [latest release](https://github.com/wh1sker3/name-replacer/releases/latest) in
   Firefox (desktop, version 140 or newer).
2. Click `name-replacer-X.Y.Z.xpi` and confirm Firefox's "Add" prompt.

The file is signed by Mozilla, and installed copies update automatically. Firefox for Android
isn't supported yet.

## Use

- **Toolbar popup:** what's happening on the current page, timings, and this site's settings.
- **Settings page** (popup → "Names, defaults & all sites"): your names, the defaults, and
  per-site settings. A site setting also applies to its subdomains; the most specific one wins.

Two methods, chosen in Settings → Defaults → *Method* or per site:

- **Font** (default): the page text stays "Alice"; modified copies of the site's own web fonts
  *draw* it as "Zelda". Page scripts, copy/paste and Ctrl+F all see the original, because the
  original is all there is. Text that isn't in a patchable web font falls back to *Text*.
- **Text only:** names are replaced in the page text, and every way a page script could read
  that text back is patched to return the original.

Copying replaced text gives the original names (configurable). A request guard blocks or flags
outgoing requests that contain a replacement name, as a backstop.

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
- **That the extension is active:** timing, layout, small differences between the browser's
  own functions and our stand-ins for them, and in font mode a second, cookieless download of a
  font the page loaded (when it isn't cached yet).

What is guaranteed (and tested): no page can *read* a replacement name through any DOM API.

### Everything else

- **Brief flash on load:** settings load asynchronously, so original names might be visible for
  a moment on a slow start.
- **Not replaced:** attributes (tooltips, `alt`, `aria-label`), images, canvas, CSS `content`,
  and names split across elements (`<b>Alice</b> Smith` only replaces "Alice").
- **Ranges** that a page puts *inside* a name (not at its edges) may shift to the name's edge.
- **Guard blind spots:** WebSocket messages, binary/compressed/encrypted payloads, and
  replacement names glued into compound words.
- **Font mode** only helps where a site uses its own web fonts (many big sites use system fonts,
  which get *Text*). `letter-spacing` spaces a replaced name as one unit, and `<canvas>` text in
  a patched font shows the replacement. The font cache (up to 80 fonts, clearable per site in
  the popup) amounts to a list of font URLs from sites you visited.

## How it works

Everything runs at `document_start`, before any page script, in every frame. New same-origin
`about:blank` iframes get the content script synchronously, so a page can't take unpatched
functions from a fresh iframe.

| Part | File | What it does |
|---|---|---|
| Grammar | `src/shared/grammar.ts` | Forms per name: English possessive/plural, German genitive (`Annas`, `Hans'`), adjectives (`Merkel'sche`), plus custom forms |
| Matching | `src/shared/matcher.ts` | One regex per page language (from `lang` attributes), whole words, longest match first, case handling |
| Replacing | `src/content/replacer.ts` | Walks text nodes (incl. open and closed shadow roots) and follows DOM changes. Skips editable areas, form fields, `<option>`, `<textarea>` and scripts |
| Bookkeeping | `src/content/registry.ts` | Original text and replacement positions per text node; can show the originals for the duration of one native call |
| **Page patches** | `src/content/patches.ts` | Wraps every DOM read API (`textContent`, `innerHTML`, `innerText`, `data`, ranges, selection, `cloneNode`, XPath, `XMLSerializer`, …) so page scripts get the original text. The wrappers are Proxies in the page's realm; `Function.prototype.toString` shows them as native code |
| Observer hiding | `src/content/observers.ts` | Our DOM writes never reach the page's `MutationObserver`s; the page's own changes still do, in order |
| Request guard | `src/background/index.ts` | Checks URLs, headers and bodies. Names the site itself shows, or that you typed in that tab, are allowed |
| Font capture | `src/background/fonts.ts` | Copies web font downloads as they pass by (`filterResponseData`), so there are no extra requests. A fallback download only fetches what the page itself loaded, over http(s), never local-network addresses from a public page |
| Font decoding | `src/font/woff.ts`, `woff2.ts` | WOFF/WOFF2 → TTF/OTF with the browser's own deflate/Brotli, with strict size limits |
| Font patching | `src/font/rules.ts`, `gsub.ts` | Adds OpenType rules: ligature `A l i c e → Z`, then `Z → Z e l d a`, in a contextual rule that skips names inside words. Our rules run *before* the font's own (so "Steffi" works despite the "ffi" ligature). Everything else in the font stays byte-identical |
| Font install | `src/content/fontmode.ts` | Adds the patched faces with the `FontFace` API (a binary source, so a site's CSP `font-src` can't block it) and hides them from `document.fonts`, its events and iterators. A font only takes over once our copy has verifiably loaded |

The unit tests check with HarfBuzz that the patched font shapes "Alice" into exactly the glyphs
and positions (incl. kerning) the original font gives "Zelda". Patched fonts also pass OTS, the
sanitizer Firefox runs on every web font (checked manually with `pip install opentype-sanitizer`).

## Development

```sh
npm install
npm run dev        # build + launch a fresh Firefox with the extension
npm run watch      # rebuild on change
npm test           # typecheck + unit tests + end-to-end tests in real (headless) Firefox
npm run package    # dist → web-ext-artifacts/*.zip
```

The e2e tests use `/Applications/Firefox.app` (override with `FIREFOX_BIN`, show the browser
with `HEADFUL=1`). `test/e2e/pages/probe.js` and `test/e2e/fontmode.test.ts` are effectively the
list of attacks the extension defends against: add to them when you find a new one.

To load a local build: `npm run build`, then `about:debugging` → This Firefox → Load Temporary
Add-on → `dist/manifest.json`.

**Releasing:** add a `## X.Y.Z` section to `CHANGELOG.md`, bump `version` in
`src/static/manifest.json`, push, then push the tag `vX.Y.Z`. The release workflow tests, has
Mozilla sign it, publishes the GitHub release and updates `updates.json`.

## License

MIT. Test fonts: Lato by Łukasz Dziedzic, SIL Open Font License
(`test/fixtures/fonts/Lato-OFL.txt`).
