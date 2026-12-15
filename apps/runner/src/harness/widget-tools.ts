// Widgets in the thread (docs/widgets.md): show_widget draws a sketch (HTML in the call) or
// shows a page (an HTML file on this computer, such as a bundle of a repository's real
// components); preview_widget checks either and returns screenshots without showing anything;
// widget_guide holds the rules. A page is checked in Chrome (widget-check.ts), then uploaded with
// its screenshot as the thread's own files: never the library.
import {
  SHOW_WIDGET_TOOL,
  ShowWidget,
  WIDGET_COLUMN_WIDTH,
  WIDGET_GUIDE_TOOL,
  WIDGET_HTML_MAX,
  WIDGET_PAGE_INPUT_MAX,
  WIDGET_PAGE_MAX,
  widgetPageDocument,
  widgetPageTooLarge,
} from '@brigade/contracts'
import { jsonSchema, tool, type Tool } from 'ai'
import type { WidgetCheckInput, WidgetCheckResult } from '../widget-check.js'
import { errorMessage } from './events.js'
import { WIDGET_GUIDE } from './widget-guide.js'

export const PREVIEW_WIDGET_TOOL = 'preview_widget'

export type WidgetToolOptions = {
  /**
   * Check a widget with this computer's Chrome, as the teammate: `file` from its folder.
   * Throws when the computer has no Chrome (a message that says so) or the file cannot be read.
   */
  check: (input: Omit<WidgetCheckInput, 'out' | 'name'>) => Promise<WidgetCheckResult>
  /** A file on this computer, as the teammate reads it. */
  readFile: (path: string, max: number, what: string) => Promise<Buffer>
  /** Send a file to the thread's files (not the library): its id. */
  upload: (name: string, bytes: Buffer) => Promise<string>
}

const NO_CHROME = /No Chrome on this computer/

/** Screenshot widths preview_widget takes for a page with no width of its own. */
const PREVIEW_WIDTHS = [WIDGET_COLUMN_WIDTH, 390]

type Input = {
  title?: string
  html?: string
  path?: string
  width?: number
  height?: number
  widths?: number[]
  scheme?: 'light' | 'dark'
}

const properties = {
  title: {
    type: 'string',
    description: `What it shows, a few words in the person's language, e.g. "Six ways to show the shortcut"`,
  },
  html: {
    type: 'string',
    maxLength: WIDGET_HTML_MAX,
    description: `A sketch: the body's HTML, inline <style>, <script> and SVG, following ${WIDGET_GUIDE_TOOL}. Or give path.`,
  },
  path: {
    type: 'string',
    description: `A page instead of html: one self-contained HTML file in your working folder (scripts, styles, images and fonts inlined), up to ${WIDGET_PAGE_INPUT_MAX} bytes (just under 25 MB), such as a bundle of real components`,
  },
  width: {
    type: 'integer',
    minimum: 320,
    maximum: 2560,
    description:
      "With path: the width the page is made for (e.g. 1280 for a desktop screen); it is scaled down to the thread's column. Leave out for a page that fits the column",
  },
  height: {
    type: 'integer',
    minimum: 100,
    maximum: 2400,
    description:
      "With path: the page's height, only when it fills the window (100vh, h-screen): e.g. 800",
  },
} as const

/** The call's input, checked: a sketch or a page. */
function parse(input: Input) {
  const { widths: _, scheme: __, ...rest } = input
  const parsed = ShowWidget.safeParse(rest)
  if (parsed.success) return parsed.data
  if (input.html !== undefined && input.path !== undefined)
    throw new Error('Give html (a sketch) or path (a page), not both')
  throw new Error(`Invalid widget: ${parsed.error.message}`)
}

const slug = (title: string) =>
  title
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .slice(0, 60) || 'widget'

const refused = (errors: string[]) =>
  new Error(
    `Not shown: ${errors.join('; ')}. Fix the page and call ${SHOW_WIDGET_TOOL} again; ${PREVIEW_WIDGET_TOOL} shows screenshots and errors without showing anything.`,
  )

