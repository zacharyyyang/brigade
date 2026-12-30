export type ChatCopyTarget = {
  href?: string
  label?: string
  path?: string
  image?: string
  selection?: string
}

export const copyLabels = {
  open: 'Open in default browser',
  link: 'Copy link address',
  text: 'Copy link text',
  path: 'Copy file path',
  image: 'Copy image',
  selection: 'Copy selected text',
} as const

export type CopyAction = { kind: keyof typeof copyLabels; value: string }

/**
 * A file's working path belongs on the clipboard, never the attachment download URL.
 * origin: this page's own, when a link back to it should not offer the default browser.
 */
export function chatCopyActions(
  { href, label, path, image, selection }: ChatCopyTarget,
  origin?: string,
) {
  const actions: CopyAction[] = []
  if (selection) actions.push({ kind: 'selection', value: selection })
  if (image) actions.push({ kind: 'image', value: image })
  if (path) actions.push({ kind: 'path', value: path })
  const url = href && URL.parse(href)
  const link =
    url &&
    ['https:', 'http:', 'mailto:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !path
  // A web link opens in the default browser; a mailto: link has no browser page to open, and a
  // link back to the dashboard is already open here.
  if (
    link &&
    url &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    (!origin || url.origin !== origin)
  )
    actions.push({ kind: 'open', value: url.href })
  if (link) actions.push({ kind: 'link', value: url.href })
  if ((link || path) && label) actions.push({ kind: 'text', value: label })
  return actions
}

export function chatCopyTarget(target: Element, view: HTMLElement): ChatCopyTarget {
  const file = target.closest<HTMLElement>('[data-chat-path]')
  const anchor = target.closest<HTMLAnchorElement>('a[href]:not([download]):not([href=""])')
  const image = target.closest<HTMLImageElement>('img[data-chat-image], [data-mermaid] img')
  const url = target.closest<HTMLElement>('[data-chat-url]')
  const selected = view.ownerDocument.getSelection()
  const inside =
    selected?.rangeCount === 1 &&
    !selected.isCollapsed &&
    view.contains(selected.anchorNode) &&
    view.contains(selected.focusNode) &&
    selected.getRangeAt(0).intersectsNode(target)
  return {
    href: file ? undefined : (anchor?.href ?? url?.textContent ?? undefined),
    label: (file ?? anchor ?? url)?.textContent?.trim(),
    path: file?.dataset.chatPath,
    image: image?.src,
    selection: inside ? selected.toString() : undefined,
  }
}
