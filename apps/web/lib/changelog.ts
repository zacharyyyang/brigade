// What shipped in Brigade, for /changelog and its RSS feed. Brigade deploys each merge to main,
// so a release is a week of merged pull requests, named by the day it ends. Add a release at the
// top of RELEASES; its slug is that day (YYYY-MM-DD) and the page's address (/changelog/<slug>).
// From v0.4.0 each release carries the product's version, the root package.json's, whose minor
// goes up in the same pull request (docs/versions.md); the four before it have none. Brigade.app
// keeps its own version: a week it shipped, its section names it. Say only what the product does,
// as the landing page does, never what is behind a feature flag, and link the pull requests.

export type ChangelogItem = {
  title: string
  text: string
  /** Pull requests on gmpetrov/brigade. */
  prs?: number[]
}

export type ChangelogSection = {
  heading: 'Highlights' | 'Improvements' | 'Security' | 'Fixes' | 'Brigade.app'
  items: ChangelogItem[]
}

export type ChangelogRelease = {
  slug: string
  /** The product's version, "0.4.0", from v0.4.0 on. */
  version?: string
  title: string
  summary: string
  sections: ChangelogSection[]
}

export const RELEASES: ChangelogRelease[] = [
  {
    slug: '2027-01-01',
    version: '0.11.14',
    title: 'Review prompts without web-verification restrictions; local thread folders writable again',
    summary:
      'The read-only review turn note drops the browser focus rules. Claude Code teammates on a local computer can write in their thread folders and the library mirror again, and a Chief on Claude Code can dispatch an approved draft batch.',
    sections: [
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Drop browser focus and web-verification rules from the review turn note',
            text: 'Reviewers no longer see instructions about document focus, page visibility, selected tabs, the foreground window or the main Edge bridge in their turn note. The workspace sets its own web acceptance rules in memory.',
          },
          {
            title: 'Allow Claude Code teammates to write in their thread folder and the library mirror',
            text: 'The config protection no longer denies Write or Edit under ~/.brigade, where every thread working directory and the library mirror live. ~/.claude, ~/.codex and ~/.thincoder stay protected.',
          },
          {
            title: 'Let a Chief on Claude Code dispatch an approved draft batch',
            text: 'The enrolled Chief can send a message_thread draftBatch whatever harness it runs on, not only Codex.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-31',
    version: '0.11.12',
    title: 'Scoped writing assignments and background review on Windows',
    summary:
      'Enrolled writers can receive a fresh batch of named files in their own task. Background checks distinguish document focus from tab and window changes.',
    sections: [
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Start an approved draft batch in an empty folder',
            text: 'The original writer can inspect and create each named document once. Existing files, earlier receipts, and protected settings stay in place.',
          },
          {
            title: 'Keep the runner package self-contained on Windows',
            text: 'The workspace package link resolves to the installed runner. Windows package checks reject other links to build directories.',
          },
          {
            title: 'Review a background page without selecting it',
            text: 'Reviewers record page focus, visibility, selected tabs and the foreground window separately. Explicit acceptance conditions still apply.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-30',
    version: '0.11.11',
    title: 'Queued replies, protected records and author drafts on Windows',
    summary:
      'Replies received during a busy turn now survive a runner handover. Original Builders can apply a verified correction to their own uncommitted record once. Writers can create named drafts in their assigned folder. Review tests run separately, and a busy bridge state file no longer prevents a turn from starting.',
    sections: [
      {
        heading: 'Fixes',
        items: [
          {
            title: 'A library save naming a missing file no longer stops the runner (0.11.9)',
            text: 'Saving a file that is not on this computer now fails that call with the read error. Before, the failed read could end the runner process and every turn it was running.',
          },
          {
            title: 'A folder restore that cannot read its archive fails its turn, not the runner (0.11.10)',
            text: 'When the archive or backup file cannot be opened to put a folder back, the restore now fails with the read error. Before, the failed read could end the runner process.',
          },
          {
            title: 'Review scope quotes the member, not the teammate’s drafts (0.11.11)',
            text: 'A past approval or choice is now quoted by the request title and the chosen option only. The question and draft a teammate wrote are not replayed as the member’s own words, so an old limit inside a draft is not taken for a current instruction.',
          },
          {
            title: 'Keep queued replies across a runner handover',
            text: 'A reply to a pending ticket or question is saved with the original request before the runner acknowledges it. A replacement runner can pick it up once without leaving the thread marked as waiting for you.',
          },
          {
            title: 'Verified corrections for an existing batch record',
            text: 'The original Builder can inspect and apply an approved redaction and line wraps once. The record, checkout and protected original must match before replacement.',
          },
          {
            title: 'New files for the original author (0.11.6)',
            text: 'A writer can create each approved draft, fact card and verification file once in the assigned folder. Existing files, settings, other tasks and review permissions are unchanged.',
          },
          {
            title: 'Single-file Builder authorization on Windows (0.11.5)',
            text: 'The assigned Builder can create a new release record once, in the approved checkout at the approved revision. The local configuration and all other files remain protected.',
          },
          {
            title: 'Isolated review tests on Windows (0.11.4)',
            text: 'An assigned engineering reviewer can write independent tests, fixtures and evidence in a fresh local directory while leaving the candidate and its original tests untouched. Other read-only roles keep their existing limits.',
          },
          {
            title: 'Bridge state on Windows (0.11.3)',
            text: 'On Windows the runtime bridge could not replace its state file while another process had it open, and the turn failed before starting (Could not persist bridge state (EPERM)). It now retries the replace briefly and still reports an error if it cannot.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-29',
    version: '0.11.2',
    title: 'Opus 5.6, Sonnet 5.6 and retries that survive a restart',
    summary:
      'Claude Code teammates can run Opus 5.6 and Sonnet 5.6. A failed turn waiting to be tried again keeps its retry when its computer restarts, and more threads that could not start now recover on their own. An error that a retry fixed folds into one line, and a teammate following another thread stops after the update it was waiting for.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Opus 5.6 and Sonnet 5.6',
            text: 'Claude Code teammates can run Opus 5.6, for complex coding, analysis and long tasks, and Sonnet 5.6, for everyday coding and agent work. Teammates set to Opus 5.5 or Sonnet 5.5 stay on them until you change it. Computers now run Claude Code 2.1.354.',
            prs: [1190],
          },
          {
            title: 'Retries that survive a restart',
            text: 'When a turn fails on an error that passes, such as a network cut, Brigade tries it again on its own. If the computer or its runner restarts during the wait and is back within a day, that retry now resumes with the tries it had left, instead of leaving the thread failed until someone writes in it.',
            prs: [1183],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'What recovered, in one line',
            text: 'Once a retry succeeds, the error before it folds into “Earlier attempt failed · Recovered”, which opens on the details, and the time a turn worked no longer counts the wait between tries. When a routine’s run fails and then recovers, the thread it reports to shows the run’s latest result in place of the failure.',
            prs: [1179, 1182],
          },
          {
            title: 'Following a thread',
            text: 'A teammate that follows another thread to wait for an answer now hears its next update and stops there, instead of being woken at the end of every turn. Ask it to keep following to get them all; a sub-thread it follows still wakes it at each report. Thread details list what a thread follows, with Stop following.',
            prs: [1191],
          },
          {
            title: 'Rate limits shared by several threads',
            text: 'When several threads on a computer wait out a rate limit on the same AI account, and the provider does not say when it ends, their automatic retries go one at a time instead of all at once. A thread waiting for its turn says so.',
            prs: [1193],
          },
          {
            title: 'Open a link in the default browser',
            text: 'In Brigade.app, right-clicking a web link in a thread offers Open in default browser beside Copy link address and Copy link text. A link back to the dashboard offers copying only.',
          },
          {
            title: 'Threads open faster',
            text: 'A thread opens on a smaller latest page (800 events, 12 messages) and the dashboard shares identical requests a page opens with, instead of sending them twice. Long threads whose latest page held several megabytes of tool output open in about half the time.',
          },
          {
            title: 'Files in a reply',
            text: 'Outside private threads, a teammate that can save to the library is told to save a finished file you asked for there and link it, so it opens in the thread. If its reply to you still links a file on its own computer, such as a PDF or a video, it is asked once to correct it.',
            prs: [1193],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Search the same memory across revisions',
            text: 'When several archived lines match, each keeps its own place in search and recent results as the query changes.',
          },
          {
            title: 'Threads that could not start',
            text: 'Putting a large thread’s files back on a busy computer can now take up to an hour as long as data keeps coming, instead of being cut off after 15 minutes. A restore that is interrupted or times out is tried again on its own, and so is a turn whose agent was not ready in time.',
            prs: [1178, 1180],
          },
          {
            title: 'Routines that recovered',
            text: 'When a routine’s run failed and the thread it reports to could not restore its files to hear about it, that thread no longer stays marked as failed once the run has recovered with nothing to report.',
            prs: [1185],
          },
          {
            title: 'Links in browser tickets',
            text: 'When a ticket asks you to do something in a teammate’s browser on a cloud computer, a link in it now takes over that browser instead of opening the page in yours. Taking over also brings the thread’s own tab to the front.',
            prs: [1184],
          },
          {
            title: 'Signing in',
            text: 'Going back to a Google sign-in that was already used brings you to the sign-in page instead of a page not found. Signing in by email sends your code or password once, even when the form is submitted twice.',
            prs: [1186],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-28',
    version: '0.10.18',
    title: 'Keep local tasks and new files within their approved scope',
    summary:
      'Local task rules follow the original thread and its children, including resumed conversations.',
    sections: [
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Reuse a task workspace when the next edit needs different files',
            text: 'Local Git reports the actual checkout and scope. A clean, integrated task branch can refresh in place. Authorized builders can checkpoint tested files locally. Remote pull requests and published reviews keep their own permissions.',
          },
          {
            title: 'Keep bridge status readable during rapid restarts',
            text: 'Codex, Claude Code and ACP now publish complete state files in order, even when a stop follows a start immediately.',
          },
          {
            title: 'Reduce disk traffic during streaming replies',
            text: 'Codex, Claude Code and ACP keep one event log open per turn. Reconnecting still replays the recorded events. Late events from an earlier turn cannot enter the next log.',
          },
          {
            title: 'Create an explicitly approved task file once',
            text: 'A local operator can bind a new source file to one executor in one task. The runner checks the original directory and verifies the result. Existing files and global configuration remain protected.',
          },
          {
            title: 'Reuse and verify assigned worktrees',
            text: 'The Windows runner verifies registered checkouts before and after a turn. Read-only teammates keep their permissions. A repository assigned to one task stays out of unrelated task lists.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-27',
    version: '0.10.13',
    title: 'Reopen local work on its original branch',
    summary:
      'Reopening a completed task can restore its sparse checkout without creating a second branch.',
    sections: [
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Return to the same local checkout',
            text: 'Brigade checks the task, repository, file scope and saved commit before using the retained branch again. It stops if the branch or scope has changed.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-26',
    version: '0.10.12',
    title: 'Smoother conversations while teammates work',
    summary:
      'Brigade does less work for hidden panels and batches the display of streaming replies on fast screens.',
    sections: [
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Keep reviews focused on the original request',
            text: 'Reviewers receive the initial goal and approved changes on follow-ups. On local Windows runners, teammates retain project notes while members manage shared workspace memory.',
          },
          {
            title: 'Reuse local work and protect existing files',
            text: 'Registered repositories can reuse a task checkout. Local write protection recognizes Git baselines and keeps one encrypted snapshot per changed version. Shell and patch tools must request protection before editing.',
          },
          {
            title: 'Reduce unnecessary updates',
            text: 'The open conversation can skip unrelated sidebar updates. Live text updates in small batches, and completed replies appear in full immediately.',
          },
          {
            title: 'Open local tools on demand',
            text: 'Selected Windows tools use the same on-demand launch path across supported clients. Each session keeps its own tool process when it needs one.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-25',
    version: '0.10.10',
    title: 'Follow up on unanswered design reviews',
    summary:
      'When a teammate reads a request for a decision and finishes without answering, Brigade can bring it back to that teammate.',
    sections: [
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Copy links and images from a conversation',
            text: 'In the desktop app, right-click a link to copy its address or label. Copy file paths, images and selected text from the same menu.',
          },
          {
            title: 'See Mermaid diagrams in conversations',
            text: 'Mermaid blocks in completed messages now draw automatically. Zoom in, view or copy the source, or download the diagram as SVG.',
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Keep the parent thread active while a sub-thread works',
            text: 'The sidebar shows work in progress even when teammates report separately. Requests for your attention and failed threads keep their own indicators.',
          },
          {
            title: 'Keep typing in the active conversation',
            text: 'Opening a side chat leaves the cursor in the message you are writing. Typing a reply also avoids refreshing the full conversation with each character.',
          },
          {
            title: 'Verify that a decision was sent',
            text: 'If the reviewer finishes without using a tool, Brigade checks for a reply to the original child and flags the missing receipt without starting a new task.',
          },
          {
            title: 'Keep decisions with the original reviewer',
            text: 'A read-only review that leaves a child waiting now prompts the parent to check the request. A new message, a hold or an existing reply stops the follow-up.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-23',
    version: '0.10.4',
    title: 'Keep useful work moving',
    summary:
      'Teammates can try a different approach after an unsuccessful attempt. Long conversations and background writing jobs do less repeated work.',
    sections: [
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Less motion in the desktop dashboard',
            text: 'Avatars respond to the pointer and the working face follows the current step. Background windows keep receiving messages and status updates while decorative animations rest.',
          },
          {
            title: 'Change the approach after a failed attempt',
            text: 'A project can keep going as reports come in. If a teammate hands off the same work on the same inputs again, Brigade asks for a different approach and flags a repeated attempt for that issue.',
          },
          {
            title: 'Read replies as they arrive',
            text: 'The conversation appends new events in order and groups streamed text for display. Approvals and changes of status appear immediately.',
          },
          {
            title: 'Refresh a busy workspace',
            text: 'Overlapping requests for the same thread list share work. Updates that arrive during a refresh still reach the sidebar.',
          },
          {
            title: 'Keep background writing jobs small',
            text: 'Thread titles and memory updates use the text already supplied to them and skip tools they do not need.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-22',
    version: '0.10.1',
    title: 'Lighter Windows threads',
    summary: 'Windows runners can load selected local MCP tools on demand across threads.',
    sections: [
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Start local tools when needed',
            text: 'After the first discovery, selected local MCP servers start when a thread needs them. Each thread keeps its own tools and browser state. The number of turns that can run together is unchanged.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-18',
    version: '0.10.0',
    title: 'AI included, a Cloud trial and GPT-6.3 Astra',
    summary:
      'Brigade Cloud gets a plan with AI included: teammates run on the included models with monthly credits, with no Claude or ChatGPT account to connect. Your own AI starts with a 7-day free trial, and Codex teammates can run GPT-6.3 Astra up to its new Ultra and Persistent efforts. Select text in a message to quote it in your reply or ask about it in a side chat, and turns recover on their own from more of what used to stop them.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'AI included',
            text: 'A new Brigade Cloud plan at $29 (€29) a month: 100 hours of cloud computer and $10 of AI credits a month, shared by the workspace, with no Claude or ChatGPT account to connect. Subscribe goes straight to Stripe Checkout, then to the dashboard. Teammates run on the included models: Claude Haiku 5.5, GPT-6 Luna, Gemini 3.8 Flash, GLM 5.3, Kimi K3.1 Pro and DeepSeek V4.1 Flash. Settings › Billing shows the credits left; once they are used up, work waits for the next period, with no overage charges.',
            prs: [1144, 1147],
          },
          {
            title: 'A free trial of Your own AI',
            text: 'Signing up on the web now opens on two plans, Your own AI ($15 a month) and AI included, with your own computer still free. Your own AI starts with a 7-day free trial through Stripe Checkout, with 10 hours of cloud computer: if the hours run out first, cloud work waits until the trial ends, and the plan is charged only then, unless you cancel.',
            prs: [1144],
          },
          {
            title: 'GPT-6.3 Astra, Ultra and Persistent',
            text: 'Codex teammates can run GPT-6.3 Astra, and on it the effort slider goes past Max to Ultra and Persistent. Teammates on Claude or on another model keep Max. Computers now run Codex 0.177.1 and Claude Code 2.1.341.',
            prs: [1139, 1141],
          },
          {
            title: 'Quote a message',
            text: 'Select text in a message and choose Add to chat to quote it in your reply, or Ask in side chat to ask about it beside the thread while it keeps working.',
            prs: [1142],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Getting started',
            text: 'Every onboarding step shows, top left, who is signed in, their other workspaces and Sign out. Setting up a computer explains where your teammates work and what to keep awake, and the Windows setup no longer warns about an unsigned installer.',
            prs: [1150, 1149, 1135],
          },
          {
            title: 'Signing in to Claude and Codex',
            text: 'A failed sign-in says why and offers Try again, or Get a new code for Codex, and a computer whose Claude Code install was left incomplete repairs it before signing in. On Windows, Brigade checks the computer’s Codex configuration before using the Codex login already on it.',
            prs: [1171, 1174],
          },
          {
            title: 'Files in a thread',
            text: 'A library file a teammate names in a thread opens even after it was renamed or moved, and a ZIP opens on the list of files it holds, with Download ZIP.',
            prs: [1140],
          },
          {
            title: 'Inbox',
            text: 'In progress now holds only mail being worked on. A sign-up’s code or link is done once the turn that got it ends, a thread declared done closes the conversations it still had, and the mail of a failed thread goes back to To do until the thread is tried again.',
            prs: [1158],
          },
          {
            title: 'Model changes in a thread',
            text: 'A teammate whose first turn in a thread runs on another model or harness than its own is now marked too: “Now on GPT-6.3 Astra”.',
            prs: [1170],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Turns that stopped',
            text: 'A Claude Code turn that hears nothing within its start timeout is tried again on its own a minute later instead of failing. An update of a computer’s runner no longer stops a turn whose tool call was still running. A switch to another AI account, after a usage limit for example, no longer takes a thread back to an old conversation and forgets the work since. A turn whose model writes no answer, even when asked once more, fails saying so instead of ending with nothing to read.',
            prs: [1161, 1162, 1146],
          },
          {
            title: 'Approvals',
            text: 'When a turn moves to a new session while a call waits for your approval, such as an email to send, the new session is told the call is still waiting and not to make it again, so a reply is far less likely to leave you two emails to approve.',
            prs: [1159],
          },
          {
            title: 'Cloud computers',
            text: 'A cloud computer slow to wake up is waited for longer and its wake-up tried again, instead of being shown as down while it came up minutes later. Idle threads free their memory on the cloud computer, and a database read cut off by a server shutting down is tried again.',
            prs: [1160, 1148, 1173],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-11',
    version: '0.9.0',
    title: 'Tabs beside a thread, side chats and silent routines',
    summary:
      'The panel beside a thread becomes tabs: preview, changes, files, terminal and a side chat to ask a question while the thread keeps working, with a real browser tab in Brigade.app. Routines can stay silent until they need you, and a routine whose computer was off runs once it is back. Teammates show live pages of your real components with /ui, and read the Board as you see it.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Tabs beside a thread',
            text: 'The panel on a thread’s right is now made of tabs, remembered per thread: Preview, Changes, Files, Terminal, Computer, Thread details and the files a teammate names, opened from + and shown or hidden with ⌥⌘B. In Brigade.app, a Browser tab opens a real browser beside the thread, with its own cookies, element picking and screenshots to the composer. Going to another thread and back shows the panel at once, as it was left.',
            prs: [1115, 1127],
          },
          {
            title: 'Side chats',
            text: 'Open a Side chat from the panel’s + menu to ask a question beside a thread while it keeps working. It runs on the same computer and teammate, in the thread’s own folder, so it sees what the thread made.',
            prs: [1115],
          },
          {
            title: 'Silent routines',
            text: 'Make a routine silent and its runs stay out of the sidebar, Today and notifications until they need a person. Failures still reach you under Needs you, and every run stays on its Routines row.',
            prs: [1091],
          },
          {
            title: 'Missed routines catch up',
            text: 'A routine whose computer was off no longer just loses its run: you get one ticket per computer naming the routines it missed, and once the computer is back each of them runs once, however many times it was due, unless its next run is minutes away or its last one is still going. A routine whose last run still waits on you is not started again within 20 hours, so it no longer opens the same ticket on every run; a daily routine is not held this way.',
            prs: [1089, 1081],
          },
          {
            title: 'Live pages of real components',
            text: 'Teammates can show a page built from your repository’s real components with sample data, live in the thread and full screen, beside the sketches they draw. Ask for one with /ui, or for a sketch with /sketch (formerly /visual).',
            prs: [1108],
          },
          {
            title: 'Teammates read the Board',
            text: 'A teammate can read the Board as the person its thread works for sees it: what waits on a person and why, what moves, what was done this week and how each routine’s runs went, or one thread’s sub-threads. It sees only what its library access allows, and another member’s private threads only by their titles.',
            prs: [1081],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Getting started',
            text: 'Starting on a phone, Email me the link sends you the link to finish on a computer, with one reminder a day later. A credential you give in a ticket can go to several teammates at once and hold more than one labelled value, such as a key and its secret.',
            prs: [1092],
          },
          {
            title: 'Signing in to Claude and Codex',
            text: 'A sign-in survives a dropped connection or a laptop’s sleep instead of being cancelled, and one on a computer that went away and never came back ends after 20 minutes rather than staying “signing in”. When the computer has to install the CLI first, the card says so and how long it takes.',
            prs: [1123, 1106],
          },
          {
            title: 'Model changes in a thread',
            text: 'When a teammate’s turn runs on another model, harness or effort than its turn before, the thread marks it: “Now on Opus 5.5 · Max”.',
            prs: [1126],
          },
          {
            title: 'Images',
            text: 'Download and Copy an image shown in a thread or open in the image panel.',
            prs: [1083],
          },
          {
            title: 'Library on your computers',
            text: 'Videos, audio and files over 100 MB are no longer copied to every computer: a teammate downloads one only when it needs it, which keeps the library’s copy small.',
            prs: [1109],
          },
          {
            title: 'Around the dashboard',
            text: 'The window’s top controls sit on one line under the macOS window buttons, the timeline’s hover card is lighter, with the time above the text, and Brigade.app shows a sidebar card when an update is ready to install, with Restart.',
            prs: [1110, 1113, 1116],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Threads that could not start',
            text: 'A turn whose folder could not be restored now fails with an error you can see, and is tried again on its own when the error was passing, instead of a thread left running for hours with nothing happening. In a routine’s run, a tool call quiet for 45 minutes ends the turn the same way.',
            prs: [1082],
          },
          {
            title: 'Computers',
            text: 'A Brigade Cloud computer whose runner a disk restore broke reinstalls it on its own, the library’s files on a computer are linked to their store again after the runner lost track of them, and a damaged cache of a repository repairs itself.',
            prs: [1087, 1090, 1111],
          },
          {
            title: 'Sidebar',
            text: 'Deleting the open thread keeps the teammate or project you filtered the sidebar by, instead of going back to Home.',
            prs: [1085],
          },
        ],
      },
      {
        heading: 'Brigade.app',
        items: [
          {
            title: '0.4.12',
            text: 'Prepares Brigade.app for a feature still being tried; nothing changes in how you use it yet.',
            prs: [1024],
          },
          {
            title: '0.4.13',
            text: 'A Browser tab beside a thread opens a real browser in the app, with its own cookies, element picking and screenshots to the composer.',
            prs: [1115],
          },
          {
            title: '0.4.14',
            text: 'The dashboard’s sidebar says when an update is downloaded, with Restart, and the app keeps your computer online when another runner runs on the Mac, instead of stopping until it is restarted.',
            prs: [1116, 1118],
          },
          {
            title: '0.4.15',
            text: 'A browser tab opened on a link loads its page instead of staying blank.',
            prs: [1121],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-12-04',
    version: '0.8.0',
    title: 'Sub-threads two levels deep, a model per thread and a new Library',
    summary:
      'Teammates split big work into sub-threads that start their own, each on the computer that fits, and you can pick any model you have an account for for one thread. Teammates also run on Antigravity, and on Pi with an OpenRouter key or an OpenAI-compatible endpoint, and Gmail and Google Drive are open to everyone. The Library has cards with previews, pinned files in the sidebar and one viewer for every file.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Sub-threads two levels deep',
            text: 'A sub-thread can start sub-threads of its own, two levels deep, with up to eight at work in one tree. Each runs on the computer that fits: its parent’s, Brigade Cloud for long or heavy work, or your own computer, only when you asked for it. Thread details show the tree, folded from its title, and the sidebar marks sub-threads that run on a member’s computer.',
            prs: [1003, 1009, 1010],
          },
          {
            title: 'A model for one thread',
            text: 'Pick a model for one thread from the composer’s + menu, of any provider you have an account for on the thread’s computer; it applies from the next turn, and the menu’s Model line names the model in use. Owners and admins can keep it as the teammate’s own. A field searches the model lists, and a routine can name the model and effort its runs start on.',
            prs: [1034, 1038, 1052, 1043],
          },
          {
            title: 'Antigravity, and Pi on your own keys',
            text: 'Teammates on a Mac, on Linux or on Brigade Cloud can run on Antigravity, Google’s own CLI, on a Google account with an AI Pro or Ultra plan that you sign in to under Accounts. Google allows other apps to drive it only while a person is in the session, so it may suspend an account used by routines or background work. Teammates can also run on Pi with an OpenRouter key or an OpenAI-compatible endpoint you pay for; on Brigade Cloud, endpoints must be public https addresses.',
            prs: [1036, 1056, 1058, 1061, 1045, 1049, 1050, 1051, 1064],
          },
          {
            title: 'Gmail and Google Drive for everyone',
            text: 'Brigade passed Google’s CASA security assessment, so everyone can now connect Gmail and Google Drive.',
            prs: [1029],
          },
          {
            title: 'A new Library',
            text: 'The Library shows files as cards with previews, starts new files from Make something new, and keeps its actions in one toolbar. Pin a file to the sidebar, where it sits and drags among pinned threads and lists and has its own ⋯ menu, and filter the Library to files with a public link. Every file opens in one frame, with Share, Rename, Move and Duplicate, zoom for images and PDFs, and playback for videos. Memory moves to Settings, beside Skills.',
            prs: [1016, 1018, 1019, 1020],
          },
          {
            title: 'Design canvas',
            text: 'Screens sit in rows and sections instead of one long strip. Open one screen alone from the screen list and step through them with the arrow keys, zoom from a menu, and find your way with a minimap. A design’s public link now shows every screen on a read-only canvas.',
            prs: [1017, 1021],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'One row per subscription',
            text: 'A plan signed in on several computers is one row in the Usage menu, and a limit reached on one computer counts on all of them, so the next thread no longer goes into the same limit.',
            prs: [1014],
          },
          {
            title: 'Usage limits',
            text: 'Once you upgrade, add an account or the limit resets, resume every thread an account’s limit paused in one click, from Needs you, the thread or Accounts. A temporary rate limit that does not say when it ends is tried again on its own after 1, 5, 15 and 30 minutes before the thread pauses.',
            prs: [1062, 1073],
          },
          {
            title: 'Signing in again',
            text: 'A Claude login that reached its time limit shows Sign in again rather than only Try again, and a Claude login on your own computer that expired can be signed in again from Brigade, from the thread or Accounts.',
            prs: [1075, 1078],
          },
          {
            title: 'Library access',
            text: 'New teammates can read and write the library. A teammate without access asks in a ticket, where an owner or admin grants a folder or the whole library in one click.',
            prs: [1067],
          },
          {
            title: 'Files in threads',
            text: 'A Markdown file a teammate names from its working folder opens in the document panel like a library document, with the editor, Ask, Undo and Redo, and edits save to the teammate’s folder. Images a Markdown file links by a relative path show inline.',
            prs: [1065, 1063],
          },
          {
            title: 'Previews on your computer',
            text: 'A preview running on your own computer shows in the Preview pane: Chrome asks for access to your local network, and Safari opens it in a new tab.',
            prs: [1005],
          },
          {
            title: 'Questions from Claude Code',
            text: 'A teammate on Claude Code asks its questions as Codex does: the question opens and your answer reaches it as a message, instead of a turn that could hang when nobody answered within 10 minutes.',
            prs: [1011],
          },
          {
            title: 'Codex',
            text: 'New Codex threads on a Mac or Linux computer no longer show up in your own ChatGPT and Codex apps, and a Codex teammate on ChatGPT Free or Go runs GPT-6 Luna on Default instead of failing every turn.',
            prs: [1040, 1054],
          },
          {
            title: 'Inbox and email',
            text: 'In progress holds only conversations a teammate’s thread has. Mail a Google Group relays to a mailbox from its own address is read as its sender’s, so teammates can answer it.',
            prs: [1076, 1077],
          },
          {
            title: 'Around the dashboard',
            text: 'The thread’s pill shows who leads it in a small badge under the avatars, project pages load faster, and a sidebar card shows where Give feedback lives. Claude Code 2.1.336 and Codex 0.173.0 run teammates.',
            prs: [1074, 1071, 1070, 1072, 1013],
          },
          {
            title: 'Site',
            text: 'On phones, the landing page offers a sign-up instead of a download, Get your 24/7 AI team goes straight to the sign-up, and the pricing, changelog, guides and legal pages share the landing’s header and footer. Made with Brigade shows on public links on phones too.',
            prs: [999, 1004, 1024],
          },
        ],
      },
      {
        heading: 'Security',
        items: [
          {
            title: 'After the CASA assessment',
            text: 'The sign-in routes kept only for the assessment’s scanner are closed, and a session can no longer be sent as a bearer token.',
            prs: [1029],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Previews',
            text: 'Every write from a preview at brigade.surf failed with “cross-origin request denied”: previews work again.',
            prs: [1015],
          },
          {
            title: 'Threads',
            text: 'A thread opened from cache or reconnecting no longer flashes Not delivered, long suggested replies stay on one line with the whole text on hover, the composer no longer locks the page in an update loop, and Rename in a thread’s panel menu works in Brigade.app.',
            prs: [1059, 1057, 1031, 1025],
          },
          {
            title: 'Replaced videos',
            text: 'A library video saved again at the same path plays its new version instead of the one the browser kept.',
            prs: [1069],
          },
          {
            title: 'After sleep',
            text: 'A computer that slept reconnects to Brigade when it wakes.',
            prs: [1037],
          },
        ],
      },
      {
        heading: 'Brigade.app',
        items: [
          {
            title: '0.4.11',
            text: 'Prepares Brigade.app for a feature still being tried; nothing changes in how you use it yet.',
          },
        ],
      },
    ],
  },
  {
    slug: '2026-11-27',
    version: '0.7.0',
    title: 'Chief’s first meeting, Profile and a signed Windows app',
    summary:
      'Getting started is shorter and ends on Chief’s first meeting: tell it what you build and it does a first job, then proposes your team, and each new teammate greets you with jobs to start with. Change your name and picture in Settings › Profile, pick a teammate’s model under its name, and send feedback from your menu. Brigade.app for Windows is now signed.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Chief’s first meeting',
            text: 'Onboarding no longer asks what you are building: your first workspace is made at once, named after you, and renamable in Settings › Workspace. It ends on Chief’s first meeting, where Chief asks for your website, your repository or a line on what you build, does a first small job you can see, and proposes your team. In Brigade.app, onboarding links your computer as soon as you agree and skips the questions.',
            prs: [972, 973, 987, 996],
          },
          {
            title: 'A teammate’s first meeting',
            text: 'Before a teammate’s first thread, it greets you with three jobs to start with, chosen for its role, and Connect apps. Pick a job and the thread starts at once, or write something else in place.',
            prs: [982],
          },
          {
            title: 'Profile',
            text: 'Settings › Profile: change your name and picture and see your email. A name you chose stays after a Google sign-in, Delete my account moves there, and the top row of your menu shows your email and opens Profile.',
            prs: [989],
          },
          {
            title: 'Teammates over the page',
            text: 'A teammate’s settings open in a dialog over the page you are on, and so does the new-teammate form, which then lands you on a new thread with the teammate. Owners and admins pick a teammate’s model from the line under its name, in its panel and in a thread’s.',
            prs: [984, 988, 979, 981, 983],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Feedback and docs',
            text: 'Give feedback from your menu: write a message, attach files, and it reaches the team. Documentation sits beside it and Keyboard shortcuts.',
            prs: [985, 990],
          },
          {
            title: 'Teammates',
            text: 'A teammate passes word on to another thread it works in, archived ones too, instead of asking you to copy it there, and says why when it may not. Asked about Brigade itself, teammates check Brigade’s docs first.',
            prs: [947, 949, 954],
          },
          {
            title: 'Sign-in on a Mac',
            text: 'Sign in with Claude works on a Mac with only the Claude app, a retry reuses its card instead of adding one, and a Claude login already on the Mac is found and used when yours does not work. Chief moves to Codex when that is the only login ready, Codex sign-ins work with older Codex versions, and on a Mac that reaches the internet through a VPN app’s HTTP or HTTPS proxy, Claude Code and Codex go through it too.',
            prs: [975, 976, 962, 992],
          },
          {
            title: 'Brigade Cloud where you need it',
            text: 'A teammate with no computer to run on offers Wake it up on Cloud instead of an error, and the Cloud offers in onboarding, a teammate’s panel and the Inbox are Starter at $15 a month.',
            prs: [978, 979, 996],
          },
          {
            title: 'Faster and calmer',
            text: 'Ask on a file opens at once, the side panel resizes smoothly beside a long library, the dashboard reads in Geist, and the composer drops its purple focus border.',
            prs: [970, 955, 951, 950],
          },
          {
            title: 'Site',
            text: 'A redesigned landing page, with a live demo tour that also plays on phones.',
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Your edits stay',
            text: 'A teammate no longer saves a library file over edits a person made since its last save: it starts again from the library’s copy.',
            prs: [969],
          },
          {
            title: 'Quiet turns',
            text: 'A turn whose model sends nothing for 20 minutes, with no tool or approval running, stops with an error in the thread instead of hanging.',
            prs: [958],
          },
          {
            title: 'Reconnect',
            text: 'Reconnect from a ticket answers the ticket once the account is back, without adding a second nameless account, and Neon accounts show their name again.',
            prs: [948],
          },
          {
            title: 'Threads',
            text: 'A thread opened again no longer flashes Not delivered on a message that was sent, and the home page no longer breaks on a reply cut off in transit.',
            prs: [971, 953],
          },
          {
            title: 'Brigade.app sign-in',
            text: 'Brigade.app’s sign-in window signs you in through your browser, without the in-app links that led nowhere.',
            prs: [961],
          },
        ],
      },
      {
        heading: 'Brigade.app',
        items: [
          {
            title: '0.4.8',
            text: 'Opened from the website’s onboarding, Brigade.app signs in to the workspace whose teammates the computer runs, and says whose teammates a new link would stop.',
            prs: [956],
          },
          {
            title: '0.4.9',
            text: 'Connect in the setup checklist links this computer in the app’s own window instead of the browser, and a new install opens the dashboard rather than the checklist.',
            prs: [974],
          },
          {
            title: '0.4.10',
            text: 'Brigade.app for Windows, its installer and the app, is signed with a timestamped CHAINDESK signature.',
            prs: [993, 994],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-11-20',
    version: '0.6.0',
    title: 'Brigade.app everywhere, Snooze and Starter',
    summary:
      'Brigade.app now runs on macOS, Windows and Linux, and teammates work natively on a Windows PC. Snooze a thread until the time you pick, comment on a design right on its canvas, and plan routines on a calendar. Brigade Starter gives teammates a cloud computer for $15 a month.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Teammates on Windows',
            text: 'Teammates run natively on a Windows PC, with Brigade.app: install, turns, previews and computer use. Setup finds your own Claude Code or Codex login.',
            prs: [902, 911],
          },
          {
            title: 'Brigade Starter',
            text: 'A new plan: $15 a month gives your teammates a cloud computer for 100 hours a month. Cloud is now Max, with no hour limit, and a pricing page compares Free, Starter and Max.',
            prs: [928],
          },
          {
            title: 'Snooze',
            text: 'Do later becomes Snooze: put a thread away for an hour, three hours, until tomorrow or next Monday at 9:00, or a month, in your own time zone. It comes back unread at that time, or sooner if anything new arrives, and the sidebar’s Snoozed filter shows when each comes back. On Today, snooze a choice from its Needs you card.',
            prs: [843, 907],
          },
          {
            title: 'Design canvas',
            text: 'Press C, or Comment beside a thread, and click an element of a design to ask for a change to it, as in a preview. Drag a selected element to move it, or nudge it with the arrow keys. A teammate’s save shows at once, and a design beside a thread stays loaded while another thread shows.',
            prs: [909],
          },
          {
            title: 'Routines calendar',
            text: 'A Calendar view on the Routines page: drag a routine to move its runs, or click an empty slot to start a new one. Routines can also be grouped by the thread they report to.',
            prs: [903, 859],
          },
          {
            title: 'Computer use by accessibility',
            text: 'Teammates read an app’s interface as a tree and click, type, select or scroll through it without moving your pointer or taking your keyboard, on a Mac and, on a cloud computer, in their own browser’s prompts and dialogs. Keys reach Open and Save panels, and an app opens before the teammate goes on.',
            prs: [849, 856, 858, 874],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Settings over the page',
            text: 'Settings open as a dialog over the page you are on, and their search finds each setting inside its section and scrolls to it.',
            prs: [912, 913],
          },
          {
            title: 'A calmer Inbox',
            text: 'Newsletters, mail sent by machines and mail from senders you muted go to a new Other tab instead of To do, and no longer count in the sidebar. Mute or unmute a sender, or move a mail to To do, from the reader.',
            prs: [924],
          },
          {
            title: 'Everything shows at once',
            text: 'A pick, an answer, Allow or Deny shows as sent the moment you click it, in the thread and in Needs you. Pin, Snooze, Mark done, Archive, ticket rows and ticks move at once too, and an answer that did not go comes back as you wrote it.',
            prs: [864, 841],
          },
          {
            title: 'Teammates',
            text: 'A thread can have 10 sub-threads at work at once, up from 5. Teammates do a follow-up step themselves when one of their Apps or their browser can, rather than leave it to you, and no longer ask for an App you cannot add. A credential approval names the credential and why it is needed.',
            prs: [836, 863, 939, 933],
          },
          {
            title: 'Models',
            text: 'GPT-6.2 Sol and GPT-6.2 Astra join the model list, and Codex teammates on Default run GPT-6.2 Sol. Runners move to Claude Code 2.1.327 and Codex 0.169.1.',
            prs: [930, 936],
          },
          {
            title: 'Getting started',
            text: 'Chromebooks get their own steps to turn on Linux, the install works on Linux systems without xz, and the computer step offers Cloud in one clear button. Chief points to the docs for questions about Brigade, and the FAQ covers plans, the desktop app and self-hosting.',
            prs: [906, 935, 927, 925],
          },
          {
            title: 'Site',
            text: 'Comparison pages set Brigade beside Manus, Relevance AI, Claude Cowork, Perplexity Teammates and others, five new guides cover AI agents, and the landing page offers the download for your system.',
            prs: [835, 873, 861, 876, 916],
          },
        ],
      },
      {
        heading: 'Security',
        items: [
          {
            title: 'Sign-in and secrets',
            text: 'Brigade makes codes only to sign in, and the password routes it never used are closed. Codes never reach production logs, secrets MCP servers give Brigade are kept encrypted, and dependencies with known vulnerabilities are upgraded.',
            prs: [941, 942, 944],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Usage limits',
            text: 'A thread that moves to another account after Claude’s 5-hour or weekly limit keeps running, without a red dot.',
            prs: [893],
          },
          {
            title: 'Cloud computers',
            text: 'A cloud computer that a restart does not bring back moves to a new machine by itself, and stays signed in to Codex after a teammate refreshed its login.',
            prs: [940, 943],
          },
          {
            title: 'Sub-threads and tools',
            text: 'A sub-thread’s report reaches its parent even when Brigade restarted as it finished. A resumed thread learns its tools’ new definitions, and on Codex, a thread granted a new App keeps its conversation and tickets no longer hold the turn.',
            prs: [866, 862, 932, 934],
          },
          {
            title: 'Display',
            text: 'A working thread’s title stays readable on the current row of the sidebar, Markdown tables keep readable columns on narrow screens, and teammate settings stay as saved.',
            prs: [919, 938, 931],
          },
        ],
      },
      {
        heading: 'Brigade.app',
        items: [
          {
            title: '0.4.0 to 0.4.2',
            text: 'A new Brigade.app for macOS, Windows and Linux, which installed apps update into: it does all the menu-bar app did and opens the dashboard in a window of its own, without a title bar on macOS and Windows.',
            prs: [844, 845, 848, 915, 904],
          },
          {
            title: '0.4.3 to 0.4.5',
            text: 'The macOS app menu holds what the menu-bar menu does, the app shows notifications itself (turn them on in Settings, Notifications), ⌘F finds in the page, and Brigade.app stays in the Dock.',
            prs: [853, 855, 857, 860, 865],
          },
          {
            title: '0.4.6 and 0.4.7',
            text: 'Back and forward from the mouse buttons and ⌘← / ⌘→, teammates on Windows, computer use on Linux (X11 and GNOME), and a new install where your team moves in.',
            prs: [872, 902, 908, 911],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-11-13',
    version: '0.5.0',
    title: 'Goals, one file panel and Vercel',
    summary:
      'Type /goal and a teammate keeps working until Brigade measures that the goal is reached. Every library file opens in one panel, documents open at once, and Vercel joins the built-in Apps. Threads open the moment you click them, and mailbox rules can keep mail in the Inbox.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Goals',
            text: 'Type /goal and what you want reached. The teammate proposes how Brigade will measure it (a command, a figure from an App, the ticked lines of a list, or your own judgment), the target, a deadline, a budget and what it may do without asking. Once you approve, Brigade keeps it working until the measurement says the goal is reached, and a banner shows its progress with Pause, Resume and Stop.',
            prs: [828, 831],
          },
          {
            title: 'One file panel',
            text: 'Every library file opens in the document panel, from the Library, search, a thread or a mention: Markdown in the live editor, other text as text, the rest as a preview, with History, Share and Download. Documents open at once, say nothing while they save and warn only when offline, the path starts at the top of the library, and a minimized document folds into a round button under Preview.',
            prs: [790, 792, 795, 791, 787, 793, 813],
          },
          {
            title: 'Vercel',
            text: 'Vercel is a built-in App: add it from Add an App and sign in with Vercel.',
            prs: [809],
          },
          {
            title: 'Mailbox rules',
            text: 'Edit a mailbox rule in place, and give a rule Nobody as its teammate to keep the mail it matches in the Inbox for a person.',
            prs: [799, 800],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'A faster thread',
            text: 'A thread opens from the sidebar the moment you click it, even while others work, showing its end first. Take control and Hand back change at once, and on an iPhone, Back shows the page as you left it.',
            prs: [807, 811, 826, 797],
          },
          {
            title: 'Wake-ups in sub-threads',
            text: 'A sub-thread can set a wake-up to check on something later, and reports once it has.',
            prs: [820],
          },
          {
            title: 'Choices',
            text: 'A choices card is a compact list of soft tiles with numbered marks, and has a field to answer in your own words.',
            prs: [802, 803, 804, 805, 806],
          },
          {
            title: 'Emails in threads',
            text: 'A long email folds under Show more, and long links, in the Inbox too, show as the site they lead to.',
            prs: [825],
          },
          {
            title: 'Models',
            text: 'Claude Fable 5.2 joins the teammate model list, and runners move to Claude Code 2.1.319 and Codex 0.167.0.',
            prs: [821, 794],
          },
          {
            title: 'Pebbles',
            text: 'Each teammate’s pebble takes a shape of its own, drawn from the teammate, in the colours of Brigade’s cover.',
            prs: [819, 818],
          },
          {
            title: 'Demo and comparisons',
            text: 'The demo on the landing page has a fifth walkthrough that works through a list, and plays in Safari. Comparison pages set Brigade beside OpenClaw, Grok Bot, Lindy and others.',
            prs: [801, 808, 810, 823, 832],
          },
        ],
      },
      {
        heading: 'Security',
        items: [
          {
            title: 'Browser hardening',
            text: 'A strict Content Security Policy, a check against cross-site requests on writes, and signing out clears what the browser kept, so no draft reaches the next person to sign in.',
            prs: [814],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Phones',
            text: 'The Board stays within the screen on a phone.',
            prs: [796],
          },
          {
            title: 'Videos',
            text: 'A video or sound in a thread keeps playing after its link expires.',
            prs: [817],
          },
          {
            title: 'Teammates’ tools',
            text: 'A teammate’s first message in a new Claude Code process waits until Brigade’s tools are connected, so it no longer finds them missing.',
            prs: [815],
          },
          {
            title: 'First run',
            text: 'Clicking twice during onboarding no longer makes a second organization, and two turns starting together on a new computer no longer make one fail.',
            prs: [833],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-11-08',
    version: '0.4.0',
    title: 'Asides, Today and a faster thread',
    summary:
      'Write to a teammate while it works and it answers on the side, without stopping. Home becomes Today, with your rules and a daily pass from Chief. Threads stream smoothly and show what you send at once, and library files can be shared with a link.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Asides',
            text: 'Write to a teammate while it works: it answers on the side without stopping its turn, and its answers sit together in one card above the Working line.',
            prs: [646, 651, 661, 662, 678],
          },
          {
            title: 'Today',
            text: 'Home is now Today: a line that sums up the day, the routines that run today, and what needs you.',
            prs: [621, 603],
          },
          {
            title: 'Your rules and a daily pass',
            text: 'Write your rules in Preferences, under Chief. Once a day, Chief goes through what waits on you and says on Today what it would do with each item. For now it only recommends.',
            prs: [744, 768],
          },
          {
            title: 'A faster thread',
            text: 'Replies stream smoothly, a message shows the moment you send it, a new thread appears in the sidebar at once, and the Working line has a pebble whose eyes follow the step.',
            prs: [698, 648, 717, 722, 701],
          },
          {
            title: 'Share library files',
            text: 'Share a document, a design or any library file with a public link.',
            prs: [779],
          },
          {
            title: 'Dictation',
            text: 'Dictate a message in any message box, on Brigade Cloud.',
            prs: [691],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Keyboard in the sidebar',
            text: '⌥↑ and ⌥↓ walk the sidebar’s threads, and Enter folds or unfolds a row’s lists and sub-threads.',
            prs: [715, 725, 728],
          },
          {
            title: 'Mentions',
            text: 'Type @ to mention any thread, and open a thread from its mention.',
            prs: [730],
          },
          {
            title: 'Routines and Playbooks',
            text: 'Routines read as an agenda by next run, with each routine’s latest runs as dots. Playbooks have a page of their own.',
            prs: [711, 614],
          },
          {
            title: 'Board',
            text: 'Filters as pills, each card’s next wake-up, and its project beside the teammate.',
            prs: [612, 615, 669],
          },
          {
            title: 'Inbox',
            text: 'Filters move into the search box, mail reads as plain text with its HTML on demand, and a picker says who has a conversation.',
            prs: [602, 630, 655],
          },
          {
            title: 'New Apps',
            text: 'Expo and RevenueCat are built in. RevenueCat connects by signing in.',
            prs: [679, 667, 693],
          },
          {
            title: 'Lists and the editor',
            text: 'New workspaces start with a Getting started list, a file dropped on a line goes with it to its teammate, and the editor selects whole lines and drags them into toggles, as in Notion.',
            prs: [689, 738, 638, 748],
          },
          {
            title: 'Projects',
            text: 'A project is one page with its lists and what runs on its own, and its settings have a setup checklist.',
            prs: [600, 601],
          },
          {
            title: 'Getting started',
            text: 'Four quick questions during onboarding shape Chief’s first message.',
            prs: [726],
          },
          {
            title: 'Usage',
            text: 'Share the period’s usage as an image.',
            prs: [704],
          },
          {
            title: 'Signed out',
            text: 'When a turn fails because an AI account is signed out, sign in again from the thread.',
            prs: [652, 656],
          },
          {
            title: 'Tasks make way for lists',
            text: 'The Tasks board is gone: lists and threads do its job. Child threads are called sub-threads, and teammates’ email addresses are part of Brigade Cloud.',
            prs: [740, 644, 682],
          },
        ],
      },
      {
        heading: 'Security',
        items: [
          {
            title: 'Secrets and deletions',
            text: 'Secrets are masked in a thread’s steps before they are stored, and deleting a workspace or an account asks for a code sent by email.',
            prs: [685, 733],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Turns',
            text: 'A turn tried again after its process stopped keeps its message, and a turn no longer stays open waiting on background work that isn’t running.',
            prs: [599, 767],
          },
          {
            title: 'Previews',
            text: 'Previews keep running through runner updates, and one closed page no longer hangs a preview.',
            prs: [762, 743],
          },
          {
            title: 'Sessions',
            text: 'The browser’s session is renewed with the session itself, so you stay signed in.',
            prs: [710],
          },
        ],
      },
      {
        heading: 'Brigade.app',
        items: [
          {
            title: '0.3.4 to 0.3.11',
            text: 'A New thread shortcut (⌘⇧1) and a menu with the actions on top, Esc closes the screenshot window, Check for updates says what it found, no Dock icon, and a Workspace submenu to switch the Mac between linked workspaces. Teammates can run a command on the Mac through Brigade Computer Use.',
            prs: [623, 616, 607, 613, 695, 716, 636],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-11-01',
    title: 'Members and roles, docs, and lists in the sidebar',
    summary:
      'Invite people from the dashboard and give each a role, Viewer included. Brigade’s docs are online. Lists fold their threads in the sidebar, and teammates’ pull requests can merge on their own once ready.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Members and roles',
            text: 'Invite people from Settings › Members, change a member’s role or remove them. A Viewer sees the workspace and changes nothing.',
            prs: [553, 565, 564],
          },
          {
            title: 'Docs',
            text: 'Brigade’s documentation is online at brigade.lol/docs.',
            prs: [501, 531],
          },
          {
            title: 'Lists in the sidebar',
            text: 'A list’s threads fold under one row, and a list can be pinned with its threads. Lists show one row each, grouped by project. What remains of an item becomes a line of its own, and a problem the work shows is added to the list.',
            prs: [502, 505, 512, 519, 534],
          },
          {
            title: 'Auto-merge',
            text: 'Owners and admins can turn on Auto-merge in Preferences: a teammate’s pull request merges once it is ready. Off by default.',
            prs: [541],
          },
          {
            title: 'Board',
            text: 'The Board shows what moves across lists, threads and routines.',
            prs: [594],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Search',
            text: 'Search finds names despite a typo and ranks every kind of result together.',
            prs: [558],
          },
          {
            title: 'Files and media',
            text: 'Files up to 500 MB, audio attachments that play in the chat, library videos that play in the thread, and library images and designs shown under the message that mentions them.',
            prs: [575, 507, 580],
          },
          {
            title: 'Checklists',
            text: 'Round boxes, done lines that fade, notes under their line, and dragged lines that land where the drop line shows.',
            prs: [529, 546, 544, 560, 561],
          },
          {
            title: 'Library',
            text: 'A compact header with round New and Upload buttons, and a new file’s folder typed with suggestions.',
            prs: [513, 514, 525],
          },
          {
            title: 'Designs',
            text: 'Drag and pinch the design canvas on touch screens, and keep a design’s other options after a pick. Comments on a design and picks in a preview are sent together in one message.',
            prs: [510, 522, 589],
          },
          {
            title: 'Inbox',
            text: 'The Inbox shows what a teammate did with a conversation and how it ended.',
            prs: [574, 582],
          },
          {
            title: 'Apps',
            text: 'Teammates see which Apps they could use, and ask for one.',
            prs: [581],
          },
          {
            title: 'Smaller touches',
            text: 'Quicker tooltips, cut text that fades instead of ending in an ellipsis, and a Wake up button on a stopped computer.',
            prs: [528, 572, 590],
          },
        ],
      },
      {
        heading: 'Security',
        items: [
          {
            title: 'Acting for the right person',
            text: 'Teammates make and change only the schedules and triggers of the person their thread works for, and sub-agents can’t act for a thread.',
            prs: [586, 585, 593],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Usage and search',
            text: 'Usage counts each model response once, and searches made only of short words work again.',
            prs: [567, 587],
          },
          {
            title: 'Checkout',
            text: 'Stripe Checkout shows Brigade’s name.',
            prs: [550],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-10-29',
    title: 'Lists, cloud backups and a calmer sidebar',
    summary:
      'Checklists in the library become the backlog your teammates work through. Cloud computers are backed up and can move to a new machine. The sidebar shows sub-threads as a tree, and long threads get a timeline to jump through.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Lists',
            text: 'A checklist in a library document is a list people organize work with. Hand a line to a teammate: its thread and pull requests show on that line, and the line is ticked once the work is merged.',
            prs: [487, 496],
          },
          {
            title: 'Cloud computer backups',
            text: "A teammate's cloud computer is backed up, and can be replaced onto a new machine.",
            prs: [425],
          },
          {
            title: "Take over a teammate's browser from Home",
            text: 'When a teammate needs a person in its browser, take it over from Home and act on the whole computer. Messages queued meanwhile are kept and run once you hand back.',
            prs: [447, 443, 448],
          },
          {
            title: 'Sub-threads as a tree',
            text: 'Child threads sit under their parent in the sidebar, folded behind a caret. Long titles fade out instead of ending in an ellipsis, and the status dot moved to the right.',
            prs: [474, 476, 477, 453],
          },
          {
            title: 'Timeline beside long threads',
            text: 'Jump to any of your messages in a long thread from the timeline beside it.',
            prs: [458],
          },
          {
            title: 'Ask about a library file',
            text: 'Highlight text in a library file and ask a teammate about it right there. The library opens on Recent files.',
            prs: [457, 480],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Threads start at once',
            text: 'A new thread opens right away from every message box, without waiting on the server.',
            prs: [464, 481],
          },
          {
            title: 'One Working line',
            text: "A running turn's steps fold under a single Working line, with its time beside it.",
            prs: [482, 484, 485],
          },
          {
            title: 'Mail domains',
            text: "Add a domain's DNS records on Cloudflare in one click, and follow forwarding steps for your mail provider.",
            prs: [473, 472, 470],
          },
          {
            title: 'Inbox',
            text: 'Done opens the next email, arrow keys move through the list, and the Inbox says what a thread did when it did not reply.',
            prs: [424, 475],
          },
          {
            title: 'Pull requests and tickets',
            text: 'Teammates can take a pull request out of draft, and you can ask a teammate about its ticket without declining it.',
            prs: [462, 463],
          },
          {
            title: 'Your data, your call',
            text: 'Delete a workspace or your account yourself. Terms, privacy policy, data processing agreement and subprocessors are published.',
            prs: [451, 437],
          },
          {
            title: 'Previews',
            text: "A thread's preview stays open on the same page when you come back to it. On your own Mac, idle previews pause, and each thread's preview opens at its own <thread>.localhost.",
            prs: [461, 465, 427],
          },
          {
            title: 'Smaller touches',
            text: 'The time shows above a message that comes after a pause, panels open full screen on phones, and Skills has its own Settings section.',
            prs: [456, 452, 498],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Turns stopped for memory go on',
            text: 'A turn stopped by a server reset now carries on by itself.',
            prs: [493],
          },
          {
            title: 'Kept previews',
            text: 'A kept preview no longer loses its thread and shows "Thread not found".',
            prs: [467],
          },
          {
            title: 'Loading',
            text: 'The dashboard retries reading your account instead of loading forever, and design canvases no longer crash on iPhone.',
            prs: [455, 490],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-10-26',
    title: 'Brigade Cloud, the Inbox and code beside the preview',
    summary:
      'Brigade Cloud gives teammates a computer in the cloud. Teammates get email addresses and every mail lands in one Inbox. You can read and edit code right beside a thread’s preview, and memory and reviews were rebuilt.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Brigade Cloud',
            text: 'One subscription per workspace, $99 or €99 a month, paid with Stripe. Teammates work on a computer in the cloud, each with its own Docker, and each thread with its own ports.',
            prs: [307, 317],
          },
          {
            title: 'Email and the Inbox',
            text: "Teammates get their own addresses, and every email across teammates, projects and Gmail accounts lands in one Inbox, one row per conversation, with next steps, replies to approve and sending later. Mailboxes can use your workspace's own domain.",
            prs: [372, 373, 377, 386, 396, 399, 401],
          },
          {
            title: 'Code beside the preview',
            text: "Open the working folder's files next to a thread's preview, edit them, see changes since the last commit and revert them. Pick an element in the preview to mention it in your message or open its code.",
            prs: [334, 336, 353, 332, 362],
          },
          {
            title: 'Memory in layers',
            text: 'A core every thread loads, topics a teammate reads when the work calls for them, dated lines, and an archive.',
            prs: [277],
          },
          {
            title: 'Reviews',
            text: 'A pull request can get a review by another teammate in a child thread, set per project. Reviews go on while they converge, up to 8 looks, and a pull request shows commits pushed after the last look.',
            prs: [276, 305, 308, 310, 375],
          },
          {
            title: 'A public demo',
            text: 'The real dashboard on recorded data, at demo.brigade.lol and on the landing page, with walkthroughs to pick from.',
            prs: [323, 327, 402],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Try again',
            text: 'A failed turn is tried again on its own, or with Try again.',
            prs: [260],
          },
          {
            title: 'Stacked accounts',
            text: 'When a Claude or Codex account runs out mid-turn, the next one picks up the work. Settings › Usage shows what the subscriptions spend tokens on.',
            prs: [413, 376],
          },
          {
            title: 'Triggers from a thread',
            text: 'Teammates set up triggers from a thread, once an admin approves.',
            prs: [309],
          },
          {
            title: 'Teammate pages',
            text: 'Profile, Access, Activity and Limits tabs, one model picker for Claude and Codex, and a free-text title shown beside the name.',
            prs: [284, 294, 296],
          },
          {
            title: 'New Apps',
            text: 'Ahrefs and DataForSEO are built in, and Stripe connects by signing in instead of a pasted key.',
            prs: [359, 358, 302],
          },
          {
            title: 'More at once',
            text: 'A cloud computer runs 8 turns at once, and a thread says when its turn waits for a free slot.',
            prs: [419, 417],
          },
          {
            title: 'Workspace',
            text: 'Rename your workspace and give it a logo. A Preferences section in Settings, with the dark theme by default.',
            prs: [300, 301, 364],
          },
          {
            title: 'Threads',
            text: 'Next-message suggestions in the message box for Claude Code teammates, long messages folded under Show more, and Teammates and Projects folded and ordered your way in the sidebar.',
            prs: [278, 397, 405],
          },
        ],
      },
      {
        heading: 'Security',
        items: [
          {
            title: 'Sign-in and uploads',
            text: 'Sign in with a code sent by email, with rate limits. Uploads go straight to storage through signed URLs, never through the API.',
            prs: [414, 422, 380],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Computers and sessions',
            text: 'A thread says when its computer is restarting or offline, and a turn that fails inside its stream starts a new session.',
            prs: [290, 415],
          },
          {
            title: 'Previews on iPhone',
            text: "Previews load in Safari's and iPhones' preview pane, and a dev server's hot reload gets through.",
            prs: [352, 354],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-10-19',
    title: 'Computer use, Skills and Apps',
    summary:
      'Teammates can use a computer, learn a task from a recording, and reach many more Apps. Home lists what waits on you, and child threads let a teammate delegate work and get one report back.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Brigade.app and computer use',
            text: 'A menu-bar app for the Mac, with a setup checklist, Keep screen awake, and a screenshot shortcut that starts a thread. Teammates can use the computer it runs on.',
            prs: [89, 100, 138],
          },
          {
            title: 'Skills',
            text: "Brigade's own skills and your workspace's, run as /commands, proposed by teammates, or imported from GitHub.",
            prs: [76, 86, 121],
          },
          {
            title: 'Teach a task',
            text: 'Record a demonstration, and the teammate learns it as a skill.',
            prs: [108, 115],
          },
          {
            title: 'Apps',
            text: 'One App per service with several accounts in it; members connect their own. Add any MCP server by its URL. Cloudflare, Google Drive, Docs and Sheets, Neon, Supabase, Search Console and Analytics are built in.',
            prs: [105, 132, 114, 165, 169, 190],
          },
          {
            title: 'Home',
            text: 'Home lists what waits on you, and you decide it right there.',
            prs: [103],
          },
          {
            title: 'Child threads',
            text: 'A teammate delegates work beside a thread and gets one report back.',
            prs: [181, 232],
          },
          {
            title: 'Playbooks',
            text: 'Installable jobs, such as support, with autonomy set for each action.',
            prs: [230],
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Wake-ups',
            text: 'Teammates ask to be prompted again in their thread later, to check on a deploy or a CI run.',
            prs: [94],
          },
          {
            title: 'Tickets',
            text: 'Grant an App from the ticket that asks for it, or decline.',
            prs: [120, 160],
          },
          {
            title: 'Threads',
            text: 'New threads name themselves from the first message, messages can be copied, and videos up to 500 MB can be attached.',
            prs: [81, 75, 153],
          },
          {
            title: 'Runners',
            text: 'Runner updates hand running turns over instead of waiting for idle, and Computers shows whether each runner is up to date.',
            prs: [201, 166],
          },
          {
            title: 'Sidebar',
            text: 'Double-click to rename a thread, drag to reorder Pinned, and the threads filter is remembered.',
            prs: [240, 196],
          },
        ],
      },
      {
        heading: 'Fixes',
        items: [
          {
            title: 'Turns and approvals',
            text: 'An approval is carried out even when its turn lost its session, and a thread never looks busy while its events cannot get through.',
            prs: [172, 163, 167],
          },
          {
            title: 'Computer use and previews',
            text: 'Computer use types with the keys of the current keyboard layout, and a preview check never hangs.',
            prs: [90, 168],
          },
        ],
      },
    ],
  },
  {
    slug: '2026-10-14',
    title: 'The first teammates',
    summary:
      'Brigade’s first weeks: teammates that work in threads, a Chief who sets up the team, projects, a Tasks board, schedules, previews of your app, and designs on a canvas.',
    sections: [
      {
        heading: 'Highlights',
        items: [
          {
            title: 'Chief',
            text: "Every workspace's first teammate sets up the team and routes work to the others.",
          },
          {
            title: 'Projects',
            text: 'Group threads, tasks, a library folder and repositories. Threads in a project get its brief.',
            prs: [1],
          },
          {
            title: 'Tasks',
            text: 'Assigning a task starts the work, Backlog holds what is unassigned, and teammates manage the board.',
          },
          {
            title: 'Schedules',
            text: 'Teammates are prompted on a schedule you set.',
            prs: [3],
          },
          {
            title: 'Previews',
            text: 'A teammate starts your app in the thread and checks its pages before saying it is ready.',
          },
          {
            title: 'Designs and visuals',
            text: 'Designs open on a canvas of boards you can edit by hand, and teammates draw options, diagrams and charts in the thread.',
          },
        ],
      },
      {
        heading: 'Improvements',
        items: [
          {
            title: 'Messages mid-turn',
            text: 'A message sent while a teammate works is queued; steer with it, edit it or cancel it.',
          },
          {
            title: 'Mentions',
            text: 'Mention library files and projects in messages.',
          },
          {
            title: 'Pull requests',
            text: 'Close and reopen pull requests from the dashboard, and see how many are open in the sidebar.',
          },
          {
            title: 'Pebbles',
            text: 'Each teammate gets an animated pebble avatar of its own.',
          },
        ],
      },
    ],
  },
]

export const findRelease = (slug: string) => RELEASES.find((r) => r.slug === slug)

/** "v0.4.0: Asides, Today and a faster thread", or the title alone before v0.4.0. */
export const releaseName = (r: ChangelogRelease) =>
  r.version ? `v${r.version}: ${r.title}` : r.title

/** "October 29, 2026", the same wherever the page is built. */
export const releaseDate = (slug: string) =>
  new Date(`${slug}T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
