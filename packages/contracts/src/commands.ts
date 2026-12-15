import { GOAL_ASK } from './goals.js'

// Commands a person starts a message with, to say what they want back:
// `/design a pricing page`, `/sketch compare the two flows`, `/ui the billing card`, `/image a hero
// photo`. A command is a
// verb (what to make), where a mention (`@`) names a thing. The message keeps
// the command as written, so the thread shows it as a label; the teammate reads
// it in words (`commandPrompt`), as harnesses take a leading `/` for their own
// commands. A workspace skill is a command too: `/release-notes for 2.4`.

export const MESSAGE_COMMANDS = {
  sketch: {
    label: 'Sketch',
    description: 'Drawn in the thread: variants, a diagram, a chart. Not kept.',
    ask: 'The person asked for a sketch (/sketch): draw it in your reply with show_widget, as a sketch (HTML you write), not as a page of real components nor a design.',
  },
  ui: {
    label: 'UI',
    description: 'Built from your repository’s real components, live in the thread. Not kept.',
    ask:
      "The person asked for a UI (/ui): show it in your reply with show_widget as a page built from the repository's " +
      'real components with sample data (widget_guide, Pages: real components), not as a sketch nor a design. ' +
      'When no repository is checked out and the message names none, ask which one.',
  },
  design: {
    label: 'Design',
    description: 'Kept in the library, on a canvas people edit and comment on.',
    ask: 'The person asked for a design (/design): make it as a design and save it to the library with save_design, not as a visual in your reply.',
  },
  image: {
    label: 'Image',
    description: 'Made by Codex’s image model, on your Codex account.',
    ask: 'The person asked for an image (/image): make it with your image generation tool (generate_image, or your own image tool on Codex). The thread shows the image by itself: say what you made, without linking or embedding its file.',
    /** Shown only to someone with a Codex account: it makes the images. */
    needs: 'codex',
  },
  goal: {
    label: 'Goal',
    description: 'Work until a goal is reached, measured by Brigade: tests green, 10 demos booked…',
    ask: GOAL_ASK,
  },
  /** `/sketch`'s first name: messages sent with it still read, and it stays reserved. */
  visual: {
    label: 'Sketch',
    description: 'Drawn in the thread: variants, a diagram, a chart. Not kept.',
    ask: 'The person asked for a sketch (/visual): draw it in your reply with show_widget, as a sketch (HTML you write), not as a page of real components nor a design.',
    hidden: true,
  },
  teach: {
    label: 'Learn from demonstration',
    description: 'A recording of a task, made with Teach a task, to learn it as a skill.',
    ask: 'The person recorded themselves doing a task on the computer (Teach a task) and wants you to learn it as a skill: read the `brigade-teach` skill and follow it.',
    /** Sent by Teach a task with its recording, never picked in the `/` menu. */
    hidden: true,
  },
} as const satisfies Record<
  string,
  { label: string; description: string; ask: string; needs?: 'codex'; hidden?: true }
>

export type MessageCommand = keyof typeof MESSAGE_COMMANDS

const COMMAND = /^\/([a-z]+)(?=\s|$)[ \t]*/

/** The command a message starts with, and the rest of it. */
export function messageCommand(text: string): { command: MessageCommand; rest: string } | null {
  const m = COMMAND.exec(text)
  if (!m || !(m[1]! in MESSAGE_COMMANDS)) return null
  return { command: m[1] as MessageCommand, rest: text.slice(m[0].length).replace(/^\n+/, '') }
}

const SKILL_COMMAND = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)[ \t]*/

/**
 * The workspace skill a message starts with (`/release-notes for 2.4`), when
 * one has that name. The commands above come first; no skill takes their names.
 */
export function skillCommand(
  text: string,
  skills: readonly string[],
): { skill: string; rest: string } | null {
  if (messageCommand(text)) return null
  const m = SKILL_COMMAND.exec(text)
  if (!m || !skills.includes(m[1]!)) return null
  return { skill: m[1]!, rest: text.slice(m[0].length).replace(/^\n+/, '') }
}

/** The message as the teammate reads it: its command or skill, if any, in words before the rest. */
export function commandPrompt(text: string, skills: readonly string[] = []) {
  const found = messageCommand(text)
  if (found) return [MESSAGE_COMMANDS[found.command].ask, found.rest].filter(Boolean).join('\n\n')
  const skill = skillCommand(text, skills)
  if (!skill) return text
  const ask = `The person asked for the skill ${skill.skill} (/${skill.skill}): read it and follow it.`
  return [ask, skill.rest].filter(Boolean).join('\n\n')
}
