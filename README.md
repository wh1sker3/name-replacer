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

## Known limits

- **Layout:** if the replacement has a different length, element sizes change. A page could
  notice that something changed (not what changed).
- **Brief flash on load:** settings load asynchronously, so original names might be visible
  for a moment before the first paint on a slow start.
- **Not replaced:** attributes (tooltips, `alt`, `aria-label`), images, canvas, CSS `content`,
  and names split across elements (`<b>Alice</b> Smith` only replaces "Alice").
- **Ranges** that a page puts *inside* a name (not at its edges) may shift to the name's edge.
- **Guard blind spots:** WebSocket messages, binary/compressed/encrypted payloads, and
  replacement names glued into compound words.
- A determined site can still find signs that *some* extension is active (timing, layout,
  rare `selectionchange` events). The goal is that it never receives the replacement names.

The e2e suite (`test/e2e/pages/probe.js`) is effectively a list of the attacks we defend against.
Add to it when you find a new one.