export function widgetTools(options: WidgetToolOptions): Record<string, Tool> {
  return {
    [SHOW_WIDGET_TOOL]: tool({
      description:
        'Show a visual in the thread, live and interactive: a sketch you write as HTML (options side by side, a ' +
        'diagram, a chart of data you have), or a page built on this computer (path), such as real components of ' +
        `a repository rendered with sample data. For seeing something now, not for keeping (that is a design). Call ` +
        `${WIDGET_GUIDE_TOOL} once before your first widget in a thread. To let the person pick among options it ` +
        "shows, end your reply with a choices block. Write its title and text in the language of the person's " +
        "latest message; only the product's own interface drawn in it stays as the product has it.",
      inputSchema: jsonSchema<Input>({
        type: 'object',
        properties,
        required: ['title'],
      }),
      execute: async (input) => {
        const widget = parse(input)
        const next =
          'If it shows options, end your reply with a choices block, labels numbered and named as in the widget ("3 · Small square caps"): ' +
          'other teammates see the pick, never the widget.'
        if ('html' in widget) {
          // Best effort: a computer without Chrome shows it unchecked, as before.
          const checked = await options
            .check({ html: widget.html, widths: [WIDGET_COLUMN_WIDTH] })
            .catch(() => null)
          if (checked?.errors.length) throw refused(checked.errors)
          return { shown: true, next }
        }
        let checked: WidgetCheckResult | null = null
        try {
          checked = await options.check({
            file: widget.path,
            widths: [widget.width ?? WIDGET_COLUMN_WIDTH],
            ...(widget.height ? { height: widget.height } : {}),
            format: 'jpeg',
            darkShot: true,
          })
        } catch (error) {
          // Without Chrome it shows unchecked, with no screenshot; anything else stops it.
          if (!NO_CHROME.test(errorMessage(error))) throw error
        }
        if (checked?.errors.length) throw refused(checked.errors)
        const html = await options.readFile(widget.path, WIDGET_PAGE_MAX, 'A widget page')
        const document = Buffer.from(widgetPageDocument(html.toString('utf8')))
        // The limit is on what the thread keeps: the page with its bridge.
        if (document.length > WIDGET_PAGE_MAX) throw new Error(widgetPageTooLarge())
        const name = slug(widget.title)
        const page = await options.upload(`${name}.html`, document)
        const shot = checked?.shots[0]
        // Best effort: without them, the thread shows a blank box until the page loads.
        const uploadShot = (file: string | undefined, name: string) =>
          file
            ? options
                .readFile(file, WIDGET_PAGE_MAX, 'A screenshot')
                .then((bytes) => options.upload(name, bytes))
                .catch(() => undefined)
            : Promise.resolve(undefined)
        const shotId = await uploadShot(shot?.file, `${name}.jpg`)
        const darkId = shotId ? await uploadShot(shot?.dark, `${name}-dark.jpg`) : undefined
        return {
          shown: true,
          widgetPage: page,
          ...(shotId ? { widgetShot: shotId } : {}),
          ...(darkId ? { widgetShotDark: darkId } : {}),
          ...(widget.width ? { widgetWidth: widget.width } : {}),
          ...(shot
            ? { widgetHeight: shot.height }
            : widget.height
              ? { widgetHeight: widget.height }
              : {}),
          ...(checked?.warnings.length ? { warnings: checked.warnings } : {}),
          ...(checked ? {} : { unchecked: 'No Chrome on this computer: shown without a check' }),
          next,
        }
      },
    }),
    [PREVIEW_WIDGET_TOOL]: tool({
      description:
        `Check a widget as ${SHOW_WIDGET_TOOL} would, without showing it: its errors, its height and a screenshot ` +
        'at each width (open them to look). Takes the same input; `widths` for a page with no width of its own ' +
        `(default ${PREVIEW_WIDTHS.join(' and ')}).`,
      inputSchema: jsonSchema<Input>({
        type: 'object',
        properties: {
          ...properties,
          widths: {
            type: 'array',
            items: { type: 'integer', minimum: 320, maximum: 2560 },
            maxItems: 4,
            description: 'Screenshot widths, for a page with no width of its own',
          },
          scheme: {
            type: 'string',
            enum: ['light', 'dark'],
            description:
              "The thread's theme to open it with (a page reads it as window.brigadeTheme): light by default",
          },
        },
        required: ['title'],
      }),
      execute: async (input) => {
        const widget = parse(input)
        const scheme = input.scheme === 'dark' ? { scheme: 'dark' as const } : {}
        const result = await options.check(
          'html' in widget
            ? { html: widget.html, widths: [WIDGET_COLUMN_WIDTH], ...scheme }
            : {
                ...scheme,
                file: widget.path,
                widths: widget.width
                  ? [widget.width]
                  : (input.widths?.length ? input.widths : PREVIEW_WIDTHS).slice(0, 4),
                ...(widget.height ? { height: widget.height } : {}),
              },
        )
        return {
          ok: result.errors.length === 0,
          errors: result.errors,
          warnings: result.warnings,
          screenshots: result.shots.map((s) => ({
            width: s.width,
            height: s.height,
            path: s.file,
          })),
          next: result.errors.length
            ? `Fix what stops it before ${SHOW_WIDGET_TOOL}.`
            : `Open the screenshots to check how it looks, then ${SHOW_WIDGET_TOOL} with the same input.`,
        }
      },
    }),
    [WIDGET_GUIDE_TOOL]: tool({
      description: `How to show a widget with ${SHOW_WIDGET_TOOL}: sketches and pages of real components, when, layout, theme, what is blocked, examples. Read it before your first widget in a thread.`,
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: async () => WIDGET_GUIDE,
    }),
  }
}
