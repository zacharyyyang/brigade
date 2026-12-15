// Picking an element in a browser tab (browser.ts `pick`). The app runs this in a world of its
// own in the tab's page (executeJavaScriptInIsolatedWorld): the page's scripts share its DOM
// but neither its variables nor its functions, so they can't fake what it sends back.
//
// While it runs, what the pointer is over is outlined; a click resolves with that element
// instead of reaching the page, Esc resolves with nothing. Its outline goes before it resolves,
// so the app's picture of the element (capturePage on `rect`) doesn't show it. The same as the
// previews' picker (packages/contracts/src/element-select.ts), without React's components.

/** The world it runs in: its own, apart from the page's (0) and Electron's preloads (999). */
export const PICK_WORLD = 1207

/** What the script resolves with, before the app checks and clips it. */
export type RawPick = {
  label: unknown
  selector: unknown
  size: unknown
  text: unknown
  html: unknown
  /** Its visible part, in the page's CSS pixels. */
  rect: unknown
}

/** Ends a pick running in the page, if one is. */
export const CANCEL_PICK_SCRIPT = `window.__brigadePick && window.__brigadePick.cancel()`

/** Plain ES2017: no imports. Styles are set through the DOM, which a page's CSP doesn't stop. */
export const PICK_SCRIPT = String.raw`(() => new Promise((resolve) => {
  if (window.__brigadePick) window.__brigadePick.cancel()
  const ACCENT = '#7c5cff'
  const host = document.createElement('brigade-pick')
  const root = host.attachShadow({ mode: 'closed' })
  const box = document.createElement('div')
  Object.assign(box.style, {
    position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', boxSizing: 'border-box',
    border: '2px solid ' + ACCENT, background: ACCENT + '1f', borderRadius: '3px', display: 'none',
  })
  const tip = document.createElement('div')
  Object.assign(tip.style, {
    position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', display: 'none',
    maxWidth: 'min(420px, calc(100vw - 16px))', overflow: 'hidden', textOverflow: 'ellipsis',
    whiteSpace: 'nowrap', background: '#18142a', color: '#fff', padding: '3px 7px',
    font: '500 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace', borderRadius: '5px',
    boxShadow: '0 2px 8px #0004',
  })
  root.append(box, tip)
  ;(document.documentElement || document.body).appendChild(host)
  let cursor = null
  try {
    cursor = new CSSStyleSheet()
    cursor.replaceSync('*{cursor:crosshair!important}')
    document.adoptedStyleSheets = document.adoptedStyleSheets.concat(cursor)
  } catch (error) {
    cursor = null
  }
  let current = null
  let done = false

  function short(el) {
    const tag = el.tagName.toLowerCase()
    if (el.id) return tag + '#' + el.id
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : ''
    return cls ? tag + '.' + cls : tag
  }
  function label(el) {
    const outer = el.parentElement && el.parentElement.closest('a, button, label, [role="button"], [role="link"]')
    return (outer ? short(outer) + ' › ' + short(el) : short(el)).slice(0, 200)
  }
  const unique = (parts) => {
    try {
      return document.querySelectorAll(parts.join(' > ')).length === 1
    } catch (error) {
      return false
    }
  }
  // The shortest path up from it that finds it alone.
  function selector(el) {
    const parts = []
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const tag = node.tagName.toLowerCase()
      if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
        parts.unshift('#' + CSS.escape(node.id))
        break
      }
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag)
        break
      }
      let part = tag
      const classes = typeof node.className === 'string' ? node.className.trim().split(/\s+/).filter(Boolean) : []
      for (const c of classes.slice(0, 2)) part += '.' + CSS.escape(c)
      const parent = node.parentElement
      if (parent) {
        const same = Array.prototype.filter.call(parent.children, (c) => c.tagName === node.tagName)
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')'
      }
      parts.unshift(part)
      if (unique(parts)) break
    }
    return parts.join(' > ')
  }
  function describe(el) {
    const r = el.getBoundingClientRect()
    const x = Math.max(0, r.left)
    const y = Math.max(0, r.top)
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
    const html = el.outerHTML || ''
    return {
      label: label(el),
      selector: selector(el).slice(0, 1000),
      size: Math.round(r.width) + '×' + Math.round(r.height),
      text: text.length > 500 ? text.slice(0, 499) + '…' : text,
      html: html.length > 4000 ? html.slice(0, 3999) + '…' : html,
      rect: { x, y, width: Math.min(innerWidth, r.right) - x, height: Math.min(innerHeight, r.bottom) - y },
    }
  }
  function draw() {
    if (!current || !current.isConnected) {
      box.style.display = tip.style.display = 'none'
      return
    }
    const r = current.getBoundingClientRect()
    Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' })
    tip.textContent = short(current) + '  ' + Math.round(r.width) + '×' + Math.round(r.height)
    tip.style.display = 'block'
    const below = r.bottom + 30 < innerHeight
    tip.style.top = Math.max(4, below ? r.bottom + 6 : r.top - 30) + 'px'
    tip.style.left = Math.max(4, Math.min(r.left, innerWidth - tip.offsetWidth - 4)) + 'px'
  }
  // What the pointer is on, inside a page's own shadow roots too; never the outline.
  function target(e) {
    const path = e.composedPath ? e.composedPath() : [e.target]
    const el = path.find((n) => n && n.nodeType === 1)
    return el && el !== host ? el : null
  }
  function move(e) {
    const el = target(e)
    if (!el || el === current) return
    current = el
    draw()
  }
  function block(e) {
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  function pick(e) {
    block(e)
    const el = target(e) || current
    if (el) finish(describe(el))
  }
  function key(e) {
    if (e.key !== 'Escape') return
    block(e)
    finish(null)
  }
  function leave(e) {
    if (e.relatedTarget) return
    current = null
    draw()
  }
  // Not touchstart or touchend: cancelling them cancels the click a tap picks with.
  const BLOCKED = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu', 'auxclick', 'submit']
  function listen(on) {
    const method = on ? addEventListener : removeEventListener
    method('pointermove', move, true)
    method('click', pick, true)
    for (const type of BLOCKED) method(type, block, { capture: true, passive: false })
    method('keydown', key, true)
    method('keyup', key, true)
    method('scroll', draw, true)
    method('resize', draw, true)
    document[on ? 'addEventListener' : 'removeEventListener']('mouseout', leave, true)
  }
  function finish(value) {
    if (done) return
    done = true
    listen(false)
    host.remove()
    if (cursor)
      try {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== cursor)
      } catch (error) {}
    if (window.__brigadePick === handle) delete window.__brigadePick
    if (!value) return resolve(null)
    // Once the outline is off the screen: the app's picture of the element follows.
    let sent = false
    const send = () => {
      if (sent) return
      sent = true
      resolve(value)
    }
    requestAnimationFrame(() => requestAnimationFrame(send))
    setTimeout(send, 150)
  }
  const handle = { cancel: () => finish(null) }
  window.__brigadePick = handle
  listen(true)
}))()`
