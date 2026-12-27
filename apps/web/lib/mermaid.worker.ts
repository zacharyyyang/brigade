import { drawMermaid, type DiagramRequest } from './mermaid-render'

self.onmessage = async ({ data }: MessageEvent<DiagramRequest>) => {
  self.postMessage(await drawMermaid(data))
}
