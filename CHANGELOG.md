# Changelog

## 0.2.0

### New
- **Font mode is now the default** for new installs: names are drawn by patched copies of the
  site's own web fonts, so the page text itself stays untouched. Text that isn't in a patchable
  web font is still replaced as before. Existing installs keep the method they had; switch in
  Settings → Defaults → Method.
- **Timings in the popup:** how long replacing took, the cost of keeping up with page changes,
  the extra time page scripts spend reading text, and per web font how long it took and whether
  it came from the cache.
- **Clear a site's font cache** from the popup ("Clear & reload"). The page reloads so its fonts
  are captured and patched again.
- **Settings page and popup work on phones** and with always-visible scrollbars.

### Fixed
- The popup could scroll sideways when a page used many web fonts; it now shows one line per
  font family.
- Font mode missed fonts that a page only downloads after it has loaded.
- Pages that read `document.title` often (many web apps) were slowed down when the title
  contained a name: up to ~27 ms per read on large pages, now ~10 µs.

### Security
- A malicious font file (a "decompression bomb") could freeze the extension's background
  process. Fonts are now decoded with strict size limits.
- Font mode no longer downloads fonts or stylesheets a page declares but never loads itself, and
  never contacts local-network addresses on behalf of a public page.
- Releases: the signing keys are only available to the signing step, never to steps that run
  tests or third-party build code.
- The README now spells out what a site that specifically targets this extension can still find
  out (see "Known limits").

## 0.1.0

First release.
