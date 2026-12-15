// A thread's use of the vault's credentials. The API releases a secret to this
// runner, never to the model: a website login is typed into the teammate's
// browser by credential-fill, any other kind is written to a private env file
// the thread's commands can load. Env files are removed when the thread parks.
import { spawn } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILT_IN_ENV } from '@brigade/contracts'
import type {
  CredentialSecret,
  CredentialSummary,
  CredentialUse,
  TeammateCredentialSave,
} from '@brigade/contracts'
import { HOME } from './config.js'
import { teammateHome } from './teammates.js'

/** Asks the API; the call that made it is shown to the person when an approval is needed. */
export type CredentialRequester = (request: {
  action: 'list' | 'release' | 'save'
  credentialId?: string
  use?: CredentialUse
  purpose?: string
  save?: TeammateCredentialSave
  toolCallId: string
  toolName: string
  input: unknown
}) => Promise<unknown>

type Call = { toolCallId: string; toolName: string; input: unknown }

const here = fileURLToPath(import.meta.url)
const FILL = join(dirname(here), `credential-fill${extname(here)}`)

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'credential'

const pageOf = (url: string | undefined) => {
  try {
    const u = new URL(url ?? '')
    return `${u.origin}${u.pathname}`
  } catch {
    return 'the sign-in page'
  }
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

const SCHEMES = { postgres: 'postgresql', mysql: 'mysql', mongodb: 'mongodb' } as const

/** The variables a credential becomes. A website login never does. */
export function envFor(
  credential: CredentialSummary,
  secret: CredentialSecret,
): Record<string, string> {
  const d = credential.details
  const env: Record<string, string | undefined> = {}
  if (credential.kind === 'database') {
    Object.assign(env, {
      DB_HOST: d.host,
      DB_PORT: d.port?.toString(),
      DB_NAME: d.database,
      DB_USER: d.username,
      DB_PASSWORD: secret.password,
    })
    const scheme = d.engine && d.engine !== 'other' ? SCHEMES[d.engine] : undefined
    if (scheme && d.host) {
      const auth = d.username
        ? `${encodeURIComponent(d.username)}${secret.password ? `:${encodeURIComponent(secret.password)}` : ''}@`
        : ''
      env.DATABASE_URL = `${scheme}://${auth}${d.host}${d.port ? `:${d.port}` : ''}/${encodeURIComponent(d.database ?? '')}`
    }
    if (d.engine === 'postgres')
      Object.assign(env, {
        PGHOST: d.host,
        PGPORT: d.port?.toString(),
        PGDATABASE: d.database,
        PGUSER: d.username,
        PGPASSWORD: secret.password,
      })
  } else if (credential.kind === 'api_key') {
    Object.assign(env, { API_KEY: secret.apiKey, API_URL: d.url })
  } else if (credential.kind === 'other') {
    env.SECRET = secret.value
  }
  // Its more values (CredentialField), each its own variable: only those its details still name,
  // and never one of the names above.
  if (credential.kind !== 'website')
    for (const field of d.fields ?? []) {
      const value = secret.fields?.[field.name]
      if (value && !BUILT_IN_ENV.includes(field.name.toUpperCase()) && !(field.name in env))
        env[field.name] = value
    }
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'),
  )
}

/** Run a command as the teammate's user (or as this user), with `stdin`; resolves its stdout. */
function run(command: string, args: string[], stdin: string, runAs?: string, timeoutMs?: number) {
  const [file, argv] = runAs ? ['sudo', ['-n', '-u', runAs, command, ...args]] : [command, args]
  return new Promise<string>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd: '/',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' as const } : {}),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(stderr.trim() || (code === null ? 'It took too long' : `exit ${code}`))),
    )
    // A command that exits without reading its input closes the pipe: its exit says why.
    child.stdin.on('error', () => undefined)
    child.stdin.end(stdin)
  })
}

export class ThreadCredentials {
  constructor(
    private readonly options: {
      sessionId: string
      request: CredentialRequester
      /** On a cloud computer: the teammate's Linux user. */
      runAs?: string
      /** The browser, when it has one: its debugging port, this thread's tabs, and the user running Chrome. */
      browser?: { port: number; tabsFile: string; runAs?: string }
      /** Read a file the teammate names, as its user: where a secret it saves comes from. */
      readFile: (file: string) => Promise<Buffer>
    },
  ) {}

  get canFill() {
    return Boolean(this.options.browser && this.options.runAs)
  }

  /** Where this thread's env files live: outside its working directory, so never committed. */
  private get dir() {
    const { runAs, sessionId } = this.options
    return runAs
      ? `${teammateHome(runAs)}/.credentials/${sessionId}`
      : join(HOME, 'credentials', sessionId)
  }

