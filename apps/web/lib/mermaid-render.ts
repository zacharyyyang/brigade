import mermaid from 'mermaid'

export type DiagramRequest = { id: number; source: string; dark: boolean }
export type DiagramResponse =
  | { id: number; error: string }
  | { id: number; svg: string; width: number; height: number; warnings: string[] }

// Only loaded by the worker. Render a standalone image without attaching markup,
// click handlers or styles from a message to the app's document.
export async function drawMermaid({ id, source, dark }: DiagramRequest): Promise<DiagramResponse> {
  try {
    const { svg, width, height, warnings } = await mermaid.render('brigade-diagram', source, {
      config: {
        startOnLoad: false,
        securityLevel: 'stricter',
        imageLabels: false,
        linkSchemes: [],
        deterministic: true,
        flowchart: { wrappingWidth: 220, nodeSpacing: 32, rankSpacing: 36 },
        output: { cssVariables: false },
        theme: dark ? 'dark' : 'default',
      },
    })
    return { id, svg, width, height, warnings: warnings.map((w) => w.message) }
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) }
  }
}
