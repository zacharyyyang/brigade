// A design for the sample workspace (seed-workspace.ts): Acme's web app, twelve screens in
// four sections, to try the design canvas on (docs/design-canvas-plan.md): its rows and
// sections, a screen opened alone, the screen list, the minimap and a board's own knobs.

type Screen = {
  file: string
  title: string
  section: string
  heading: string
  lead: string
  /** Cards under the heading: their titles. */
  cards: string[]
  width?: number
  height?: number
}

const SCREENS: Screen[] = [
  {
    file: 'index.html',
    title: '1 · Home',
    section: 'Public pages',
    heading: 'Projects your team finishes',
    lead: 'Plan the work, see who is on what, ship on time.',
    cards: ['Boards', 'Timelines', 'Reports'],
  },
  {
    file: 'pricing.html',
    title: '2 · Pricing',
    section: 'Public pages',
    heading: 'Simple pricing',
    lead: 'Start free. Pay per seat when your team grows.',
    cards: ['Free', 'Teams', 'Business'],
  },
  {
    file: 'blog.html',
    title: '3 · Blog',
    section: 'Public pages',
    heading: 'From the team',
    lead: 'How we build Acme, and how teams use it.',
    cards: ['Shipping weekly', 'Remote rituals', 'Our roadmap'],
  },
  {
    file: 'signin.html',
    title: '4 · Sign in',
    section: 'Account',
    heading: 'Welcome back',
    lead: 'Sign in with your work email.',
    cards: ['Email', 'Password'],
  },
  {
    file: 'signup.html',
    title: '5 · Sign up',
    section: 'Account',
    heading: 'Create your workspace',
    lead: 'Free for teams up to five.',
    cards: ['Name', 'Email', 'Team size'],
  },
  {
    file: 'reset.html',
    title: '5b · Reset password',
    section: 'Account',
    heading: 'Reset your password',
    lead: 'We will email you a link.',
    cards: ['Email'],
  },
  {
    file: 'dashboard.html',
    title: '6 · Dashboard',
    section: 'App',
    heading: 'Good morning, Ada',
    lead: '3 projects due this week.',
    cards: ['Website relaunch', 'Mobile app', 'Fall launch'],
  },
  {
    file: 'projects.html',
    title: '7 · Projects',
    section: 'App',
    heading: 'Projects',
    lead: '12 active, 4 archived.',
    cards: ['Website relaunch', 'Mobile app', 'Fall launch', 'Support macros'],
  },
  {
    file: 'project.html',
    title: '8 · Project',
    section: 'App',
    heading: 'Website relaunch',
    lead: 'Due Oct 30 · 8 of 14 tasks done.',
    cards: ['To do', 'In progress', 'Done'],
  },
  {
    file: 'settings.html',
    title: '9 · Settings',
    section: 'App',
    heading: 'Settings',
    lead: 'Your workspace, members and billing.',
    cards: ['Workspace', 'Members', 'Billing'],
  },
  {
    file: 'mobile-home.html',
    title: '10 · Home, phone',
    section: 'Mobile',
    heading: 'Today',
    lead: '3 tasks due.',
    cards: ['Review copy', 'Ship pricing', 'Call Globex'],
    width: 390,
    height: 844,
  },
  {
    file: 'mobile-project.html',
    title: '11 · Project, phone',
    section: 'Mobile',
    heading: 'Website relaunch',
    lead: '8 of 14 done.',
    cards: ['To do', 'In progress', 'Done'],
    width: 390,
    height: 844,
  },
]

function page(screen: Screen) {
  const phone = (screen.width ?? 1280) < 600
  const links = SCREENS.filter((s) => (s.width ?? 1280) >= 600)
    .slice(0, 4)
    .map((s) => `<a href="${s.file}">${s.title.replace(/^\S+ · /, '')}</a>`)
    .join('')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${screen.title}</title>
<style>
  :root { --brand: #7c3aed; --radius: 12px; --ink: #18181b; --muted: #71717a; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; color: var(--ink); background: #fafafa; }
  header { display: flex; align-items: center; gap: 24px; padding: ${phone ? '16px 20px' : '20px 48px'}; background: #fff; border-bottom: 1px solid #e4e4e7; }
  header strong { color: var(--brand); font-size: 18px; }
  nav { display: ${phone ? 'none' : 'flex'}; gap: 20px; }
  nav a { color: var(--muted); text-decoration: none; font-size: 14px; }
  main { padding: ${phone ? '24px 20px' : '64px 48px'}; }
  h1 { margin: 0 0 8px; font-size: ${phone ? '28px' : '44px'}; }
  p.lead { margin: 0 0 32px; color: var(--muted); font-size: ${phone ? '15px' : '18px'}; }
  .cards { display: grid; grid-template-columns: repeat(${phone ? 1 : Math.min(3, screen.cards.length)}, minmax(0, 1fr)); gap: 16px; }
  .card { background: #fff; border: 1px solid #e4e4e7; border-radius: var(--radius); padding: 24px; min-height: ${phone ? 88 : 160}px; }
  .card h2 { margin: 0 0 8px; font-size: 17px; }
  .card p { margin: 0; color: var(--muted); font-size: 14px; }
  .cta { display: inline-block; margin-top: 32px; padding: 12px 20px; border-radius: var(--radius); background: var(--brand); color: #fff; text-decoration: none; font-weight: 600; }
</style>
</head>
<body>
<header data-id="header"><strong>Acme</strong><nav>${links}</nav></header>
<main>
  <h1 data-id="heading">${screen.heading}</h1>
  <p class="lead" data-id="lead">${screen.lead}</p>
  <div class="cards">
${screen.cards.map((c, i) => `    <div class="card" data-id="card-${i + 1}"><h2>${c}</h2><p>A short line about ${c.toLowerCase()}.</p></div>`).join('\n')}
  </div>
  <a class="cta" data-id="cta" href="signup.html">Get started</a>
</main>
</body>
</html>
`
}

/** The design's folder in the library, under the Website project. */
export const SAMPLE_DESIGN_FOLDER = 'Projects/Website/web-app.design'

/** Its files, by their path in the folder. */
export function sampleDesignFiles(): Record<string, string> {
  const manifest = {
    title: 'Acme web app',
    description: 'The public site, account pages, the app and its phone screens.',
    boards: SCREENS.map((s) => ({
      file: s.file,
      title: s.title,
      section: s.section,
      ...(s.width ? { width: s.width } : {}),
      ...(s.height ? { height: s.height } : {}),
    })),
  }
  const knobs = {
    knobs: [
      { var: '--brand', label: 'Brand color', type: 'color', value: '#7c3aed' },
      {
        var: '--radius',
        label: 'Card corners',
        type: 'range',
        min: 0,
        max: 24,
        step: 1,
        unit: 'px',
        value: '12px',
        boards: ['dashboard.html', 'projects.html', 'project.html', 'settings.html'],
      },
    ],
  }
  return {
    'design.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'knobs.json': `${JSON.stringify(knobs, null, 2)}\n`,
    ...Object.fromEntries(SCREENS.map((s) => [s.file, page(s)])),
  }
}
