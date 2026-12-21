# Harnesses

A teammate's turns run on a harness (`Teammate.harness`, `TeammateHarness` in
`packages/contracts/src/runner.ts`): Claude Code or Codex, each the vendor's own CLI on its own
login, Antigravity (Google's `agy acp`, on a Google account) behind the `antigravity_harness`
feature, or Pi on OpenRouter or an OpenAI-compatible endpoint. The login a turn runs on is
`loginOf(harness, model)` (`packages/contracts/src/models.ts`). Accounts,
usage, limits and fallbacks are the login's.

A thread can run its starting teammate on another harness and model than the teammate's own
(`Session.harness` and `Session.model`, picked in the composer's + menu,
`apps/web/components/thread-model.tsx`): any harness open to its person, with an account of that
login on the thread's computer (`threadRunAllowed`). The spec runs it as `teammate.harness` and
`teammate.model` (`threadRun` in `apps/api/src/thread-spec.ts`), back to the teammate's own once the
harness no longer lists the model. On another harness, the next turn starts a new session told the
conversation so far, as when a teammate moves to another harness. `model` in the spec is in the
runner's `agentKey`, so a change applies from the next turn; other teammates keep their own. It
changes only between turns (the API refuses it while one runs, is queued or waits on a person), so
a queued message, an answer to a waiting call or a turn resumed after a restart keeps the session
it started in; and while a turn is under way, its spec keeps the run that turn started on (its
`turn.started` since the pick was saved, `Session.runSeq`, with no `turn.completed` after it), so a
pick saved in a race with it never moves it. Only on a runner from
`THREAD_RUN_PROTOCOL` on, whose agent key has it: an older one keeps the teammate's own, and a
kept prompt with a pick waits for it to update. On Claude Code's Default, the composer names the model the
account last ran when asked for none (`Account.defaultModel`, noted with the turn's usage).

## Codex

- **Its model on Default** (`apps/runner/src/codex-plan.ts`). GPT-6.2 Sol (`CODEX_DEFAULT_MODEL`),
  which ChatGPT's Free and Go plans do not have in Codex: there every turn failed at once with
  "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account". Such an
  account runs GPT-6 Luna (`CODEX_SMALL_PLAN_MODEL`, the model OpenAI names for those plans),
  known from its plan once Codex named it (`account/read`, read after turns:
  `account-identity.ts`), or from that refusal itself: the turn then runs again on GPT-6 Luna,
  once, and the refusal is not shown. A model the person picked is never swapped; refused, its
  turn fails saying so. The retry goes by the model the refused session ran (another thread on
  the account may have marked it meanwhile), and an agent made on the default before the account
  was marked is made anew (`agentKey`). Kept for the runner's life. The composer still names
  GPT-6.2 Sol as a Codex teammate's Default, and `turn.started` reports it: the API reads that
  event's model to tell a teammate's own run from a thread's pick (`thread-spec.ts`), so the
  model such a turn ran is in its usage only.
- **Ultra and Persistent.** Efforts beyond Max that a Codex model may advertise (codex 0.177:
  GPT-6.3 Astra lists low to max, `ultra` and `persistent`). A model offers them through its
  `HarnessModel.efforts`, and the slider shows them only for such a model (`effortLevels`). The
  effort is the thread's, for every teammate in it, so each runner clamps it to what its
  teammate's model takes (`modelEffort`): Max on any other model, Claude's and Pi's included.
  The API sends Max to a runner older than `EFFORT_PROTOCOL` (`runnerEffort`), whose spec would
  refuse the new values. `@ai-sdk/harness-codex` checks `reasoningEffort` against low to max, so
  its patch widens that check; its bridge passes the value to `turn/start` as is.
- **Its home on a member's machine** (`apps/runner/src/codex-home.ts`). Codex saves each thread
  (`sessions/`, its state database) in its home, and the person's own ChatGPT and Codex desktop
  apps list every thread in `~/.codex` as one of theirs. Turns on an account signed in through
  Brigade already run in that account's folder (`CODEX_HOME`). Turns on the machine's own login
  (the account's `source` is `machine`) run in Brigade's own home, `~/.brigade/codex-home`. It
  links to the machine's `auth.json`, `config.toml`, `AGENTS.md`, `AGENTS.override.md` and
  `skills`, so they run signed in and configured as before. Codex keeps a linked `auth.json`
  linked: it writes a refreshed login to the link's target and takes that target's commit lock,
  so both homes stay on one login (codex-rs `storage_file.rs`, `storage_commit.rs`; checked with
  0.169.1). Turns stay in `~/.codex` in these cases:
  - a thread whose Codex thread is already there (`.jsonl` or `.jsonl.zst`), so its
    conversation goes on. A thread already in Brigade's home stays there whatever changed since;
  - a login kept in the keyring (`cli_auth_credentials_store` other than `file`), which Codex
    keys by its home's path;
  - Windows, where a link needs rights the person may not have.

  Codex's state database (which the person's apps list threads from) stays in Brigade's home too:
  a turn there gets `CODEX_SQLITE_HOME`, and Brigade's patch of the Codex bridge starts app-server
  with `--config sqlite_home=…` (`BRIGADE_CODEX_SQLITE_HOME`), which wins over a `sqlite_home` in
  the person's config.toml, even one added after the thread started. An administrator's exact
  `sqlite_home` requirement (`/etc/codex/requirements.toml`, or a managed profile on a Mac) wins
  over it, as Codex means it to: there every home shares the database the organization chose,
  Brigade's threads included, as before Brigade had a home of its own. A side reply forks the turn's
  thread in the turn's home (`Live.codexHome`). Usage is read from
  both homes (`usage-logs.ts`).

## Antigravity

Antigravity (`apps/runner/src/harness/antigravity.ts`) is Google's own agent CLI, `agy`, driven over
the Agent Client Protocol (`agy acp`) by the AI SDK's ACP adapter (`@ai-sdk/harness-acp`). Like
Claude Code and Codex it runs as a child process under the adapter's bridge, as the teammate's
user on a cloud computer, and is handed over across a runner update.

- **Who has it.** Only where the `antigravity_harness` feature is open (docs/feature-flags.md): the
  teammate form offers it and the Accounts page Google accounts, the API refuses both without it
  (and on a runner older than `ANTIGRAVITY_PROTOCOL`), and a thread's spec is made for it only then.
  It is open to everyone since 3 Dec 2026 (Brigade's own workspace before). Google's forum
  guidance allows a third-party ACP client on a personal Google AI plan only while a person drives
  the session: routines and background work go past that, and the member accepted the risk of a
  suspended account (19 Nov 2026), for every member's account too (3 Dec 2026).
- **The CLI.** Not in the runner's bundle (about 260 MB): the runner downloads Google's build for
  its platform at the version pinned in `AGY_RELEASE`, checks its SHA-512 (Google's release
  manifest's), and keeps it in `<install dir>/antigravity/<version>/agy`, readable by every
  teammate. It never updates itself (`AGY_CLI_DISABLE_AUTO_UPDATE`); to move to a new version,
  change `AGY_RELEASE` (the manifests are at
  `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`).
  Linux and macOS only: on a Windows runner its sign-in and turns fail, saying so.
- **Its home.** The ACP adapter starts an installed agent with a home of its own under its
  bootstrap folder, which Antigravity's shell commands would inherit. What it starts is a wrapper
  its install writes (`WRAPPER_INSTALL`), which gives Antigravity the teammate's own home
  (`AGY_BRIGADE_HOME`) and the account's folder for its state (`AGY_BRIGADE_GEMINI_DIR`, passed
  as `--gemini-dir`), then runs the pinned CLI (`AGY_BRIGADE_BIN`). The adapter hashes both
  `WRAPPER_INSTALL` and `clientApp` into each saved session's `agentIdentity` and refuses to
  resume when it changes, so `createAntigravityHarness` pins `clientApp` (`AGY_CLIENT_APP`)
  rather than letting `@ai-sdk/harness-acp` default it to the package's own version, and
  `antigravityResume` upgrades `agentIdentity` on sessions parked under earlier package versions.
- **The Keychain / OS keyring.** On macOS (and Linux desktops with a keyring), Antigravity
  normally keeps its Google login in the OS Keychain/keyring (one item for the whole user, whatever
  `--gemini-dir` says) and reads it before the folder's `antigravity-oauth-token`. For an account
  signed in through Brigade, sign-in (`agy acp --login`), turns (`agy acp`), and quota checks
  (`agy usage --json`) set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so Antigravity skips Keychain
  detection and reads/writes only its folder's token file — never touching the machine's own login
  and never triggering macOS's "Keychain Not Found" prompt on token refresh. A machine account (the
  Mac's own login) omits it and runs as before, on the Keychain. Note: `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`
  is an internal CLI env var checked in `composite_token_storage.go`, so verify it still applies
  whenever bumping `AGY_RELEASE`.
- **Accounts.** A Google account signs in through Brigade like a Claude or ChatGPT one: the runner
  runs `agy acp --login`, the dashboard opens Google's page and the person pastes the code back. Its
  login is one file, `antigravity-oauth-token`, in the account's folder, readable by the runner
  alone and backed up with the others (`ACCOUNT_LOGIN_FILES`). Each turn copies it into the folder
  Antigravity runs on: the teammate's `~/.accounts/<id>/.gemini` on a cloud computer, the
  account's own on a member's machine. A Google refresh token is not spent when used, so every
  copy stays signed in, and a copy holding the same login is left as it is. A sign-in runs in a
  folder of its own (`.signing-in`), so a failed, cancelled or repeated one never touches the
  conversations a member's machine keeps in the account's `.gemini`. Removing the account is
  recorded first (`antigravity-removed/<id>` in the runner's folder): nothing new starts on it,
  its sessions and side runs are stopped and waited for (`holdAccount`), then its login and each
  teammate's copy go, and only then the record, retried hourly until all are gone. The account's folder is never shared with the
  teammates' group, restored from a backup included. A member machine's own `~/.gemini` login is
  used as it is (a machine account), and said signed out once it is gone. The email comes from the
  login; the plan is not known. Project briefs are never written with a Google account.
- **Models.** Gemini models only (`HARNESS_MODELS.antigravity`): Google offers its other models to
  its own and a few named editors' clients. Default is Gemini 3.8 Flash, the model `agy` starts on.
  The thread's effort goes on the model's id (`antigravityModelId`: `gemini-3.8-flash-low`), at
  the nearest level the model has (`HarnessModel.efforts`). Which models an account has is
  Google's: Gemini 4 Neon was not offered to a Google AI Pro account on 19 Nov 2026, and a turn on
  it fails with Google's "Unknown model ID" until it is; conversely, newer accounts may no longer
  offer Gemini 3.8 Flash, so title runs use the thread's own model at `low` effort (`titleModel`)
  rather than a fixed model id.
- **Tools.** Brigade's tools reach it through the adapter's MCP server. Antigravity invokes eager
  MCP tools as `mcp_<server>_<tool>` (adding a `toolSummary` to the input) and lazy-loaded MCP
  tools through its `call_mcp_tool` wrapper (`ServerName`, `ToolName`, `Arguments`);
  `resolveAntigravityHostToolCall` handles both shapes (stripping `toolSummary`) so
  `@ai-sdk/harness-acp`'s host-tool relay authorizes the call either way. Because earlier `agy acp`
  builds hardcoded `ForceAllToolsEager` on per-session `mcpServers` and silently dropped the
  largest schemas past its shared 20k-token budget (evicting tools such as `open_ticket`,
  `start_preview` and `github_create_pull_request`), Brigade exposes all of its own and connected
  App tools behind two small proxy tools (`brigade_tools` and `brigade_call`,
  `apps/runner/src/harness/antigravity-tools.ts`), lists the available tool names in the appended
  system prompt (`_meta.antigravity.systemPrompt.append`), and unwraps `brigade_call` in
  `EventMapper` so tickets, questions, PR/widget cards and outputs behave as direct calls. The
  browser is an MCP server of its own, started by Antigravity. Instructions are in `AGENTS.md` and
  skills in `.agents/skills`, which Antigravity reads, and the teammate's own instructions in its
  system prompt (`_meta.antigravity.systemPrompt.append`).
- **Its own `schedule` tool.** Antigravity ships a timer and cron tool that keeps the turn running
  until it fires, and nothing of it outlives the session. No `agy` setting turns one built-in tool
  off (its permission rules go by action and target), so the appended system prompt tells the
  teammate never to use it (`antigravityToolsNote`), as Claude Code's own schedules are turned
  off: in a thread with a wake-up, to call `set_wakeup` instead (and `create_schedule` for what
  repeats); in one without (a schedule's run, `laterTools`), to do the work now or say what is left
  and when. A turn already waiting on one keeps that call open across an update's hand-over
  (`handedOver.open`, `handedOpenCalls`: only calls the harness ends itself, never a done block's
  or one of the runner's tools the bridge waits on), so the stall watch (`stall.ts`) does not take
  the wait for a model gone quiet.
- **Asks.** As on Codex, a ticket or question opens and returns at once (`asksWithoutWaiting`),
  and the person's answer comes as a message; its turns run commands and edit files without
  asking (`allow-all`). The ACP adapter continues a turn frozen on a person only under the bridge it
  ran under, which a parked session no longer has, so a turn never waits on one.
- **Usage limits.** Antigravity's ACP stream reports no limits; after a turn, the runner runs
  `agy usage --json` (introduced in CLI 1.5.22; `apps/runner/src/antigravity-usage.ts`), throttled
  to once every 5 minutes per account and serialized because each launch unpacks ~1 GB. Since
  `agy usage` ignores `--gemini-dir` and reads `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
  (and on macOS, the login Keychain unless `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), a Brigade-signed-in
  account runs it with a private `.usage-home` inside the account's own folder holding a `0600` copy
  of its login and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`; a machine account runs in the person's own home. Only the Gemini buckets (`five_hour`, `seven_day`)
  are reported, since Brigade runs Gemini models on Antigravity. Google's quota errors are also
  recognised as out of usage.
- **What it lacks next to Claude Code.** No side replies (a message steers the running turn); no
  per-response token log (the turn's totals are counted); Windows.

## Pi

Pi (`@ai-sdk/harness-pi`, `apps/runner/src/harness/pi.ts`) runs inside the runner, not as a CLI of
its own. Its file tools and shell go through the thread's sandbox, as the teammate's Linux user.

- **Installed on first use.** The runner's bundle doesn't carry Pi: its dependencies (pi-coding-agent,
  the OpenAI, Google and AWS SDKs) would take the bundle past the 25 MiB a Worker asset may be, and
  the API serves the bundle as one (#888's deploy failed on it). The bundle carries Pi's manifest and
  lockfile (`apps/runner/pi`); the first turn on Pi installs exactly that tree with the runner's own
  pnpm (`--frozen-lockfile`, which checks each package's integrity) beside the runner, in
  `<install dir>/pi/<lockfile hash>`, where updates leave it (`apps/runner/src/pi-package.ts`). In
  the repository the devDependency's copy is used. To move Pi to a new version, change both
  `apps/runner/package.json`'s devDependency and `apps/runner/pi/package.json`, then
  `pnpm install --lockfile-only --ignore-workspace` in `apps/runner/pi`; CI's Runner bundle job
  checks the bundle's size and runs Pi's tests on an install made as runners make it.
- **Access.** Both `pi_api_keys` and the older `pi_harness` flag allow OpenRouter and OpenAI-compatible endpoints.
  The API checks the effective model for teammate edits, thread overrides, routines and each
  thread spec. The runner also checks the account and model before preparing a Pi session or
  a one-off run. Old subscription selections stay readable but cannot run. Choose
  an explicit OpenRouter or endpoint model or switch to the subscription's native harness.
- **Tools.** Pi sends every active tool's description and schema with each request, which came to
  tens of thousands of tokens for Brigade's own tools and ~330k tokens with connected Apps—far more
  than smaller models hold. So on Pi only a small core stays direct tools (waiting tools with no
  `execute` such as `open_ticket`/`ask_user`, App catalogs, and high-frequency small tools in
  `PI_EAGER_TOOLS`); all other Brigade and connected App tools go behind `brigade_tools` and
  `brigade_call` (`piToolProxy`, `piAppToolsNote`). The teammate's browser MCP server is registered
  with `exposure: 'deferred'` (and `cwd: '/'` plus the teammate's `HOME` under `env -i` on cloud
  computers so spawning from the runner user never fails with `EACCES` on a mode-`0700` thread
  folder) so Playwright's ~25 tools stay behind Pi's built-in `tool_search` until a turn actually
  browses, while still keeping Claude Code's names (`mcp__browser__browser_click`) and image
  screenshots. Oversized text results from MCP servers
  and `brigade_call` (e.g. `browser_snapshot` or large API dumps) are spooled to
  `.brigade-tool-outputs/` and returned as a head+tail preview (`toolOutputGuard`, `output-cap.ts`),
  leaving Pi's built-in file/shell tools untouched so spooled files can be read normally. Skills are
  written in `.agents/skills` and listed to Pi. Pi reads no AGENTS.md or CLAUDE.md: Brigade's
  instructions are its system prompt.
- **OpenRouter accounts.** Where Pi is open (`piOpen`), a member adds an OpenRouter account under Accounts
  (`Account.provider` `openrouter`, from `OPENROUTER_PROTOCOL` on): an API key they pay OpenRouter
  for, which only Pi runs on. Its "sign-in" is the key pasted where another account's code is
  (`account.login.prompt` with flow `paste`, the URL OpenRouter's keys page): the runner checks it
  with OpenRouter (`GET /api/v1/key`), names the account by the key's label, and keeps it in the
  account's folder as `openrouter-api-key`, 0600 in a 0700 folder, never shared with the teammates'
  group and backed up like the other logins (`apps/runner/src/openrouter.ts`). A refused key fails
  the sign-in and leaves the account's key as it was. Pi reads it in the runner for each request,
  so it never reaches the teammate's sandbox, environment or files; a turn on a cloud computer gets
  no linked account folder (`prepare`). Its models are `HARNESS_MODELS.pi`'s `openrouter/…` ids
  (OpenRouter's own id after the prefix, each in Pi's own OpenRouter catalog, which Pi only runs a
  model from), with the thinking levels that catalog gives them. Runs beside its turns (titles,
  memory) stay on Pi, on the teammate's own model: a key or its OpenRouter account can be limited
  to some models. Out of credits (`Insufficient credits`, `requires more credits`, `Key limit
exceeded`) counts as out of usage; a key with a spending limit shows it as the `key_limit` usage
  window, read from OpenRouter after each turn. Project briefs are never written with one. A
  teammate row never holds `openrouter`: the database's `Harness` enum names both what runs a
  teammate and an account's login, so the API reads a teammate's as a `TeammateHarness`
  (`teammateHarness`) where it builds its spec.
- **AI included** ([included-ai.md](included-ai.md)). The AI included plan's account is an
  OpenRouter account with no key on the computer (`AccountRef.included`): Pi runs it at the API's
  proxy, on the runner's own token, and the API meters each call against the plan's credits.
- **OpenAI-compatible endpoints.** A member adds an address under AI Accounts. The runner
  lists models from `GET /models` and stores the key on the computer. Each model id
  (`endpoint/<account id>/<model>`) pins the account, even for retries, queued commands
  and one-off runs. Neither another endpoint nor the managed OpenRouter account can substitute.
  Pi calls a local relay (`apps/runner/src/endpoint-relay.ts`) with a relay token. The relay
  adds the endpoint key and applies the network checks in `endpoint-net.ts`. Cloud computers
  require public HTTPS. Personal computers also support localhost. Endpoint turns wait for
  `PI_ENDPOINT_PROTOCOL` (69) because some protocol-68 runners only accept OpenRouter.
- **What it lacks next to Claude Code.** No sub-agents (the Agent tool) nor background tasks; no
  question tool of its own (`ask_user` is Brigade's, as for Codex); no side replies while it works
  (a message is steered into the turn instead); no prompt suggestions; no hand-over on a runner
  update (its turn continues after the restart from what it said so far). Context compaction is Pi's own.

## Benchmark

Each `turn.started` event says the turn's `harness` and `model`, and each `turn.completed` its
`toolCalls` and `toolErrors`. Tokens are in `TokenUsage`, by thread and teammate. One row per turn,
to compare harnesses on the same work:

```sql
WITH started AS (
  SELECT e."sessionId", e.seq, e.at, e.data->>'teammateId' AS teammate,
         coalesce(e.data->>'harness', t.harness::text) AS harness,
         coalesce(e.data->>'model', t.model, 'default') AS model
  FROM "SessionEvent" e
  JOIN "Teammate" t ON t.id = e.data->>'teammateId'
  WHERE e.type = 'turn.started' AND e.at > now() - interval '14 days'
),
turns AS (
  SELECT s.*, x.type AS ended, x.at AS ended_at, x.data AS end_data
  FROM started s
  LEFT JOIN LATERAL (
    SELECT type, at, data FROM "SessionEvent" n
    WHERE n."sessionId" = s."sessionId" AND n.seq > s.seq
      AND n.type IN ('turn.completed', 'error', 'turn.started')
    ORDER BY n.seq LIMIT 1
  ) x ON true
)
SELECT harness, model,
  count(*) AS turns,
  count(*) FILTER (WHERE ended = 'error') AS failed,
  round(avg(extract(epoch FROM ended_at - at)) FILTER (WHERE ended = 'turn.completed')) AS avg_seconds,
  sum((end_data->>'toolCalls')::int) AS tool_calls,
  sum((end_data->>'toolErrors')::int) AS tool_errors,
  sum(u.input) AS input_tokens, sum(u.output) AS output_tokens
FROM turns
LEFT JOIN LATERAL (
  SELECT sum("inputTokens") AS input, sum("outputTokens") AS output FROM "TokenUsage" k
  WHERE k."sessionId" = turns."sessionId" AND k."teammateId" = turns.teammate
    AND k.at >= turns.at AND k.at <= coalesce(turns.ended_at, now()) AND NOT k.replaced
) u ON true
GROUP BY harness, model
ORDER BY harness, model;
```

A turn that paused on a person (a ticket, an approval) ends with `turn.completed` and goes on in a
new `turn.started`: each run of it counts as a turn. Turns before this change have no `harness` on
their event; the query takes the teammate's present one. A Claude login's usage limits are in
Settings › Usage, per account: with Pi on an account of its own, that account's line is Pi's.
