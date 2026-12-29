// A connected App's large answer, for the runner whose call it is (src/large-answers.ts), in
// parts. Authenticated by the runner's token; only threads on its computer.
//   GET    /runner/answers/<thread>/<id>/<part>    → the part: a redirect to the bucket's signed URL
//   DELETE /runner/answers/<thread>/<id>?parts=<n> → read: its parts are removed
import { ANSWER_PARTS_MAX } from '@brigade/contracts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { answerPartKey, directUploads, presignGet, streamObject } from '../bucket.js'
import { scoped } from '../db.js'
import { authenticateRunner } from '../hub.js'
import { dropAnswer } from '../large-answers.js'

const Answer = z.object({ sessionId: z.string().min(1).max(64), id: z.uuid() })
const Part = z.coerce
  .number()
  .int()
  .min(0)
  .max(ANSWER_PARTS_MAX - 1)
const Parts = z.coerce.number().int().min(1).max(ANSWER_PARTS_MAX)
const TYPE = 'application/octet-stream'

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new HTTPException(400, { message: 'Which answer?' })
  return parsed.data
}

/** The answer a request names, once its thread is on the runner's computer. */
async function answerOf(c: Context) {
  const runner = await authenticateRunner(c.req.header('authorization'))
  if (!runner) throw new HTTPException(401, { message: 'Unknown runner token' })
  const { sessionId, id } = read(Answer, c.req.param())
  const thread = await scoped(runner).session.findFirst({
    where: { id: sessionId, computerId: runner.computerId },
    select: { id: true },
  })
  if (!thread) throw new HTTPException(404, { message: 'Unknown thread' })
  return { runner, sessionId, id }
}

export const runnerAnswers = new Hono()
  .get('/:sessionId/:id/:part', async (c) => {
    const { runner, sessionId, id } = await answerOf(c)
    const key = answerPartKey(runner, sessionId, id, read(Part, c.req.param('part')))
    if (directUploads) {
      const signed = await presignGet(key, { contentType: TYPE, disposition: 'attachment' })
      return c.redirect(signed.url, 302)
    }
    const body = await streamObject(key)
    if (!body) throw new HTTPException(404, { message: 'The answer is missing from storage' })
    return c.body(body, 200, { 'content-type': TYPE })
  })

  .delete('/:sessionId/:id', async (c) => {
    const { runner, sessionId, id } = await answerOf(c)
    await dropAnswer(runner, sessionId, { id, parts: read(Parts, c.req.query('parts')) })
    return c.json({ ok: true })
  })
