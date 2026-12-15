// Credentials: secrets members keep in the vault for their teammates to use.
// A teammate never receives a website password: the runner types it into the
// teammate's browser. Other kinds reach the thread's computer as an env file.
import { z } from 'zod'
import { EnvName } from './previews.js'

export const CredentialKind = z.enum(['website', 'database', 'api_key', 'other'])
export type CredentialKind = z.infer<typeof CredentialKind>

export const DatabaseEngine = z.enum(['postgres', 'mysql', 'mongodb', 'other'])

/**
 * The variables a credential of each kind becomes already (the runner's envFor): a value of its
 * own (CredentialField) never takes one of their names.
 */
export const BUILT_IN_ENV = [
  'API_KEY',
  'API_URL',
  'SECRET',
  'DATABASE_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'PGHOST',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
]

/**
 * One more secret value a credential holds besides its main one, as an API may need (a second
 * key, a fixed Authorization value): its own labelled field in the form, and its own variable in
 * the thread's env file. Only its name, label and hint show; its value stays in the vault.
 */
export const CredentialField = z.object({
  name: EnvName.max(64).refine((n) => !BUILT_IN_ENV.includes(n.toUpperCase()), {
    message: 'That name is one the credential has already',
  }),
  /** What a person reads above the field, e.g. "Authorization header value". */
  label: z.string().trim().min(1).max(80),
  /** Where to find it, or what it looks like: under the field. */
  hint: z.string().trim().max(300).optional(),
})
export type CredentialField = z.infer<typeof CredentialField>

/** A credential's more values: each name once. */
export const CredentialFields = z
  .array(CredentialField)
  .max(5)
  .refine((fields) => new Set(fields.map((f) => f.name)).size === fields.length, {
    message: 'Each field has a name of its own',
  })

/** What anyone in the workspace, and the teammate, may see. Never a secret. */
export const CredentialDetails = z.object({
  /** website: the sign-in page; its host is the only one the password is typed into. api_key: the API's base URL. */
  url: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
  username: z.string().trim().max(500).optional(),
  engine: DatabaseEngine.optional(),
  host: z.string().trim().max(500).optional(),
  port: z.number().int().min(1).max(65_535).optional(),
  database: z.string().trim().max(500).optional(),
  notes: z.string().max(2000).optional(),
  /** Its more secret values (CredentialField), by name: their values are in its secret's `fields`. */
  fields: CredentialFields.optional(),
})
export type CredentialDetails = z.infer<typeof CredentialDetails>

/** Kept in the vault. Written from the dashboard, never shown again. */
export const CredentialSecret = z.object({
  password: z.string().min(1).max(10_000).optional(),
  apiKey: z.string().min(1).max(10_000).optional(),
  value: z.string().min(1).max(50_000).optional(),
  /** The values of its more fields (CredentialDetails.fields), by name. */
  fields: z.record(EnvName.max(64), z.string().min(1).max(10_000)).optional(),
})
export type CredentialSecret = z.infer<typeof CredentialSecret>

/** The secret field each kind needs. */
export const SECRET_FIELD = {
  website: 'password',
  database: 'password',
  api_key: 'apiKey',
  other: 'value',
} as const satisfies Record<CredentialKind, keyof CredentialSecret>

const name = z.string().trim().min(1).max(80)

/** all: every teammate may use it. selected: only the teammates granted it. */
export const CredentialAccess = z.enum(['all', 'selected'])
export type CredentialAccess = z.infer<typeof CredentialAccess>

/**
 * What one teammate may do with one credential. use: in a thread where a
 * member mentioned it, or once a person approves. without_asking: in any
 * thread, a triggered or scheduled one too, with nobody to approve.
 */
export const CredentialGrantLevel = z.enum(['none', 'use', 'without_asking'])
export type CredentialGrantLevel = z.infer<typeof CredentialGrantLevel>