  async list(call: Call) {
    return (await this.options.request({ action: 'list', ...call })) as CredentialSummary[]
  }

  private async release(credentialId: string, use: CredentialUse, call: Call, purpose?: string) {
    return (await this.options.request({
      action: 'release',
      credentialId,
      use,
      ...(purpose ? { purpose } : {}),
      ...call,
    })) as { credential: CredentialSummary; secret: CredentialSecret }
  }

  /** Write a credential to a private env file. Returns where, and its variable names. */
  async env(credentialId: string, call: Call, purpose?: string) {
    const { credential, secret } = await this.release(credentialId, 'env', call, purpose)
    const vars = envFor(credential, secret)
    const file = join(this.dir, `${slug(credential.name)}.env`)
    const text = `${Object.entries(vars)
      .map(([k, v]) => `export ${k}=${quote(v)}`)
      .join('\n')}\n`
    const { runAs } = this.options
    if (runAs) {
      // Owned by the teammate's user, readable by it alone.
      await run(
        'sh',
        ['-c', 'umask 077 && mkdir -p "$1" && cat > "$2"', 'sh', this.dir, file],
        text,
        runAs,
      )
    } else {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await writeFile(file, text, { mode: 0o600 })
    }
    return { credential, file, variables: Object.keys(vars) }
  }

  /** Sign in with a website login on the thread's tab of that site. */
  async fill(credentialId: string, submit: boolean, call: Call, purpose?: string) {
    const { browser, runAs } = this.options
    if (!browser || !runAs)
      throw new Error('This teammate has no browser here; website logins work on cloud computers.')
    // Find the credential's site, and check a tab is on it, before asking anyone.
    const known = (await this.list(call)).find((c) => c.id === credentialId)
    if (!known) throw new Error('No such credential. List them with list_credentials.')
    if (known.kind !== 'website' || !known.details.url)
      throw new Error(`${known.name} is not a website login: use use_credential.`)
    const host = new URL(known.details.url).hostname
    const fillUser = browser.runAs ?? runAs
    const helper = (input: object) =>
      run(
        process.execPath,
        [FILL, String(browser.port), browser.tabsFile],
        JSON.stringify(input),
        fillUser,
        // The helper gives up on its own after 30 seconds; this is in case it cannot.
        45_000,
      ).then(
        (stdout) =>
          JSON.parse(stdout) as {
            ok: boolean
            url?: string
            fields?: string[]
            filled?: string[]
            submitted?: boolean
            error?: string
          },
      )
    const check = await helper({ host, check: true })
    if (!check.ok) throw new Error(check.error)
    if (!check.fields?.length)
      throw new Error(`No sign-in field on ${check.url}. Go to the sign-in form first.`)

    const { credential, secret } = await this.release(
      credentialId,
      'browser',
      call,
      // The page without its query, which can be long (a SAML request) and hold tokens.
      `${purpose ? `${purpose} ` : ''}The login goes into ${pageOf(check.url)}.`.slice(0, 500),
    )
    // The vault's own URL decides where the password may go, not the earlier listing.
    const result = await helper({
      host: new URL(credential.details.url!).hostname,
      username: credential.details.username,
      password: secret.password,
      submit,
    })
    if (!result.ok) throw new Error(result.error)
    return { credential, url: result.url, filled: result.filled, submitted: result.submitted }
  }

  /**
   * Save a secret the teammate produced, read from a file so it never goes in
   * a tool call: a new credential, or a new secret for one it may use. A person
   * approves first.
   */
  async save(
    input:
      | {
          mode: 'create'
          kind: CredentialSummary['kind']
          name: string
          details: object
          secretFile: string
        }
      | { mode: 'update'; credentialId: string; changes: object; secretFile?: string },
    call: Call,
  ) {
    const secret = input.secretFile
      ? (await this.options.readFile(input.secretFile)).toString('utf8').replace(/\r?\n$/, '')
      : undefined
    if (input.secretFile && !secret) throw new Error(`${input.secretFile} is empty`)
    const save: TeammateCredentialSave =
      input.mode === 'create'
        ? {
            mode: 'create',
            kind: input.kind,
            name: input.name,
            details: input.details,
            secret: secret ?? '',
          }
        : {
            mode: 'update',
            credentialId: input.credentialId,
            changes: input.changes,
            ...(secret ? { secret } : {}),
          }
    return (await this.options.request({ action: 'save', save, ...call })) as CredentialSummary
  }

  /** Remove the thread's env files. */
  async cleanup() {
    const { runAs } = this.options
    if (runAs) await run('rm', ['-rf', this.dir], '', runAs).catch(() => undefined)
    else await rm(this.dir, { recursive: true, force: true })
  }
}
