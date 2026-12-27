'use client'
import {
  designFolderOf,
  formatMention,
  MESSAGE_COMMANDS,
  messageCommand,
  skillCommand,
  type SkillCommand,
  type DesignSystem,
  parseMentions,
  type Mention,
  type MessageCommand,
  type SearchResult,
} from '@brigade/contracts'
import { Extension, Node, type Editor, type JSONContent } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import HardBreak from '@tiptap/extension-hard-break'
import MentionNode from '@tiptap/extension-mention'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { Placeholder, UndoRedo } from '@tiptap/extensions'
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  ReactRenderer,
  useEditor,
  type ReactNodeViewProps,
} from '@tiptap/react'
import { Plugin, PluginKey, Selection, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { Suggestion, type SuggestionProps } from '@tiptap/suggestion'
import {
  AppWindow,
  BookOpenText,
  GraduationCap,
  ImageIcon,
  Palette,
  Shapes,
  Target,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { useDashboard } from '@/components/dashboard'
import { libraryDocument, useOptionalDocumentPanel } from '@/components/document-panel'
import {
  connectionMentionLabel,
  credentialHint,
  MentionChip,
  MentionIcon,
} from '@/components/mention'
import { editable, OPEN_LAYER } from '@/components/side-panel'
import {
  api,
  computerName,
  isList,
  useApi,
  type Account,
  type ComputersResponse,
  type ConnectionsResponse,
  type Credential,
  type LibraryFile,
  type RepositoryOption,
  type ThreadSummary,
} from '@/lib/api'
import {
  foundThreads,
  MENTION_GROUPS,
  searchesThreads,
  searchMentions,
  THREAD_SEARCH_DELAY,
  withFoundThreads,
  type FoundThreads,
  type MentionOption,
} from '@/lib/mention-search'
import { cn } from '@/lib/utils'

type Option = MentionOption

/**
 * The threads the workspace search finds for what follows `@`: every thread, where the menu's
 * own list (useMentionOptions) has only the latest. Never `exclude`, the thread being replied in.
 */
export async function findThreads(query: string, exclude?: string): Promise<FoundThreads> {
  const results = await api<SearchResult[]>(`/search?q=${encodeURIComponent(query.trim())}`)
  return foundThreads(query, results, exclude)
}

/** Everything in the workspace a message can mention. */
export function useMentionOptions(threadId?: string): Option[] {
  const { teammates, projects } = useDashboard()
  const connections = useApi<ConnectionsResponse>('/connections', ['connections.updated'])
  const threads = useApi<ThreadSummary[]>('/threads', undefined, isList)
  const computers = useApi<ComputersResponse>('/computers')
  const credentials = useApi<Credential[]>('/credentials')
  const repositories = useApi<RepositoryOption[]>('/repositories')
  const library = useApi<LibraryFile[]>('/library')
  const designSystems = useApi<DesignSystem[]>('/design-systems')
  return useMemo(
    () => [
      ...teammates.map((t) => ({
        kind: 'teammate' as const,
        id: t.id,
        label: t.name,
        hint: 'AI teammate',
      })),
      ...projects
        .filter((p) => !p.archivedAt)
        .map((p) => ({ kind: 'project' as const, id: p.id, label: p.name, hint: 'Project' })),
      ...(connections.data?.connections ?? [])
        // A custom app only sends events: there is nothing for a teammate to use.
        .filter((c) => c.status !== 'removed' && c.kind !== 'webhook')
        .map((c) => ({
          kind: 'connection' as const,
          id: c.id,
          // The account goes into the mention itself, for people and the teammate alike.
          label: connectionMentionLabel(c),
          hint: 'App',
          connectionKind: c.kind,
        })),
      ...(repositories.data ?? []).map((r) => ({
        kind: 'repository' as const,
        id: r.repository,
        label: r.repository,
        hint: r.private ? 'GitHub, private' : 'GitHub',
      })),
      ...(designSystems.data ?? []).map((s) => ({
        kind: 'design-system' as const,
        id: s.path,
        label: s.name,
        hint: s.isDefault ? 'Design system, default' : 'Design system',
      })),
      // A design is one thing to mention: its folder, not its files.
      ...[...new Set((library.data ?? []).flatMap((f) => designFolderOf(f.path) ?? []))].map(
        (folder) => ({
          kind: 'design' as const,
          id: folder,
          label: folder,
          hint: 'Design',
        }),
      ),
      ...(library.data ?? [])
        .filter((f) => !designFolderOf(f.path))
        .map((f) => ({
          kind: 'document' as const,
          id: f.id,
          label: f.path,
          hint: 'Library',
        })),
      ...(credentials.data ?? []).map((c) => ({
        kind: 'credential' as const,
        id: c.id,
        label: c.name,
        hint: credentialHint(c),
      })),
      ...(threads.data ?? [])
        .filter((t) => t.id !== threadId)
        .map((t) => ({
          kind: 'thread' as const,
          id: t.id,
          label: t.title,
          hint: t.teammate.name,
        })),
      ...(computers.data?.computers ?? [])
        .filter((c) => c.status !== 'destroyed')
        .map((c) => ({ kind: 'computer' as const, id: c.id, label: computerName(c) })),
    ],
    [
      teammates,
      projects,
      connections.data,
      repositories.data,
      library.data,
      designSystems.data,
      credentials.data,
      threads.data,
      computers.data,
      threadId,
    ],
  )
}

type MenuProps<T = Option> = {
  items: T[]
  selected: number
  query: string
  onPick: (option: T) => void
  onHover: (index: number) => void
  /** More may come for this query: the workspace search has not answered yet. */
  searching?: boolean
}

/** max-h-80, in px: whether the menu fits above the composer. */
const MENU_MAX_HEIGHT = 320

const menuClass =
  'max-h-80 w-full overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg'

function MentionMenu({ items, selected, query, onPick, onHover, searching }: MenuProps) {
  // Only a moving pointer selects: rows scrolling under a still one (arrow keys) do not.
  const pointer = useRef('')
  if (!items.length)
    return (
      <div className={menuClass}>
        <p className="px-2 py-1.5 text-sm text-muted-foreground">
          {searching ? 'Searching threads…' : `Nothing matches “${query}”`}
        </p>
      </div>
    )
  return (
    <div className={menuClass} role="listbox">
      {items.map((o, i) => (
        <div key={`${o.kind}:${o.id}`}>
          {o.kind !== items[i - 1]?.kind && (
            <div className="px-2 pt-2 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              {MENTION_GROUPS.find((g) => g.kind === o.kind)?.title}
            </div>
          )}
          <button
            type="button"
            role="option"
            aria-selected={i === selected}
            className="group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm aria-selected:bg-primary/15 aria-selected:shadow-[inset_2px_0_0_var(--primary)]"
            // Keep the editor's selection: pick on mousedown, before it blurs.
            onMouseDown={(e) => {
              e.preventDefault()
              onPick(o)
            }}
            onMouseMove={(e) => {
              const at = `${e.clientX},${e.clientY}`
              if (at === pointer.current) return
              pointer.current = at
              if (i !== selected) onHover(i)
            }}
            ref={(el) => {
              if (i === selected) el?.scrollIntoView({ block: 'nearest' })
            }}
          >
            <span className="inline-flex text-muted-foreground group-aria-selected:text-primary">
              <MentionIcon kind={o.kind} id={o.id} connectionKind={o.connectionKind} />
            </span>
            <span className="min-w-0 flex-1 truncate">{o.label}</span>
            {o.hint && (
              <span className="max-w-[45%] flex-none truncate text-xs text-muted-foreground">
                {o.hint}
              </span>
            )}
          </button>
        </div>
      ))}
    </div>
  )
}

function MentionView({ node, selected }: ReactNodeViewProps) {
  const { kind, id, label } = node.attrs as Mention
  // A library file opens in the panel, as it does once sent.
  const documents = useOptionalDocumentPanel()
  const open =
    kind === 'document' && documents
      ? () => documents.open(libraryDocument({ id, path: label }))
      : undefined
  return (
    <NodeViewWrapper as="span">
      <MentionChip
        mention={{ kind, id, label }}
        onOpen={open}
        className={selected ? 'rounded-md outline-2 outline-offset-1 outline-primary' : undefined}
      />
    </NodeViewWrapper>
  )
}

/** Editors whose `@` or `/` menu is open with something to pick: Enter picks rather than sends. */
const picking = new WeakSet<object>()

/**
 * What a menu finds once typing pauses, beyond what it matched at once (the threads the
 * workspace search finds): `wants` says whether to look for a query, and `find` looks, then
 * gives what the menu shows in place of what it shows: every row it shows, and more.
 */
type Later<T> = {
  wants: (query: string) => boolean
  find: (query: string) => Promise<(shown: T[]) => T[]>
}

/** A suggestion menu (`@`, `/`): arrows move, Enter or Tab picks, Escape closes. */
function renderMenu<T, P extends object>(
  Menu: ComponentType<MenuProps<T>>,
  pick: (props: SuggestionProps<T, P>, item: T) => void,
  later?: Later<T>,
) {
  let component: ReactRenderer<unknown, MenuProps<T>> | undefined
  let unmount: (() => void) | undefined
  let current: SuggestionProps<T, P>
  let selected = 0
  // The query `later` looks for, until it answers.
  let searching: string | undefined
  let pause: ReturnType<typeof setTimeout> | undefined
  const menuProps = (): MenuProps<T> => ({
    items: current.items,
    selected,
    query: current.query,
    searching: searching !== undefined,
    onPick: (item) => pick(current, item),
    onHover: (index) => {
      selected = index
      component?.updateProps(menuProps())
    },
  })
  /** What `later` finds for the query shown, once typing pauses, if the menu still shows it. */
  const lookLater = () => {
    clearTimeout(pause)
    const { query } = current
    searching = later?.wants(query) ? query : undefined
    if (!later || searching === undefined) return
    const answered = (add?: (shown: T[]) => T[]) => {
      if (!component || current.query !== query) return
      searching = undefined
      if (add) {
        const items = add(current.items)
        // The row selected stays selected (the groups after it may move): Enter picks what the
        // person saw.
        const at = current.items.length ? items.indexOf(current.items[selected]!) : 0
        current = { ...current, items }
        selected = Math.max(at, 0)
        if (items.length) picking.add(current.editor)
      }
      component.updateProps(menuProps())
    }
    pause = setTimeout(
      () =>
        later.find(query).then(answered, () => {
          // The menu keeps what it shows.
          answered()
        }),
      THREAD_SEARCH_DELAY,
    )
  }
  return {
    onStart(props: SuggestionProps<T, P>) {
      current = props
      selected = 0
      if (props.items.length) picking.add(props.editor)
      lookLater()
      component = new ReactRenderer(Menu, { props: menuProps(), editor: props.editor })
      // Like a chat app's command menu: docked to the composer's frame, full width, above
      // it (below when there's no room above), rather than floating at the caret.
      const editorDom = props.editor.view.dom
      const frame =
        editorDom.closest<HTMLElement>('[data-composer-frame]') ?? editorDom.parentElement!
      const above = frame.getBoundingClientRect().top > MENU_MAX_HEIGHT + 16
      component.element.className = cn(
        'absolute inset-x-0 z-50',
        above ? 'bottom-full mb-2' : 'top-full mt-2',
      )
      frame.append(component.element)
      unmount = () => component?.element.remove()
    },
    onUpdate(props: SuggestionProps<T, P>) {
      current = props
      selected = 0
      if (props.items.length) picking.add(props.editor)
      else picking.delete(props.editor)
      lookLater()
      component?.updateProps(menuProps())
    },
    onKeyDown({ event }: { event: KeyboardEvent }) {
      if (event.isComposing || event.keyCode === 229 || current.editor.view.composing) return false
      const n = current.items.length
      if (!n) return false
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        selected = (selected + (event.key === 'ArrowDown' ? 1 : n - 1)) % n
        component?.updateProps(menuProps())
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        menuProps().onPick(current.items[selected]!)
        return true
      }
      return false
    },
    onExit() {
      clearTimeout(pause)
      searching = undefined
      if (current) picking.delete(current.editor)
      unmount?.()
      component?.destroy()
      component = undefined
    },
  }
}

// -- Commands: `/design`, `/sketch`, `/ui`, or a skill, at the start of a message ----

const COMMAND_ICON: Record<MessageCommand, ComponentType<{ className?: string }>> = {
  sketch: Shapes,
  ui: AppWindow,
  design: Palette,
  image: ImageIcon,
  goal: Target,
  visual: Shapes,
  teach: GraduationCap,
}
/** A command to pick: what to make, or a workspace skill to follow. */
type CommandOption = {
  name: string
  label: string
  description: string
  needs?: 'codex'
  skill?: boolean
}
const COMMAND_OPTIONS: CommandOption[] = Object.entries(MESSAGE_COMMANDS)
  // `/teach` comes with a recording, from Teach a task: not a command to type; `/visual` is
  // `/sketch`'s old name.
  .filter(([, c]) => !('hidden' in c))
  .map(([name, c]) => ({
    name,
    label: c.label,
    description: c.description,
    ...('needs' in c ? { needs: c.needs } : {}),
  }))

const isMessageCommand = (name: string): name is MessageCommand => name in MESSAGE_COMMANDS

/** The workspace's skills that are on (and their packs): each a command, `/name`. */
export function useSkillCommands(): CommandOption[] {
  const skills = useApi<SkillCommand[]>('/skills/commands')
  return useMemo(
    () =>
      (skills.data ?? []).map((s) => ({
        name: s.name,
        label: s.name,
        description: s.description,
        skill: true,
      })),
    [skills.data],
  )
}

/** The command a message starts with: what to make, or a skill by its name. */
export function startingCommand(text: string, skills: readonly string[]) {
  const made = messageCommand(text)
  if (made) return made
  const skill = skillCommand(text, skills)
  return skill ? { command: skill.skill, rest: skill.rest } : null
}

/** The commands this member can use: `/image` needs a Codex account of theirs. */
function useCommandOptions(): CommandOption[] {
  const accounts = useApi<Account[]>('/accounts')
  const codex = (accounts.data ?? []).some(
    (a) => a.provider === 'codex' && (a.status === 'ready' || a.status === 'unverified'),
  )
  return useMemo(() => COMMAND_OPTIONS.filter((c) => !c.needs || codex), [codex])
}

/** A command as the composer and the thread show it: a skill by its `/name`. */
export function CommandChip({ command, className }: { command: string; className?: string }) {
  const Icon = isMessageCommand(command) ? COMMAND_ICON[command] : BookOpenText
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md bg-primary/12 px-1.5 py-0.5 align-baseline text-[0.8125rem] leading-none font-medium text-primary',
        className,
      )}
    >
      <Icon aria-hidden className="size-3.5" />
      {isMessageCommand(command) ? MESSAGE_COMMANDS[command].label : `/${command}`}
    </span>
  )
}

