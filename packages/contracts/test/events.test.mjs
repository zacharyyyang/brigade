import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentEvent, Ask, AskReply, Widget, WIDGET_HTML_MAX } from '../dist/events.js'

const at = '2026-10-13T08:00:00.000Z'

test('reads the repositories a teammate has checked out in a thread', () => {
  const event = {
    at,
    type: 'repositories.changed',
    teammateId: 'cody',
    repositories: ['acme/api', 'acme/web'],
  }
  assert.deepEqual(AgentEvent.parse(event), event)
  assert.deepEqual(AgentEvent.parse({ at, type: 'repositories.changed', repositories: [] }), {
    at,
    type: 'repositories.changed',
    repositories: [],
  })
})

test('refuses a repositories report without its list, or with too many', () => {
  assert.equal(AgentEvent.safeParse({ at, type: 'repositories.changed' }).success, false)
  const many = Array.from({ length: 51 }, (_, i) => `acme/repo-${i}`)
  assert.equal(
    AgentEvent.safeParse({ at, type: 'repositories.changed', repositories: many }).success,
    false,
  )
})

test('reads a widget, and refuses one without HTML or with too much', () => {
  const widget = { title: 'Six ways to show the shortcut', html: '<div>1 · Plain text</div>' }
  assert.deepEqual(Widget.parse(widget), widget)
  assert.equal(Widget.safeParse({ ...widget, html: '' }).success, false)
  assert.equal(Widget.safeParse({ ...widget, title: '' }).success, false)
  assert.equal(
    Widget.safeParse({ ...widget, html: 'x'.repeat(WIDGET_HTML_MAX + 1) }).success,
    false,
  )
})

test('a GitHub access ask may name the repository it needs, as owner/name', () => {
  const ask = (app) => ({ id: 'a1', type: 'access', kind: 'connection', what: 'GitHub', app })
  const parsed = Ask.parse(
    ask({ kind: 'github', scope: 'read_write', repository: 'TheWrappingCompany/lovadesk.git' }),
  )
  assert.equal(parsed.app.repository, 'thewrappingcompany/lovadesk')
  assert.equal(Ask.parse(ask({ kind: 'github', scope: 'read' })).app.repository, undefined)
  for (const repository of ['lovadesk', 'https://github.com/acme/web', 'acme/..'])
    assert.equal(
      Ask.safeParse(ask({ kind: 'github', scope: 'read', repository })).success,
      false,
      repository,
    )
  // Only GitHub has repositories.
  assert.equal(
    Ask.safeParse(ask({ kind: 'linear', scope: 'read', repository: 'acme/web' })).success,
    false,
  )
})

test('a library access ask normalizes folder paths and validates libraryScope replies', () => {
  const folder = Ask.parse({
    id: 'a1',
    type: 'access',
    kind: 'library',
    what: 'Projects/Website',
    library: { path: '/Projects/Website/' },
  })
  assert.deepEqual(folder.library, { path: 'Projects/Website', scope: 'read_write' })

  const whole = Ask.parse({
    id: 'a2',
    type: 'access',
    kind: 'library',
    what: 'Document library',
    library: { path: ' / ', scope: 'read' },
  })
  assert.deepEqual(whole.library, { path: undefined, scope: 'read' })

  for (const bad of ['../secret', 'Projects/.hidden'])
    assert.equal(
      Ask.safeParse({
        id: 'a3',
        type: 'access',
        kind: 'library',
        what: 'Library',
        library: { path: bad },
      }).success,
      false,
      bad,
    )

  assert.deepEqual(AskReply.parse({ type: 'access', granted: true, libraryScope: 'folder' }), {
    type: 'access',
    granted: true,
    libraryScope: 'folder',
  })
  assert.deepEqual(AskReply.parse({ type: 'access', granted: true, libraryScope: 'library' }), {
    type: 'access',
    granted: true,
    libraryScope: 'library',
  })
})
