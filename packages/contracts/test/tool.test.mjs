import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ToolManifest,
  declaredOperations,
  declaresOperation,
  fillQuery,
  queriesOf,
  queryOf,
  retiredAppFolderRefusal,
  toolFolderOf,
  toolManifestPath,
  toolName,
} from '../dist/index.js'

test('an app is the folder its path is in, or is', () => {
  assert.equal(toolFolderOf('a/review.webapp/app.js'), 'a/review.webapp')
  assert.equal(toolFolderOf('a/review.webapp'), 'a/review.webapp')
  assert.equal(toolFolderOf('a/.webapp/x'), undefined)
  assert.equal(toolName('a/clip-review.webapp'), 'clip-review')
  assert.equal(toolName('a/plain'), 'plain')
  // A folder ending in .app (a macOS bundle, or a domain such as acme.app) is not one.
  assert.equal(toolFolderOf('Sites/acme.app/index.html'), undefined)
  assert.equal(toolManifestPath('a/review.webapp'), 'a/review.webapp/app.json')
})

test('a folder of another suffix is not an app', () => {
  assert.equal(toolFolderOf('a/review.tool/app.js'), undefined)
  assert.equal(toolFolderOf('a/b.design/index.html'), undefined)
})

test('app.json is lenient: a bad entry is left out, not the manifest', () => {
  const parsed = ToolManifest.parse({
    title: 'Review',
    reads: ['Film/clips', '../etc', 7],
    apps: [{ kind: 'github' }, { access: 'read' }, { kind: 'posthog', access: 'read_write' }],
    hosts: ['https://api.example.com', 'http://plain.example.com', 'https://x.com/path'],
  })
  assert.deepEqual(parsed.reads, ['Film/clips'])
  assert.deepEqual(parsed.apps, [
    { kind: 'github', access: 'read' },
    { kind: 'posthog', access: 'read_write' },
  ])
  assert.deepEqual(parsed.hosts, ['https://api.example.com'])
})

test('an app lists the operations it calls; a bad list allows none, a missing one all', () => {
  const parsed = ToolManifest.parse({
    apps: [
      {
        kind: 'github',
        operations: ['github_list_pull_requests', 'has space', 7, 'github_list_pull_requests'],
      },
      { kind: 'posthog', operations: 'posthog_query' },
      { kind: 'linear', operations: [] },
      { kind: 'stripe' },
    ],
  })
  assert.deepEqual(
    parsed.apps.map((a) => a.operations),
    [['github_list_pull_requests'], [], [], undefined],
  )
  // A need without the key has none, rather than an undefined one.
  assert.equal('operations' in parsed.apps[3], false)
  const [github, posthog, linear, stripe] = parsed.apps
  assert.equal(declaresOperation([github], 'github_list_pull_requests'), true)
  assert.equal(declaresOperation([github], 'github_merge_pull_request'), false)
  assert.equal(declaresOperation([posthog], 'posthog_query'), false)
  assert.equal(declaresOperation([linear], 'linear_list_issues'), false)
  assert.equal(declaresOperation([stripe], 'anything'), true)
  // Two needs of one kind: either one's list, or all when one lists none.
  assert.equal(declaresOperation([github, linear], 'github_list_pull_requests'), true)
  assert.equal(declaresOperation([github, stripe], 'github_merge_pull_request'), true)
  // No need of the account's kind: nothing.
  assert.equal(declaresOperation([], 'anything'), false)
  // What the Accounts panel shows: the same answer, for each account.
  assert.deepEqual(declaredOperations([github, linear]), ['github_list_pull_requests'])
  assert.equal(declaredOperations([github, stripe]), undefined)
  assert.deepEqual(declaredOperations([posthog]), [])
})

test("an old app's page or manifest in a .tool folder is refused; other files are not", () => {
  assert.match(retiredAppFolderRefusal('Social/tracker.tool/tool.json'), /\.webapp/)
  assert.match(retiredAppFolderRefusal('Social/tracker.tool/index.html'), /\.webapp/)
  // Anything else in a folder that happens to end in .tool saves as usual.
  assert.equal(retiredAppFolderRefusal('Exports/vendor.tool/notes.md'), null)
  assert.equal(retiredAppFolderRefusal('Social/tracker.tool/assets/index.html'), null)
  // Inside an app, a resource folder named .tool is just a folder.
  assert.equal(retiredAppFolderRefusal('a/board.webapp/vendor/widget.tool/data.json'), null)
  assert.equal(retiredAppFolderRefusal('a/board.webapp/vendor/widget.tool/index.html'), null)
  assert.equal(retiredAppFolderRefusal('Social/tracker.webapp/index.html'), null)
  assert.equal(retiredAppFolderRefusal('Social/.tool/index.html'), null)
})

