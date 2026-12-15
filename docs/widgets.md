# Widgets

A widget is a visual a teammate shows in a thread with `show_widget`, live and interactive, for seeing
something now. It is never kept in the library: it lives and goes with the thread. Designs are for what
people keep. `widget_guide` (`apps/runner/src/harness/widget-guide.ts`) holds the rules teammates read.

## Two kinds

- **Sketch**: `{ title, html }`, HTML the teammate writes in the call (up to 30 KB, `WIDGET_HTML_MAX`). The
  dashboard frames it from the event itself (`srcdoc`), as it always has.
- **Page**: `{ title, path, width?, height? }`, one self-contained HTML file on the teammate's computer (up
  to 25 MB, a thread file's limit), such as a bundle of a repository's real components with sample data.
  `width` is the width it is made for (scaled down to the column), `height` its height when it fills the
  window.

`ShowWidget` in `packages/contracts/src/widgets.ts` takes one or the other, never both.

## Checked before it shows

The runner opens every widget in the computer's Chrome, as the teammate (`apps/runner/src/widget-check.ts`,
like `design-shot.ts`), under the rules it will have in the thread. A widget is refused, with the errors, on:

- a script error, under the same sandbox as in the thread (an opaque origin: no storage, no cookies);
- something its rules blocked (a request, an image from another site);
- a page that sends itself to another address;
- an empty page: nothing drawn, no text, image, control or box CSS paints.

A page that has no `height` and is as tall as any window it is in (`100vh`, `h-screen`) is refused too: its
frame could never size to it. Console errors and failed loads come back as warnings. Without Chrome, a sketch
shows unchecked, as before, and a page shows unchecked with no screenshot. The 25 MB limit is on what the
thread keeps, the page with its bridge (`WIDGET_PAGE_INPUT_MAX` for the file itself). `preview_widget` runs the same
check and returns screenshots and errors, without showing anything (`scheme: "dark"` opens it in dark mode).

## Where a page lives

The runner puts the page's bridge first in its `<head>` (`widgetPageDocument`). It uploads the page and a JPEG
screenshot as the thread's own files, plus a second one in dark mode when the page looks different in it: attachments of source `teammate` with the thread's `sessionId`, through
the usual runner upload routes. They are linked to no message, so they never reach teammates' folders, and
they go with the thread (`thread-delete.ts`). The call's result names them (`widgetPage`, `widgetShot`,
`widgetShotDark`, `widgetWidth`, `widgetHeight`); the event keeps only that, and `widgetPageRef` reads it back.

## How the dashboard shows a page

- `POST /api/threads/:id/widgets/view` with `{ ids: [page, shot?] }` (`apps/api/src/widgets.ts`) checks that
  the member may see the thread (a private one only by whoever started it) and that each file is a widget
  file of that thread, then signs an address for each: `<DESIGN_URL>/w/<token>`, for 4 hours, with a key of
  its own (`widget-view:`), so a design's address cannot open a widget, nor the other way.
- `/w/<token>` answers only on the sandbox host (`sandboxHostOnlyDesigns`). It serves the file with
  `WIDGET_PAGE_CSP`, plus `sandbox allow-scripts allow-forms` and `frame-ancestors` the dashboard. The page
  runs in an opaque origin and can run its own scripts and scripts from public CDNs. It can load styles and
  fonts from Google Fonts, Fontshare and jsDelivr, and use images only as `data:` and `blob:` URLs. It can call
  no one: `connect-src` is limited to `data:` and `blob:`, and `form-action 'none'`. A form's submit handler
  still runs.
- `WidgetPageFrame` (`apps/web/components/widget-frame.tsx`) shows the screenshot (the dark one in a dark
  dashboard) until the widget comes within about a screen of the thread's view (an IntersectionObserver
  rooted on the thread's scroller: margins around the window would not count inside it). It then mounts the
  page live, hidden over its screenshot until it has loaded and painted, then swaps them in one frame, so a
  blank frame never shows. It unmounts it only once it is several screens away: the gap keeps a frame scrolled back and
  forth from loading again. A frame mounted again opens at the height its page last reported, and keeps one
  address while mounted, so a new address does not reload it. A page with a `width` wider than the column is
  scaled down with a CSS transform and stays usable. Its full-screen button sits in the card's top right corner,
  shown on hover or focus (always on touch screens); the title is under the card. Full screen opens a dialog
  that fits the page (its `width`, its height, at most the window's), with a spinner until the page shows.
  Sketches get the same full-screen button.

## The shell

A page is framed inside a shell, a document of the dashboard's own (`widgetShellDocument`), not sandboxed so
the sandbox host's `frame-ancestors` still sees the dashboard. Its rules (`frame-src` the page's exact
address) let its one child frame, the sandboxed page, hold that address and nothing else: a page that sends
itself elsewhere, during its first load or later, is stopped before any request leaves, and the shell tells
the dashboard (`navigated`), which replaces the widget with a notice. The shell passes the page's messages
up and the dashboard's down. The page is shown only once it has loaded and its bridge has said its height.
Sketches are framed from `srcdoc` as before, without a shell: their rules cannot stop a navigation of their
own frame.

## The bridge

Both kinds post `{ source: 'brigade-widget' }` messages to the dashboard: `height`, the first `error`, and
`open` for a link to another site, which the dashboard opens in a new tab (`widgetMessage` keeps only http
and https). Links within the widget do nothing; anchors still scroll. A second load of a frame means it
navigated itself away, and it is replaced with a notice.

A sketch gets the dashboard's theme variables, applied to its root, and a `themechange` event on each
change. A page keeps its own look: the theme is only offered, as `window.brigadeTheme`
(`{ scheme, vars }`), `data-brigade-scheme` on `<html>`, and a `brigadetheme` event. It arrives in the
address's fragment at load (`#theme=`), then by message.

## Real components from any repository

There is no build step in Brigade. The guide's "Pages: real components" section teaches teammates to use
the repository's own tools:

1. write a story file in a scratch folder;
2. stub data hooks and Next-only modules;
3. build one self-contained file (Vite with `vite-plugin-singlefile`, or esbuild plus the app's CSS);
4. check it with `preview_widget`, then show it.

Native mobile apps are not covered. A per-repository script (Brigade's own, with the demo's data) can come
later.
