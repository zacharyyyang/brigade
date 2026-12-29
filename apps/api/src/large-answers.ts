// A connected App's answer too large for its workspace's hub, which has 128 MB for all it does: it
// goes to the thread's bucket folder in parts, each written as it fills, so a hub never holds more
// than a part of it. The runner gets where it is (connector.result's `stored`), fetches the parts
// (routes/runner-answers.ts), puts them together and removes them. What it does not remove goes
// with the thread, as its files do.
import { randomUUID } from 'node:crypto'
import {
  ANSWER_PART_CHARS,
  ANSWER_PARTS_MAX,
  ANSWERS_PROTOCOL,
  type StoredAnswer,
} from '@brigade/contracts'
import { answerPartKey, deleteObject, putObject, readHead } from './bucket.js'
import type { StoreAnswer } from './connectors/types.js'
import type { Scope } from './db.js'

/** Whether a runner of this protocol fetches a large answer itself. */
export const takesStored = (protocol: number | undefined) => (protocol ?? 0) >= ANSWERS_PROTOCOL

/** A text that comes in pieces, in parts of `size` characters; none ends halfway through one. */
async function* inParts(text: AsyncIterable<string>, size: number) {
  let pieces: string[] = []
  let held = 0
  for await (const piece of text) {
    pieces.push(piece)
    held += piece.length
    if (held < size) continue
    const all = pieces.join('')
    let from = 0
    while (all.length - from >= size) {
      const last = all.charCodeAt(from + size - 1)
      // A character of two code units stays whole: each part is encoded on its own.
      const end = from + size - (last >= 0xd800 && last <= 0xdbff ? 1 : 0)
      yield all.slice(from, end)
      from = end
    }
    pieces = from < all.length ? [all.slice(from)] : []
    held = all.length - from
  }
  if (held) yield pieces.join('')
}

/** Remove an answer's parts. */
export async function dropAnswer(
  scope: Scope,
  sessionId: string,
  { id, parts }: Pick<StoredAnswer, 'id' | 'parts'>,
) {
  for (let part = 0; part < parts; part++)
    await deleteObject(answerPartKey(scope, sessionId, id, part))
}

/**
 * Puts a call's answer in the thread's folder as it comes. When that fails, the App has answered
 * all the same: the error says the call was made, as a write must not be made twice.
 */
export const storeAnswerOf =
  (scope: Scope, sessionId: string): StoreAnswer =>
  async (text, kind) => {
    const id = randomUUID()
    let parts = 0
    let size = 0
    try {
      for await (const part of inParts(text, ANSWER_PART_CHARS)) {
        if (parts === ANSWER_PARTS_MAX)
          throw new Error(
            `it is over ${(ANSWER_PARTS_MAX * ANSWER_PART_CHARS) / 1024 / 1024} MB: ask for less at once`,
          )
        const key = answerPartKey(scope, sessionId, id, parts)
        const bytes = new TextEncoder().encode(part)
        // Counted first: one that fails halfway is removed with the others.
        parts++
        size += part.length
        // Once more: a part written twice is the same.
        await putObject(key, bytes, 'application/octet-stream').catch(() =>
          putObject(key, bytes, 'application/octet-stream'),
        )
      }
    } catch (error) {
      await dropAnswer(scope, sessionId, { id, parts }).catch(() => undefined)
      throw new Error(
        `The call was made and the App answered, but Brigade could not take its answer: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return { id, parts, size, kind }
  }

/** An output made here, kept apart when it is large; null when it goes as it is. */
export async function storeLargeOutput(store: StoreAnswer, output: unknown) {
  const text = JSON.stringify(output) as string | undefined
  if (!text || text.length <= ANSWER_PART_CHARS) return null
  async function* whole() {
    yield text!
  }
  return store(whole(), 'json')
}

/** The start of a stored answer, to quote. */
export async function startOfAnswer(
  scope: Scope,
  sessionId: string,
  stored: StoredAnswer,
  bytes: number,
) {
  const head = await readHead(answerPartKey(scope, sessionId, stored.id, 0), bytes)
  return head ? new TextDecoder().decode(head) : ''
}