test("a query is filled in from the app's text and typed values, never a page's text", () => {
  const visits = {
    query:
      "SELECT day, count() FROM events WHERE timestamp >= toDateTime('{{from:date}} 00:00:00') LIMIT {{limit:int}}",
    context: 'Daily visits',
    size: '{{limit:int}}',
  }
  assert.deepEqual(fillQuery(visits, { from: '2026-11-01', limit: 500 }), {
    ok: true,
    input: {
      query:
        "SELECT day, count() FROM events WHERE timestamp >= toDateTime('2026-11-01 00:00:00') LIMIT 500",
      context: 'Daily visits',
      size: 500,
    },
  })
  // A value of the wrong type, or one that could end the string or add to the query: refused.
  for (const from of ["2026-11-01') OR 1=1 --", '2026-11-1', '', 20261101, null])
    assert.equal(fillQuery(visits, { from, limit: 1 }).ok, false, String(from))
  assert.equal(fillQuery(visits, { from: '2026-11-01', limit: '1 UNION SELECT 1' }).ok, false)
  assert.equal(fillQuery(visits, { from: '2026-11-01', limit: 1.5 }).ok, false)
  // Every parameter it uses, and none other.
  assert.equal(fillQuery(visits, { from: '2026-11-01' }).ok, false)
  assert.equal(fillQuery(visits, { from: '2026-11-01', limit: 1, query: 'x' }).ok, false)
  assert.equal(fillQuery(visits, ['x']).ok, false)
  // In a query's text, a value never changes its syntax: no negative number (`- -1` makes a
  // comment), and a word only inside quotes. A template that puts a word elsewhere runs nothing.
  const filter = { query: "SELECT 1 WHERE x > 10 -{{n:int}} AND team = '{{team:word}}'" }
  assert.deepEqual(fillQuery(filter, { n: 2, team: 'growth-eu' }), {
    ok: true,
    input: { query: "SELECT 1 WHERE x > 10 -2 AND team = 'growth-eu'" },
  })
  assert.equal(fillQuery(filter, { n: -1, team: 'growth' }).ok, false)
  assert.equal(fillQuery(filter, { n: '-1', team: 'growth' }).ok, false)
  assert.equal(fillQuery({ query: 'SELECT {{col:word}} FROM persons' }, { col: 'email' }).ok, false)
  assert.equal(
    fillQuery({ query: "SELECT 1 WHERE a = 'it\\'s' AND b = {{w:word}}" }, { w: 'x' }).ok,
    false,
  )
  assert.equal(
    fillQuery({ query: "SELECT 1 WHERE a = '' AND b = {{w:word}}" }, { w: 'x' }).ok,
    false,
  )
  // A quote in a comment or a quoted name opens no literal.
  for (const query of [
    "SELECT 1 /* it's */ WHERE b = {{w:word}} AND internal = 0",
    "SELECT 1 -- it's\nWHERE b = {{w:word}}",
    'SELECT "it\'s" WHERE b = {{w:word}}',
  ])
    assert.equal(fillQuery({ query }, { w: 'x' }).ok, false, query)
  assert.equal(fillQuery({ query: "SELECT 1 /* x */ WHERE b = '{{w:word}}'" }, { w: 'x' }).ok, true)
  // A word never makes a comment with the text around it, wherever it is.
  for (const w of ['-', '--', 'a--b', '-a', 'a-', 'a b', "a'"])
    assert.equal(fillQuery({ q: "WHERE b = '{{w:word}}'" }, { w }).ok, false, w)
  assert.equal(fillQuery({ q: "WHERE b = '{{w:word}}'" }, { w: 'growth-eu.v2' }).ok, true)
  // A whole value is a JSON value of its own, negative or a word.
  assert.deepEqual(
    fillQuery({ offset: '{{n:int}}', event: '{{e:word}}' }, { n: -3, e: 'pageview' }),
    {
      ok: true,
      input: { offset: -3, event: 'pageview' },
    },
  )
  // A type Brigade does not know: nothing runs.
  assert.equal(fillQuery({ q: '{{q:text}}' }, { q: 'anything' }).ok, false)
  // Without parameters, as written.
  assert.deepEqual(fillQuery({ q: 'SELECT 1' }, undefined), { ok: true, input: { q: 'SELECT 1' } })
  assert.deepEqual(fillQuery(undefined, {}), { ok: true, input: {} })
})

test("an app's queries, by name and by operation", () => {
  const [need] = ToolManifest.parse({
    apps: [
      {
        kind: 'posthog',
        queries: {
          visits: { operation: 'posthog_sql', input: { query: 'SELECT 1' } },
          signups: { operation: 'posthog_sql', input: { query: 'SELECT 2' } },
        },
      },
    ],
  }).apps
  assert.deepEqual(queryOf([need], 'visits'), {
    operation: 'posthog_sql',
    input: { query: 'SELECT 1' },
  })
  assert.equal(queryOf([need], 'other'), undefined)
  assert.equal(queryOf([need], 'constructor'), undefined)
  assert.equal(queriesOf([need], 'posthog_sql'), 2)
  assert.equal(queriesOf([need], 'other'), 0)
  // Unreadable: none.
  const [bad] = ToolManifest.parse({ apps: [{ kind: 'posthog', queries: 'all' }] }).apps
  assert.equal(bad.queries, null)
  assert.equal(queryOf([bad], 'visits'), undefined)
})