function CommandMenu({ items, selected, query, onPick, onHover }: MenuProps<CommandOption>) {
  // Only a moving pointer selects: rows scrolling under a still one (arrow keys) do not.
  const pointer = useRef('')
  if (!items.length)
    return (
      <div className={menuClass}>
        <p className="px-2 py-1.5 text-sm text-muted-foreground">No command “/{query}”</p>
      </div>
    )
  return (
    <div className={menuClass} role="listbox">
      {items.map((o, i) => {
        const Icon = isMessageCommand(o.name) ? COMMAND_ICON[o.name] : BookOpenText
        // A heading where a group starts: what to make, then the workspace's skills.
        const heading = i === 0 || !!items[i - 1]!.skill !== !!o.skill
        return (
          <Fragment key={o.name}>
            {heading && (
              <div className="px-2 pt-2 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {o.skill ? 'Skills' : 'Make'}
              </div>
            )}
            <button
              key={o.name}
              type="button"
              role="option"
              aria-selected={i === selected}
              className="group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm aria-selected:bg-primary/15 aria-selected:shadow-[inset_2px_0_0_var(--primary)]"
              onMouseDown={(e) => {
                e.preventDefault()
                onPick(o)
              }}
              onMouseMove={(e) => {
                const at = `${e.clientX},${e.clientY}`
                if (at === pointer.current) return
                pointer.current = at
                if (i !== selected) onHover(i)
              }}
              ref={(el) => {
                if (i === selected) el?.scrollIntoView({ block: 'nearest' })
              }}
            >
              <Icon
                aria-hidden
                className="size-4 text-muted-foreground group-aria-selected:text-primary"
              />
              <span className="font-medium">/{o.name}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {o.description}
              </span>
            </button>
          </Fragment>
        )
      })}
    </div>
  )
}

