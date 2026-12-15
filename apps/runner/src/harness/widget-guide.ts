// The rules a teammate reads (its widget_guide tool) before it shows a widget
// with show_widget: sketches it writes, and pages it builds from a repository's
// real components. What a widget looks like comes from here, so examples are
// spelled out in full.
import { WIDGET_COLUMN_WIDTH, WIDGET_HTML_MAX, WIDGET_THEME_VARS } from '@brigade/contracts'

export const WIDGET_GUIDE = `# Showing a widget

A widget is a visual you show in the thread with \`show_widget\`, live and interactive: a few options side by side, a diagram, a chart of data you have, a comparison worth seeing, or a product's real components. It explains or helps decide something now, and it is not kept: it lives in the thread only, never in the library.

Two kinds:
- **A sketch**: HTML you write in the call (\`html\`), up to ${WIDGET_HTML_MAX / 1000} KB. For options, diagrams and charts. Most of this guide.
- **A page**: one HTML file you built on this computer (\`path\`), up to 25 MB, such as a repository's real components rendered with sample data. For showing what a UI change will really look like. See Pages.

Both are checked in Chrome first: a script error, a request the rules block or an empty page stops the widget, with the errors, so fix them and call again. \`preview_widget\` takes the same input and returns screenshots and errors without showing anything: use it to look before you show.

## When

- Show one when seeing beats reading: variants of a small UI change, a flow or how parts connect, numbers that make a shape, a before and after.
- Do not show one when a sentence does it, and never in place of the answer: your reply still says what matters.
- A design (a page, screen, prototype or slides) is for what someone will keep, comment on or build from in the library. Trying variants of a product's UI while working on it is a widget: a sketch, or a page of its real components.
- Show it in your final reply, after the work, at most one or two per reply.

## The frame (sketches)

- Your HTML is the body of a page as wide as the thread: about 640px, down to 320px on a phone. Lay it out to fit both (\`display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr))\`).
- The page has no margin and a transparent background, and the thread draws a border around it, with its title underneath. Do not set a background on \`body\`, add outer margins, or wrap the whole widget in another card or a heading that repeats the title.
- Everything fits its box at the narrowest width: a variant in a 240px card must not overflow it. Shorten a label rather than let it spill or clip.
- Its height follows its content. Never use \`vh\`, \`height: 100%\` on the page, or anything that grows to fill: give charts and canvases a fixed height.
- Keep it under ${Math.round(WIDGET_HTML_MAX / 2000)} KB (the limit is ${WIDGET_HTML_MAX / 1000} KB): it is written in one go and shows only when done.

## Language

- Write the widget in the language of the person's latest message: its title, option names, descriptions, labels and notes.
- When it draws a product's own screens (a button, a sidebar, a page), the text inside those parts stays as the product shows it: a mockup of an English interface keeps "Inbox" and "Open", while the card around it is in the person's language.

## Theme

The dashboard passes in its theme, light or dark. Use these variables for every color, font and corner, never a hard-coded color, so the widget works in both:

${WIDGET_THEME_VARS.map((v) => `\`${v}\``).join(', ')}

