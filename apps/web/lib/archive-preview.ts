// Read only the ZIP central directory. Never decompress, navigate to, or execute entries.
const limit = 8 * 1024 * 1024
export async function archiveBytes(response: Response) {
  const reader = response.body?.getReader()
  if (!response.ok || !reader) throw Error('Unavailable')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) throw Error('Large archive')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}
// ZIP names without the UTF-8 flag default to IBM code page 437.
const cp437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\xa0'

export function archiveEntries(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const short = (at: number) => view.getUint16(at, true)
  const word = (at: number) => view.getUint32(at, true)
  const invalid = () => new Error('Unsupported ZIP directory')
  let end = bytes.length - 22
  while (end >= Math.max(0, bytes.length - 65557)) {
    if (word(end) === 0x06054b50 && end + 22 + short(end + 20) === bytes.length) break
    end--
  }
  if (end < Math.max(0, bytes.length - 65557) || word(end + 4) !== 0) throw invalid()
  const count = short(end + 10)
  let pos = word(end + 16)
  if (count !== short(end + 8) || count === 65535 || pos + word(end + 12) !== end) throw invalid()
  const decoder = new TextDecoder()
  const entries: string[] = []
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || word(pos) !== 0x02014b50) throw invalid()
    const utf8 = short(pos + 8) & 0x0800
    const size = short(pos + 28)
    const start = pos + 46
    pos = start + size + short(pos + 30) + short(pos + 32)
    if (!size || pos > end) throw invalid()
    if (i < 100) {
      const name = bytes.subarray(start, start + Math.min(size, 512))
      const text = utf8
        ? decoder.decode(name)
        : Array.from(name, (b) => (b < 128 ? String.fromCharCode(b) : cp437[b - 128])).join('')
      entries.push(text + (size > 512 ? '…' : ''))
    }
  }
  if (pos !== end) throw invalid()
  return { count, entries }
}