export const CredentialGrant = z.object({
  teammateId: z.string(),
  withoutAsking: z.boolean(),
})
export type CredentialGrant = z.infer<typeof CredentialGrant>

/** Who may use a credential: replaces its access and every grant. */
export const SetCredentialAccess = z.object({
  access: CredentialAccess,
  grants: z.array(CredentialGrant).max(500).default([]),
})
export type SetCredentialAccess = z.infer<typeof SetCredentialAccess>

/** One teammate's grant on one credential: a cell of the access matrix. */
export const SetCredentialGrant = z.object({
  teammateId: z.string(),
  level: CredentialGrantLevel,
})

export const CreateCredential = z
  .object({
    kind: CredentialKind,
    name,
    details: CredentialDetails.default({}),
    secret: CredentialSecret,
    /** Unsent: every teammate may use it. */
    access: SetCredentialAccess.optional(),
  })
  .superRefine((c, ctx) => {
    if (!c.secret[SECRET_FIELD[c.kind]])
      ctx.addIssue({ code: 'custom', message: `A ${SECRET_FIELD[c.kind]} is required` })
    if (c.kind === 'website' && !c.details.url)
      ctx.addIssue({ code: 'custom', message: 'A website needs the URL of its sign-in page' })
    if (c.kind === 'database' && !c.details.host)
      ctx.addIssue({ code: 'custom', message: 'A database needs a host' })
    const fields = c.details.fields ?? []
    // A website login is typed into a browser, never written to an env file.
    if (fields.length && c.kind === 'website')
      ctx.addIssue({ code: 'custom', message: 'A website login has no more fields' })
    for (const f of fields)
      if (!c.secret.fields?.[f.name])
        ctx.addIssue({ code: 'custom', message: `${f.label} is required` })
  })

/** Unsent fields stay. A secret, when sent, replaces the stored one. */
export const UpdateCredential = z.object({
  name: name.optional(),
  details: CredentialDetails.optional(),
  secret: CredentialSecret.optional(),
})

export const CredentialSummary = z.object({
  id: z.string(),
  kind: CredentialKind,
  name: z.string(),
  details: CredentialDetails,
  access: CredentialAccess,
  createdByMemberId: z.string(),
  /** Set when a teammate saved it, and a person approved. */
  createdByTeammateId: z.string().nullable(),
  /** Its secret was replaced, and the one before can be restored. */
  hasPrevious: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type CredentialSummary = z.infer<typeof CredentialSummary>

/** How a teammate uses a credential: typed into its browser, or written to an env file. */
export const CredentialUse = z.enum(['browser', 'env'])
export type CredentialUse = z.infer<typeof CredentialUse>

/** The one use each kind allows. A website password never reaches the teammate's shell. */
export const useFor = (kind: CredentialKind): CredentialUse =>
  kind === 'website' ? 'browser' : 'env'

/**
 * What a teammate may change on a credential it can use, once a person
 * approves: never where the secret goes (a website's URL, a database's host or
 * port), its kind, or who may use it.
 */
export const TeammateCredentialChange = z.object({
  name: name.optional(),
  username: z.string().trim().max(500).optional(),
  database: z.string().trim().max(500).optional(),
  notes: z.string().max(2000).optional(),
})
export type TeammateCredentialChange = z.infer<typeof TeammateCredentialChange>

/**
 * A teammate saves a secret it produced: a new credential, or a new secret
 * (and small changes) for one it may use. A person approves before it is kept.
 */
export const TeammateCredentialSave = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('create'),
    kind: CredentialKind,
    name,
    details: CredentialDetails.default({}),
    secret: z.string().min(1).max(50_000),
  }),
  z.object({
    mode: z.literal('update'),
    credentialId: z.string(),
    changes: TeammateCredentialChange.default({}),
    secret: z.string().min(1).max(50_000).optional(),
  }),
])
export type TeammateCredentialSave = z.infer<typeof TeammateCredentialSave>
