// The vault's credentials, from the dashboard. Secrets go in and are never
// shown again: every response carries only the non-secret details.
import {
  CreateCredential,
  CredentialDetails,
  CredentialSecret,
  SECRET_FIELD,
  SetCredentialAccess,
  SetCredentialGrant,
  UpdateCredential,
} from '@brigade/contracts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { audit } from '../audit.js'
import { mayManage, replaceLocked, summarize, withCredentialLock } from '../credentials.js'
import type { ScopedDb } from '../db.js'
import { parseBody, requireUser, requireWorkspace, type AppEnv } from '../scope.js'
import { openSecret, replaceSecret, sealSecret } from '../vault.js'

const withoutFields = ({ fields: _fields, ...details }: CredentialDetails) => details

export const credentials = new Hono<AppEnv>()
  .use(requireUser)
  .use(requireWorkspace)

  /** Each with the teammates granted it. */
  .get('/', async (c) => {
    const rows = await c.var.db.credential.findMany({
      orderBy: { name: 'asc' },
      include: { grants: { select: { teammateId: true, withoutAsking: true } } },
    })
    return c.json(rows.map((r) => ({ ...summarize(r), grants: r.grants })))
  })

  /** Any member may add one. Its secret goes straight into the vault. */
  .post('/', async (c) => {
    const { scope, db } = c.var
    const input = await parseBody(c.req.raw, CreateCredential)
    // Its more fields' values, only those its details name.
    const names = (input.details.fields ?? []).map((f) => f.name)
    const fields = Object.fromEntries(
      Object.entries(input.secret.fields ?? {}).filter(([name]) => names.includes(name)),
    )
    const vaultSecretId = await sealSecret(db, scope, {
      [SECRET_FIELD[input.kind]]: input.secret[SECRET_FIELD[input.kind]],
      ...(names.length ? { fields } : {}),
    })
    const grants = input.access ? await checkGrants(db, input.access.grants) : []
    const row = await db.credential.create({
      data: {
        kind: input.kind,
        name: input.name,
        details: input.details,
        access: input.access?.access ?? 'all',
        vaultSecretId,
        createdByMemberId: scope.memberId,
      } as never,
    })
    if (grants.length)
      await db.credentialGrant.createMany({
        data: grants.map((g) => ({ ...g, credentialId: row.id })) as never,
      })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'credential.created',
      target: { type: 'credential', id: row.id },
      data: {
        kind: input.kind,
        name: input.name,
        access: row.access,
        ...(grants.length ? { grants } : {}),
      },
    })
    return c.json(summarize(row), 201)
  })

  /** Rename, change details, or replace the secret. Its creator or an admin. */
  .patch('/:id', async (c) => {
    const { scope, db } = c.var
    const row = await editable(c.var, c.req.param('id'))
    const input = await parseBody(c.req.raw, UpdateCredential)
    const field = SECRET_FIELD[row.kind]
    // One change to a credential at a time, each from what it is then: its fields read before
    // another change went would put back what that one changed.
    const { updated, replacing } = await withCredentialLock(db, row.id, async (tx) => {
      const fresh = await tx.credential.findFirst({ where: { id: row.id } })
      if (!fresh) throw new HTTPException(404, { message: 'Credential not found' })
      // Its more fields, as they will be: those sent, else those it has (details sent without
      // them, as from a page older than them, keep them). A value only for one of them.
      const had = CredentialDetails.catch({}).parse(fresh.details).fields ?? []
      const fields = input.details?.fields ?? had
      if (fields.length && fresh.kind === 'website')
        throw new HTTPException(400, { message: 'A website login has no more fields' })
      const sent = Object.fromEntries(
        Object.entries(input.secret?.fields ?? {}).filter(([name]) =>
          fields.some((f) => f.name === name),
        ),
      )
      if (input.details?.fields) {
        // A field new to it needs its value now: the thread would get no variable for it.
        const added = fields.find((f) => !had.some((h) => h.name === f.name) && !sent[f.name])
        if (added) throw new HTTPException(400, { message: `${added.label} is required` })
      }
      // Its main secret, or one of its more fields, sent again: unsent ones stay.
      const main = input.secret?.[field]
      const replacing = main !== undefined || Object.keys(sent).length > 0
      if (input.secret && !replacing)
        throw new HTTPException(400, { message: `A ${field} is required` })
      // Keeps the one before, to restore. Its secret and its fields change together.
      if (replacing) await replaceLocked(tx, scope, row.id, main, sent)
      const updated = await tx.credential.update({
        where: { id: row.id },
        data: {
          ...(input.name ? { name: input.name } : {}),
          ...(input.details
            ? {
                details: {
                  ...withoutFields(input.details),
                  ...(fields.length ? { fields } : {}),
                },
              }
            : {}),
        },
      })
      return { updated, replacing }
    })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'credential.updated',
      target: { type: 'credential', id: row.id },
      data: {
        secretReplaced: replacing,
        fields: Object.keys(input),
      },
    })
    return c.json(summarize(updated))
  })

  .delete('/:id', async (c) => {
    const { scope, db } = c.var
    const row = await editable(c.var, c.req.param('id'))
    // Deleting the secret deletes the credential with it.
    await db.vaultSecret.deleteMany({
      where: {
        id: {
          in: [
            row.vaultSecretId,
            ...(row.previousVaultSecretId ? [row.previousVaultSecretId] : []),
          ],
        },
      },
    })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'credential.deleted',
      target: { type: 'credential', id: row.id },
      data: { name: row.name },
    })
    return c.body(null, 204)
  })

  /** Who may use it: every teammate, or those granted it. Its creator or an admin. */
  .put('/:id/access', async (c) => {
    const { scope, db } = c.var
    const row = await editable(c.var, c.req.param('id'))
    const input = await parseBody(c.req.raw, SetCredentialAccess)
    const grants = await checkGrants(db, input.grants)
    await db.credential.updateMany({ where: { id: row.id }, data: { access: input.access } })
    await db.credentialGrant.deleteMany({ where: { credentialId: row.id } })
    if (grants.length)
      await db.credentialGrant.createMany({
        data: grants.map((g) => ({ ...g, credentialId: row.id })) as never,
      })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'credential.access_set',
      target: { type: 'credential', id: row.id },
      data: { access: input.access, grants },
    })
    return c.json({ ok: true })
  })

  /** One teammate's grant: a cell of the access matrix. Its creator or an admin. */
  .put('/:id/grants', async (c) => {
    const { scope, db } = c.var
    const row = await editable(c.var, c.req.param('id'))
    const input = await parseBody(c.req.raw, SetCredentialGrant)
    await checkGrants(db, [{ teammateId: input.teammateId, withoutAsking: false }])
    const where = { credentialId: row.id, teammateId: input.teammateId }
    if (input.level === 'none') await db.credentialGrant.deleteMany({ where })
    else
      await db.credentialGrant.upsert({
        where: { credentialId_teammateId: where },
        create: { ...where, withoutAsking: input.level === 'without_asking' } as never,
        update: { withoutAsking: input.level === 'without_asking' },
      })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: input.level === 'none' ? 'credential.revoked' : 'credential.granted',
      target: { type: 'credential', id: row.id },
      data: { teammateId: input.teammateId, level: input.level },
    })
    return c.json({ ok: true })
  })

  /** Put back the secret from before its last replacement; the replaced one can be restored in turn. */
  .post('/:id/restore', async (c) => {
    const { scope, db } = c.var
    const row = await editable(c.var, c.req.param('id'))
    if (!row.previousVaultSecretId)
      throw new HTTPException(409, { message: 'There is no earlier value to restore' })
    await withCredentialLock(db, row.id, async (tx) => {
      const fresh = await tx.credential.findFirst({ where: { id: row.id } })
      if (!fresh?.previousVaultSecretId)
        throw new HTTPException(409, { message: 'There is no earlier value to restore' })
      const current = await openSecret<CredentialSecret>(tx, scope, fresh.vaultSecretId)
      const previous = await openSecret<CredentialSecret>(tx, scope, fresh.previousVaultSecretId)
      // A field it has now that the one before lacked (added since) keeps its value: the thread
      // gets every variable its details name.
      const declared = CredentialDetails.catch({}).parse(fresh.details).fields ?? []
      const kept = Object.fromEntries(
        declared.flatMap((f) =>
          !previous.fields?.[f.name] && current.fields?.[f.name]
            ? [[f.name, current.fields[f.name]!]]
            : [],
        ),
      )
      const restored = Object.keys(kept).length
        ? { ...previous, fields: { ...previous.fields, ...kept } }
        : previous
      await replaceSecret(tx, scope, fresh.vaultSecretId, restored)
      await replaceSecret(tx, scope, fresh.previousVaultSecretId, current)
    })
    const updated = await db.credential.update({
      where: { id: row.id },
      data: { updatedAt: new Date() },
    })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'credential.restored',
      target: { type: 'credential', id: row.id },
    })
    return c.json(summarize(updated))
  })

  /** Who used it, in which thread, and whether a mention, a grant or a person allowed it. */
  .get('/:id/uses', async (c) => {
    const { db } = c.var
    const row = await db.credential.findFirst({ where: { id: c.req.param('id') } })
    if (!row) throw new HTTPException(404, { message: 'Secret not found' })
    const entries = await db.auditEntry.findMany({
      where: { targetType: 'credential', targetId: row.id, action: 'credential.released' },
      orderBy: { at: 'desc' },
      take: 200,
    })
    const teammates = new Map(
      (
        await db.teammate.findMany({
          where: { id: { in: [...new Set(entries.map((e) => e.actorId))] } },
          select: { id: true, name: true },
        })
      ).map((t) => [t.id, t.name]),
    )
    return c.json(
      entries.map((e) => {
        const data = (e.data ?? {}) as {
          sessionId?: string
          use?: string
          via?: string
          approvedBy?: string
        }
        return {
          id: String(e.id),
          at: e.at.toISOString(),
          teammate: teammates.get(e.actorId) ?? 'a former teammate',
          sessionId: data.sessionId ?? null,
          use: data.use ?? null,
          via:
            data.via === 'mention' || data.via === 'grant' || data.via === 'thread'
              ? data.via
              : 'approval',
        }
      }),
    )
  })

async function editable({ scope, db }: Pick<AppEnv['Variables'], 'scope' | 'db'>, id: string) {
  const row = await db.credential.findFirst({ where: { id } })
  if (!row) throw new HTTPException(404, { message: 'Secret not found' })
  if (!mayManage(scope, row))
    throw new HTTPException(403, { message: 'Only its creator or an admin can change this' })
  return row
}

/** Grants for this workspace's own, active teammates, one each. */
async function checkGrants(db: ScopedDb, grants: { teammateId: string; withoutAsking: boolean }[]) {
  const unique = [...new Map(grants.map((g) => [g.teammateId, g])).values()]
  const found = await db.teammate.count({
    where: { id: { in: unique.map((g) => g.teammateId) }, archivedAt: null },
  })
  if (found !== unique.length) throw new HTTPException(400, { message: 'Unknown teammate' })
  return unique
}
