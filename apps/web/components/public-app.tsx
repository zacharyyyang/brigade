'use client'
// An app behind its public link (docs/apps.md, Public links), for anyone with the address: its page
// in a sandboxed frame from the sandbox origin, and the public page's side of its bridge
// (lib/public-tool-host.ts), which asks the link's own routes, without a session. Only the page
// served under the link knows its bridge's key, as in the dashboard (lib/tool-host.ts).
import type { SharedFile } from '@brigade/contracts'
import { useEffect, useRef } from 'react'
import { API_URL } from '@/lib/config'
import { answerPublic, publicPoster } from '@/lib/public-tool-host'
import { bridgeRequest, connectPort, isBye, TOOL_FRAME_ALLOW } from '@/lib/tool-host'

/** As the dashboard frames an app (components/tool-view.tsx); its CSP sandboxes it too. */
const SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads'

export function PublicApp({ file, token }: { file: SharedFile; token: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const app = file.app

  useEffect(() => {
    if (!app) return
    const post = publicPoster(API_URL, token)
    let port: MessagePort | null = null
    const close = () => {
      port?.close()
      port = null
    }
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return
      const next = connectPort(e.data, e.ports, app.bridgeKey)
      if (!next) return
      close()
      const mine = next
      port = mine
      mine.onmessage = (event) => {
        if (port !== mine) return
        if (isBye(event.data)) return close()
        const request = bridgeRequest(event.data)
        if (!request) return
        void answerPublic({ app, post }, request).then((reply) => {
          // Never to a page that replaced it.
          if (port === mine) mine.postMessage(reply)
        })
      }
    }
    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('message', onMessage)
      close()
    }
  }, [app, token])

  if (!file.url) return null
  return (
    <iframe
      ref={frame}
      src={file.url}
      title={file.name}
      sandbox={SANDBOX}
      allow={TOOL_FRAME_ALLOW}
      referrerPolicy="no-referrer"
      className="min-h-0 w-full flex-1 border-0 bg-white"
    />
  )
}