function CommandView({ node, selected }: ReactNodeViewProps) {
  return (
    <NodeViewWrapper as="span">
      <CommandChip
        command={node.attrs.name as string}
        className={selected ? 'outline-2 outline-offset-1 outline-primary' : undefined}
      />
    </NodeViewWrapper>
  )
}

/** The command a message starts with, as one piece: it reads `/design` in the text. */
const CommandNode = Node.create({
  name: 'command',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ name: { default: 'design' } }),
  parseHTML: () => [{ tag: 'span[data-command]' }],
  renderHTML: ({ node }) => ['span', { 'data-command': node.attrs.name }, `/${node.attrs.name}`],
  renderText: ({ node }) => `/${node.attrs.name}`,
  addNodeView() {
    return ReactNodeViewRenderer(CommandView, { as: 'span' })
  },
})

/** `/` at the very start of a message opens the commands: what to make, then the skills. */
const Commands = Extension.create<{ options: () => CommandOption[] }>({
  name: 'messageCommands',
  addOptions: () => ({ options: () => COMMAND_OPTIONS }),
  addProseMirrorPlugins() {
    const { options } = this.options
    return [
      Suggestion<CommandOption, CommandOption>({
        editor: this.editor,
        pluginKey: new PluginKey('messageCommands'),
        char: '/',
        startOfLine: true,
        // Only first in the message, and once.
        allow: ({ state, range }) => {
          if (range.from !== 1) return false
          let has = false
          state.doc.descendants((n) => {
            if (n.type.name === 'command') has = true
            return !has
          })
          return !has
        },
        items: ({ query }) => options().filter((c) => c.name.startsWith(query.toLowerCase())),
        command: ({ editor, range, props }) => {
          editor
            .chain()
            .focus()
            .insertContentAt(range, [
              { type: 'command', attrs: { name: props.name } },
              { type: 'text', text: ' ' },
            ])
            .run()
        },
        render: () =>
          renderMenu<CommandOption, CommandOption>(CommandMenu, (p, item) => p.command(item)),
      }),
    ]
  },
})