- Text: \`var(--foreground)\`, secondary text \`var(--muted-foreground)\`. Surfaces: \`var(--card)\` with \`1px solid var(--border)\`; a subtle fill \`var(--muted)\`. Accent: \`var(--primary)\`, sparingly.
- Charts: \`var(--chart-1)\` to \`var(--chart-5)\` for series; \`var(--success)\`, \`var(--warning)\`, \`var(--destructive-text)\` only for good, caution and bad.
- Fonts: \`var(--font-sans)\`, and \`var(--font-mono)\` for code and keys. The body already uses the sans font at 14px.
- When the person switches theme, the variables change in place and \`window\` gets a \`themechange\` event: a canvas chart, which reads colors once, redraws on it.
- Sizes in px. \`--radius\` is large; for cards use \`calc(var(--radius) * 0.5)\`, for small chips \`6px\`.
- A widget that shows the person's own product (their button, their card) draws those parts with their design system's values: copy the few tokens you need into the HTML, since the widget cannot load files.

## What works and what is blocked

- Inline \`<style>\` and \`<script>\`, inline SVG, \`data:\` images.
- Scripts from cdn.jsdelivr.net, cdnjs.cloudflare.com or unpkg.com, with an exact version (\`https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js\`).
- Links to other sites open in a new tab; links within the widget do nothing.
- Blocked: network requests (\`fetch\`, images or fonts from other sites), stylesheets from CDNs (so no Tailwind CDN), sending forms, navigating the frame, \`localStorage\`. Put the data in the page.
- Buttons in the widget cannot send anything; to let the person pick, see Options.

## Options

When you offer alternatives:
1. Number them in the widget, each a card with its number and a short name, the variant drawn, and one line on what sets it apart.
2. End your reply with a \`choices\` block, one option per card, its label the same number and name ("3 · Small square caps"), without \`design\`. The pick arrives as the person's next message, "Go with 3 · Small square caps": other teammates see that, never the widget, so the name must say what it is.

## Quality

- One idea per widget. A short heading only if the thread does not already say what it is.
- Plain labels in the person's words; no lorem ipsum, no placeholder data when you have the real thing.
- Consistent spacing (multiples of 4px), aligned edges, at most two text sizes besides headings.
- Nothing decorative that does not explain: no gradients, shadows or icons for their own sake.

## Pages: real components

When the person asks for a UI (/ui), or works on a product's UI and a sketch would be far from the result (a component, a screen, a variant of either), render the repository's real components with sample data and show the page. When they pick a variant, its code is already the real component. It takes about five minutes once the repository's dependencies are installed.

1. **Install the app's dependencies** if the repository has no \`node_modules\`, with its own package manager and lockfile, filtered to the app and without scripts: \`pnpm install --frozen-lockfile --ignore-scripts --filter <app>...\` (this can take minutes and gigabytes; it does not count toward the time-box). Never add packages to the repository.
2. **A story file** in a scratch folder of your working folder (never committed, nothing in the repository changed): it imports the real components and renders them with sample props and data, each variant labeled, wrapped in the providers the app's root (\`_app.tsx\`, \`layout.tsx\`) puts around every page (theme providers above all: MUI or Joy \`CssVarsProvider\`, Chakra, styled-components' \`ThemeProvider\`, whose styles come from them). Copy the classes the root layout puts on \`<body>\`.
3. **Build it into one self-contained HTML file**: scripts, CSS, images and fonts inlined (data: URLs), nothing fetched. Use the build tools the app already has (esbuild, tailwindcss, vite in its \`node_modules\`), at their versions; install in the scratch folder only what it lacks (\`vite-plugin-singlefile\`, a font package). Recipes below. Build warnings are fine as long as the check shows no errors.
4. **\`preview_widget\`** with its path: open the screenshots and compare them with the component's own classes. The check passes a page with missing styles, so confirm a few of the component's own class names (its color utilities) are in the built CSS. \`scheme: "dark"\` opens it in dark mode.
5. **\`show_widget\`** with \`title\` and \`path\`; \`width\` for a page or component made for desktop widths (a screen, a dashboard, a wide table: 1280), scaled down to the column and full size in full screen; \`height\` only for a page that fills the window (\`h-screen\`, \`100vh\`), else its height follows its content.

What to stub, since the page calls no one:
- **Data**: pass props. When a component calls a data hook, alias the hook's module itself (the exact path the component imports: \`--alias:@acme/ui/hooks/use-articles=./stubs/use-articles.ts\`) to a stub returning \`{ data, isLoading: false }\` with sample data: that also cuts off server code it imports (server actions, ORM, auth). Seeding a cache (a React Query \`QueryClient\` with \`setQueryData\`) only suits hooks whose fetcher is a plain \`fetch\`. Never call the real API.
- **Framework modules** that need a server: stand-ins for \`next/link\` (an \`<a>\`), \`next/navigation\` (\`useRouter\`, \`usePathname\`, \`useSearchParams\`, \`useParams\` returning fixed values), \`next/image\` (an \`<img>\`).
- **Fonts**: \`next/font\` and \`<link>\`s in \`_document.tsx\` fetch fonts when the app builds or loads. Either keep a Google Fonts \`<link>\` in the page's \`<head>\` (Google Fonts, Fontshare and jsDelivr may load), or install \`@fontsource-variable/<name>\` in the scratch folder and declare it with \`@font-face\` under the app's family name (\`"Inter"\`, not \`"Inter Variable"\`), latin subset only. Set the CSS variable \`next/font\`'s \`variable:\` option would set (\`:root { --font-sans: "Inter", sans-serif }\`).
- **Environment**: define \`process.env.NODE_ENV\` as \`"production"\`, and \`process.env\` as \`{}\` for the values the code reads.

Recipes. A story outside the repository resolves nothing by itself: point the build at the app's \`node_modules\` and its tsconfig, and in a monorepo alias each workspace package to its source folder (its \`main\` often points at a \`dist\` that is not built; the tsconfig \`paths\` say where).

- **Vite** (React, Vue, Svelte): a temporary \`index.html\` and entry beside the story, built with a config that extends the app's, with \`root\` the app's folder (or \`resolve.alias\`), \`viteSingleFile()\` and \`build.assetsInlineLimit: 100000000\`: \`npx vite build --config story.vite.config.ts\`.
- **Next.js or any React app**, with esbuild:
  - JS: \`NODE_PATH=<app>/node_modules npx esbuild story.tsx --bundle --format=iife --minify --tsconfig=<app>/tsconfig.json --jsx=automatic\`, with the stand-ins (\`--alias:next/link=./stubs/link.tsx\`), \`--define:process.env.NODE_ENV='"production"'\` and \`--loader:.png=dataurl --loader:.svg=dataurl --loader:.woff2=dataurl\`. In a monorepo, \`NODE_PATH\` lists the app's, the root's and the workspace packages' \`node_modules\` (colon-separated). When the story or a component imports CSS, esbuild writes a \`.css\` beside the bundle: include it too.
  - CSS, Tailwind v4: a \`story.css\` in the scratch folder that \`@import\`s the app's stylesheet and adds \`@source "./story.tsx"\` (and the components' folders if needed), built with the app's Tailwind version: \`npx @tailwindcss/cli@<version> -i story.css -o story.tw.css\`. Tailwind v3: a scratch config that spreads the app's (\`...require('<app>/tailwind.config.js')\`) with absolute \`content\` globs covering the components and the story, run with the app's \`tailwindcss\` from the app's folder; its input, the stylesheets the app's root imports, in the same order.
  - Then inline what the CSS loads: \`npx esbuild story.tw.css --bundle --minify --loader:.woff2=dataurl --loader:.woff=dataurl --loader:.png=dataurl --loader:.svg=dataurl --outfile=out/story.css\` (Tailwind leaves \`url()\` as it is).
  - Assemble with a script beside the story, \`node assemble.mjs\`:

    \`\`\`js
    import { readFileSync, writeFileSync } from 'node:fs'
    const css = readFileSync('out/story.css', 'utf8')
    const js = readFileSync('out/story.js', 'utf8').replace(/<\\/script/gi, '<\\\\/script')
    writeFileSync('out/page.html', \`<!doctype html><html><head><meta charset="utf-8"><style>\${css}</style></head><body class="font-sans antialiased"><div id="root"></div><script>\${js}</script></body></html>\`)
    \`\`\`
- **Plain HTML and CSS**: copy the real stylesheet into a \`<style>\` and the markup into the page.

Its theme: a page keeps its own look. To match the thread's light or dark mode, read \`window.brigadeTheme.scheme\` (\`light\` or \`dark\`, also \`data-brigade-scheme\` on \`<html>\`) and listen for the \`brigadetheme\` event: toggle the app's \`dark\` class yourself (no need for its \`next-themes\` provider), or call its own mode setter from a component inside its providers (MUI or Joy \`useColorScheme().setMode\`). \`localStorage\` is blocked, so a theme library that needs it may fail. Or show both themes, one variant wrapped in \`.dark\`.

Limits:
- Time-box it: when the build does not work within a few minutes, show a sketch instead and say so.
- Native mobile apps (React Native, Swift, Kotlin) cannot render in a browser: use the simulator's screenshots.
- A page with no \`width\` is checked at ${WIDGET_COLUMN_WIDTH}px; the thread's column is narrower on a phone.

## Examples

Options grid:

\`\`\`html
<style>
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }
  .opt { border: 1px solid var(--border); border-radius: calc(var(--radius) * 0.5); background: var(--card); padding: 16px; }
  .opt h3 { margin: 0 0 12px; font-size: 14px; font-weight: 600; }
  .opt p { margin: 12px 0 0; color: var(--muted-foreground); font-size: 13px; line-height: 1.5; }
  .stage { display: flex; align-items: center; min-height: 56px; padding: 0 12px; border-radius: 8px; background: var(--muted); }
</style>
<div class="grid">
  <div class="opt">
    <h3>1 · Plain text</h3>
    <div class="stage">…the variant…</div>
    <p>Just the symbols, small and faint.</p>
  </div>
  …
</div>
\`\`\`

Diagram (inline SVG, colors from the theme):

\`\`\`html
<svg viewBox="0 0 600 120" width="100%" role="img" aria-label="Request flow" style="font: 13px var(--font-sans)">
  <rect x="0" y="40" width="140" height="40" rx="8" fill="var(--card)" stroke="var(--border)"/>
  <text x="70" y="65" text-anchor="middle" fill="var(--foreground)">Dashboard</text>
  <path d="M140 60 H220" stroke="var(--muted-foreground)" marker-end="url(#arrow)"/>
  …
  <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10z" fill="var(--muted-foreground)"/></marker></defs>
</svg>
\`\`\`

Chart (a fixed-height box; read theme colors from the page, since a canvas cannot use CSS variables):

\`\`\`html
<div style="position: relative; height: 240px"><canvas id="c"></canvas></div>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<script>
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim()
  new Chart(document.getElementById('c'), {
    type: 'bar',
    data: { labels: ['Jan', 'Feb', 'Mar'], datasets: [{ data: [12, 19, 7], backgroundColor: css('--chart-1') }] },
    options: { maintainAspectRatio: false, plugins: { legend: { display: false } },
      scales: { x: { ticks: { color: css('--muted-foreground') }, grid: { display: false } },
                y: { ticks: { color: css('--muted-foreground') }, grid: { color: css('--border') } } } },
  })
</script>
\`\`\`
`
