// What a JSON-RPC message too large to hold is, told as it streams past on its way to storage:
// whom it answers, and whether it is an error, with the start of what the error says. Each
// character is looked at once, and nothing is kept but that.

/** The most of an error's text a teammate reads. */
const ERROR_CHARS = 10_000
/** How much of it is held: more, so a key is redacted before the text is cut. */
const HELD_CHARS = 2 * ERROR_CHARS
/** Nothing of interest is deeper: result → content → a block → its text. */
const DEEPEST = 4
/** The longest key told apart. */
const KEY_CHARS = 64

const QUOTE = 34
const COMMA = 44
const COLON = 58
const OPEN_ARRAY = 91
const BACKSLASH = 92
const CLOSE_ARRAY = 93
const OPEN_OBJECT = 123
const CLOSE_OBJECT = 125

/** The value of a JSON string's characters, which may be cut inside an escape. */
function unescaped(raw: string) {
  for (let cut = 0; cut <= 6 && cut <= raw.length; cut++)
    try {
      return JSON.parse(`"${raw.slice(0, raw.length - cut)}"`) as string
    } catch {
      // cut a little more
    }
  return raw
}

export class RpcScan {
  private depth = 0
  /** Of each depth down to DEEPEST: whether it is an object, and the key being read in it. */
  private objects: boolean[] = []
  private keys: string[] = []
  /** Past a key's colon: what comes is its value. */
  private inValue = false
  private inString = false
  private escaped = false
  /** What the string being read is kept as; undefined, it is passed over. */
  private as: 'key' | 'text' | undefined
  private raw = ''
  private scalar = ''
  private began = false
  private closed = false
  private notObject = false

  private id: unknown
  private method = false
  private result = false
  private error = false
  private isError = false
  private texts: string[] = []
  private held = 0

  /** The next characters of the message. */
  read(text: string) {
    let from = 0
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (this.inString) {
        if (this.escaped) this.escaped = false
        else if (c === BACKSLASH) this.escaped = true
        else if (c === QUOTE) {
          this.keep(text, from, i)
          this.endString()
        }
        continue
      }
      // White space.
      if (c <= 32) continue
      if (!this.began) {
        this.began = true
        this.notObject = c !== OPEN_OBJECT
      }
      if (c === QUOTE) {
        this.startString()
        from = i + 1
      } else if (c === OPEN_OBJECT || c === OPEN_ARRAY) {
        if (this.at('error')) this.error = true
        this.depth++
        if (this.depth <= DEEPEST) {
          this.objects[this.depth] = c === OPEN_OBJECT
          this.keys[this.depth] = ''
        }
        this.inValue = false
      } else if (c === CLOSE_OBJECT || c === CLOSE_ARRAY) {
        this.endScalar()
        this.depth--
        if (this.depth === 0) this.closed = true
      } else if (c === COMMA) {
        this.endScalar()
        this.inValue = false
      } else if (c === COLON) this.inValue = true
      else if (this.scalar.length < 32 && (this.at('id') || this.at('result', 'isError')))
        this.scalar += text[i]
    }
    if (this.inString) this.keep(text, from, text.length)
  }

  /** Whether it is known already not to be the answer `mine` tells by its id. */
  isOther(mine: (id: unknown) => boolean) {
    return this.notObject || this.method || (this.id !== undefined && !mine(this.id))
  }

  /** Whether the message was read to its end. */
  get whole() {
    return this.closed
  }

  /** Whether the whole message is the answer `mine` tells by its id. */
  answers(mine: (id: unknown) => boolean) {
    return this.closed && !this.isOther(mine) && mine(this.id) && (this.result || this.error)
  }

  /** What the error says, when the answer is one: redacted, then cut. */
  failure(redact: (text: string) => string): string | undefined {
    if (!this.error && !this.isError) return undefined
    const text = this.texts.join('\n')
    return redact(text || (this.error ? 'The server refused' : 'The tool failed')).slice(
      0,
      ERROR_CHARS,
    )
  }

  /** Whether what comes is the value at these keys, from the message's own. */
  private at(...keys: string[]) {
    return (
      this.inValue &&
      this.depth === keys.length &&
      keys.every((key, i) => this.objects[i + 1] && this.keys[i + 1] === key)
    )
  }

  private startString() {
    this.inString = true
    this.raw = ''
    this.as = undefined
    if (this.depth > DEEPEST) return
    if (this.objects[this.depth] && !this.inValue) this.as = 'key'
    else if (this.at('error', 'message') || this.atBlockText()) this.as = 'text'
    else if (this.at('error')) this.error = true
    // Every id asked with is a number.
    else if (this.at('id')) this.id = null
  }

  /** The text of a block of the result's content. */
  private atBlockText() {
    return (
      this.inValue &&
      this.depth === 4 &&
      this.keys[1] === 'result' &&
      this.keys[2] === 'content' &&
      !this.objects[3] &&
      this.keys[4] === 'text'
    )
  }

  private keep(text: string, from: number, to: number) {
    if (!this.as) return
    const max = this.as === 'key' ? KEY_CHARS : HELD_CHARS - this.held
    const room = max - this.raw.length
    if (room > 0) this.raw += text.slice(from, Math.min(to, from + room))
  }

  private endString() {
    this.inString = false
    if (this.as === 'text') {
      this.held += this.raw.length
      if (this.raw) this.texts.push(unescaped(this.raw))
    } else if (this.as === 'key') {
      const key = unescaped(this.raw)
      this.keys[this.depth] = key
      if (this.depth === 1) {
        if (key === 'method') this.method = true
        if (key === 'result') this.result = true
      }
    }
    this.raw = ''
  }

  private endScalar() {
    if (!this.scalar) return
    if (this.depth === 1) this.id = this.scalar === 'null' ? null : Number(this.scalar)
    else if (this.scalar === 'true') this.isError = true
    this.scalar = ''
  }
}