/** Message text, one paragraph per line, mentions (and a command it starts with) as nodes. */
function toDoc(text: string, skills: readonly string[]): JSONContent {
  const found = startingCommand(text, skills)
  const body = found ? found.rest : text
  const lines = body.split('\n').map((line) => ({
    type: 'paragraph',
    content: parseMentions(line)
      .filter((part) => part !== '')
      .map((part): JSONContent =>
        typeof part === 'string'
          ? { type: 'text', text: part }
          : { type: 'mention', attrs: { ...part, mentionSuggestionChar: '@' } },
      ),
  }))
  if (found)
    lines[0]!.content = [
      { type: 'command', attrs: { name: found.command } },
      { type: 'text', text: ' ' },
      ...lines[0]!.content,
    ]
  return { type: 'doc', content: lines }
}

function focusEnd(editor: Editor) {
  const { state, view } = editor
  view.dispatch(state.tr.setSelection(Selection.atEnd(state.doc)))
  view.focus()
}

/** A phone or tablet: its keyboard's return key adds a line, and the button sends. */
const touchScreen = () =>
  typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches

/** Nothing written: one empty line, which a suggestion may fill. */
const blank = (state: EditorState) =>
  state.doc.childCount === 1 &&
  state.doc.firstChild!.isTextblock &&
  state.doc.firstChild!.content.size === 0

/**
 * A suggested message, grey after the caret, with the Tab key that puts it in the box (a
 * click on it too). A touch screen has no Tab key: its Use button sits beside the box, where
 * the send button comes after (thread-conversation). The words let a click or tap through to
 * the box, to write something else.
 */
function suggestionView(text: string, take?: () => void) {
  const view = document.createElement('span')
  view.contentEditable = 'false'
  view.className = 'pointer-events-none text-muted-foreground'
  const words = document.createElement('span')
  words.setAttribute('aria-hidden', 'true')
  words.textContent = text
  view.append(words)
  if (!take) return view
  const key = document.createElement('button')
  key.type = 'button'
  key.textContent = 'Tab'
  key.title = 'Use this message (Tab)'
  key.setAttribute('aria-label', `Use the suggested message: ${text}`)
  key.className =
    'pointer-events-auto ml-1.5 inline-flex h-5 cursor-pointer items-center rounded-md border bg-muted px-1.5 align-text-bottom font-sans text-xs hover:text-foreground'
  // The box keeps its caret and focus: the click alone takes the suggestion.
  key.addEventListener('mousedown', (event) => event.preventDefault())
  key.addEventListener('click', (event) => {
    event.preventDefault()
    take()
  })
  view.append(key)
  return view
}

/**
 * A message box where `@` mentions teammates, connections, repositories, library files,
 * credentials, threads and computers, and `/` first in it picks a command (what to make).
 * Its value is plain text; mentions are `@[Label](kind:id)` in it, a command `/name` first.
 * Mentioning a credential lets the thread's teammate use it there.
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder,
  disabled,
  rows = 3,
  name,
  id,
  threadId,
  bare,
  fill,
  autoFocus,
  typeToFocus,
  suggestion,
}: {
  value: string
  onChange: (text: string) => void
  /** Enter (Cmd/Ctrl+Enter too); Shift+Enter adds a line. On a touch screen Enter adds a line. */
  onSubmit?: () => void
  placeholder?: string
  disabled?: boolean
  rows?: number
  /** Posts the text with its form, as a hidden input. */
  name?: string
  id?: string
  /** The thread being replied in, left out of the menu. */
  threadId?: string
  /** No border of its own: the surrounding card frames it. */
  bare?: boolean
  /** Grows to fill its flex column (scrolling past it) instead of stopping at 40vh. */
  fill?: boolean
  /** Focused at the end of its text once the editor is ready. */
  autoFocus?: boolean
  /**
   * The page's main message box, like Claude's: focused as it appears (not on a touch
   * screen, where that opens the keyboard), and typing with nothing else focused lands in it.
   */
  typeToFocus?: boolean
  /**
   * What the person may write next, like Claude's: grey in the empty box in place of the
   * placeholder. Tab (or →, or a click on its key) puts it in the box to edit and send; a
   * touch screen has a Use button beside the box instead. Typing writes over it, and Enter
   * never sends it as it is.
   */
  suggestion?: string
}) {
  const options = useMentionOptions(threadId)
  const commands = useCommandOptions()
  const skills = useSkillCommands()
  // The editor is built once; these keep its callbacks current.
  const latest = useRef({
    options,
    commands,
    skills,
    onChange,
    onSubmit,
    placeholder,
    suggestion,
    threadId,
  })
  latest.current = {
    options,
    commands,
    skills,
    onChange,
    onSubmit,
    placeholder,
    suggestion,
    threadId,
  }
  const skillNames = () => latest.current.skills.map((s) => s.name)
  const text = useRef(value)

  /** The suggestion goes in the empty box, the caret after it. */
  const takeSuggestion = (editor: Editor) => {
    const suggested = latest.current.suggestion
    if (!suggested || !editor.isEditable || !blank(editor.state)) return false
    editor.commands.setContent(toDoc(suggested, skillNames()), { emitUpdate: true })
    editor.commands.focus('end')
    return true
  }

  // The editor's options are made once (their callbacks read `latest`), its look again only when
  // what it shows changes. useEditor puts options that differ into the editor after each render,
  // through a view update: options made afresh on each render would update the editor each time
  // the page renders, which is each time the box reports a change (onChange sets the page's
  // state), so an editor update would always come back into the editor.
  const [extensions] = useState(() => [
    Document,
    Paragraph,
    Text,
    HardBreak,
    UndoRedo,
    // A suggestion takes the placeholder's place.
    Placeholder.configure({
      placeholder: () => (latest.current.suggestion ? '' : (latest.current.placeholder ?? '')),
    }),
    Extension.create({
      name: 'suggestion',
      addKeyboardShortcuts() {
        const take = () => takeSuggestion(this.editor)
        return { Tab: take, ArrowRight: take }
      },
      addProseMirrorPlugins() {
        const editor = this.editor
        return [
          new Plugin({
            key: new PluginKey('suggestion'),
            props: {
              // A click on the grey words would put the caret in them, where nothing can be
              // written; it goes before them, so typing writes over the suggestion.
              handleDOMEvents: {
                mousedown: (view, event) => {
                  if (!latest.current.suggestion || !editor.isEditable) return false
                  if (!blank(view.state) || event.button !== 0) return false
                  if ((event.target as Element | null)?.closest('button')) return false
                  event.preventDefault()
                  editor.commands.focus('start')
                  return true
                },
              },
              decorations: (state) => {
                const suggested = latest.current.suggestion
                if (!suggested || !editor.isEditable || !blank(state)) return null
                const take = touchScreen() ? undefined : () => takeSuggestion(editor)
                const view = () => suggestionView(suggested, take)
                return DecorationSet.create(state.doc, [
                  Decoration.widget(1, view, {
                    side: 1,
                    ignoreSelection: true,
                    stopEvent: () => true,
                    key: `suggestion:${suggested}`,
                  }),
                ])
              },
            },
          }),
        ]
      },
    }),
    MentionNode.extend({
      addAttributes() {
        return {
          ...this.parent?.(),
          kind: {
            default: 'teammate',
            parseHTML: (el) => el.getAttribute('data-kind'),
            renderHTML: (attrs) => ({ 'data-kind': attrs.kind }),
          },
        }
      },
      addNodeView() {
        return ReactNodeViewRenderer(MentionView, { as: 'span' })
      },
    }).configure({
      renderText: ({ node }) => formatMention(node.attrs as Mention),
      suggestion: {
        char: '@',
        items: ({ query }) => searchMentions(latest.current.options, query),
        render: () =>
          renderMenu<Option, Mention>(
            MentionMenu,
            (p, { kind, id, label }) => p.command({ kind, id, label }),
            // The menu's own threads are the latest only: the search finds the others.
            {
              wants: searchesThreads,
              find: async (query) => {
                const { threads } = await findThreads(query, latest.current.threadId)
                return (shown) => withFoundThreads(shown, threads, query)
              },
            },
          ),
      },
    }),
    CommandNode,
    Commands.configure({ options: () => [...latest.current.commands, ...latest.current.skills] }),
    Extension.create({
      name: 'submit',
      // Like Claude: Enter sends, Shift+Enter adds a line. Runs before HardBreak's own keys.
      priority: 1000,
      addKeyboardShortcuts() {
        const submit = () => {
          // An open `@` or `/` menu takes Enter to pick; an IME takes it to compose.
          if (picking.has(this.editor) || this.editor.view.composing) return false
          latest.current.onSubmit?.()
          return true
        }
        return {
          Enter: () => (touchScreen() ? false : submit()),
          'Mod-Enter': submit,
          'Shift-Enter': () => this.editor.commands.setHardBreak(),
        }
      },
    }),
  ])
  // Only for the editor as it is built: later values go in by the effect below.
  const [content] = useState(() => toDoc(value, skillNames()))
  const editorProps = useMemo(
    () => ({
      attributes: {
        // `composer-input` hooks the placeholder rule in globals.css (ProseMirror markup).
        class: cn(
          'composer-input overflow-y-auto text-sm wrap-anywhere whitespace-pre-wrap outline-none [&[contenteditable=false]]:opacity-60',
          fill ? 'min-h-0 flex-1' : 'max-h-[40vh]',
          bare
            ? 'px-2 py-1.5 text-[0.9375rem]'
            : 'rounded-md border border-input bg-transparent px-3 py-2 shadow-xs transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30',
        ),
        role: 'textbox',
        'aria-multiline': 'true',
        ...(id ? { id } : {}),
        ...(placeholder ? { 'aria-label': placeholder } : {}),
        style: `min-height: ${rows * 1.5 + 1.25}em`,
      },
    }),
    [fill, bare, id, placeholder, rows],
  )

  const editor = useEditor({
    immediatelyRender: false,
    // Check who owns focus at the moment we take it, without TipTap's delayed second focus.
    autofocus: false,
    extensions,
    content,
    editorProps,
    onUpdate: ({ editor }) => {
      const next = editor.getText({ blockSeparator: '\n' })
      // A change of the text only: the page already has this one.
      if (next === text.current) return
      text.current = next
      latest.current.onChange(next)
    },
  })

  // A value set from outside (cleared after sending, a draft) replaces the content.
  useEffect(() => {
    if (!editor || value === text.current) return
    text.current = value
    editor.commands.setContent(toDoc(value, skillNames()), { emitUpdate: false })
  }, [editor, value])

  useEffect(() => {
    // Not an update of the text: nothing to report.
    editor?.setEditable(!disabled, false)
  }, [editor, disabled])

  useEffect(() => {
    if (!editor || (!autoFocus && (!typeToFocus || touchScreen()))) return
    const frame = requestAnimationFrame(() => {
      if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return
      const active = document.activeElement
      if (active && (editable(active) || active.closest('[data-keyboard]'))) return
      // A side chat can mount while the main conversation is already in use.
      if (
        !autoFocus &&
        (active !== document.body || document.querySelector(`${OPEN_LAYER}, [data-overlay]`))
      )
        return
      if (!editor.view.dom.getClientRects().length) return
      focusEnd(editor)
    })
    return () => cancelAnimationFrame(frame)
  }, [editor, autoFocus, typeToFocus])

  useEffect(() => {
    if (!editor || !typeToFocus) return
    const onKeyDown = (e: KeyboardEvent) => {
      // A character only: shortcuts, Space and the arrows (scrolling), Tab and Escape stay the page's.
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key.length !== 1 || e.key === ' ') return
      // While editing, skip layout reads in every mounted composer.
      if (e.keyCode === 229 || editor.isDestroyed) return
      const focus = document.activeElement
      if (focus && (editable(focus) || focus.closest('[data-keyboard]'))) return
      // Nor under a menu, a dialog or a view laid over the window (`data-overlay`).
      if (document.querySelector(`${OPEN_LAYER}, [data-overlay]`)) return
      if (!editor.isEditable || editor.view.composing || !editor.view.dom.getClientRects().length)
        return
      // Focused now, as the key goes down, so the character it types lands here.
      focusEnd(editor)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editor, typeToFocus])

  // The placeholder and the suggestion read `latest`; redraw when they change.
  useEffect(() => {
    if (editor) editor.view.dispatch(editor.state.tr)
  }, [editor, placeholder, suggestion])

  return (
    // `relative`: the mention menu docks here unless an ancestor is marked
    // `data-composer-frame` (a card around a bare composer).
    // `data-composer`: ⌥↑ / ⌥↓ walk the sidebar from here too (sidebar-keys.tsx).
    <div data-composer className={cn('relative', fill && 'flex min-h-0 flex-1 flex-col')}>
      <EditorContent
        editor={editor}
        className={fill ? 'flex min-h-0 flex-1 flex-col' : undefined}
      />
      {name && <input type="hidden" name={name} value={value} />}
    </div>
  )
}
