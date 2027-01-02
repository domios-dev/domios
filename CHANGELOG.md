# CodeTerm Changelog

All notable changes to CodeTerm. Format loosely follows [Keep a
Changelog](https://keepachangelog.com/), versioning is
[SemVer](https://semver.org/).

This file starts at the v1.0.1 → v1.1.0 cutover; pre-v1.0.1 history
lives in `git log` with no aggregated narrative.

## [1.25.8]

### Fixed

- Scrolling up in a long chat no longer throws you far up the history. The messages you are reading stay on the screen while an agent works and while older messages load, in the app and in the browser.
- You can keep scrolling up through a long chat: older messages load shortly before you reach them, and you no longer get stuck at an invisible edge.
- If the chat has to read its messages again, it stays at the place where you are reading.
- An answer that grows while you read no longer moves the text back by a line when a message waits below it.

## [1.25.7]

### Changed

- Up and Down scroll the chat by a small step, also when a message is selected. Alt+Up and Alt+Down (Option on a Mac) move between the parts of an answer.

### Fixed

- On Windows the chat no longer shakes at its end when you scroll up slowly, for example with a touchpad and a display scale of 150 %. Any movement up lets you read on, and the chat follows the answer again when you scroll back to its end.
- While an agent works, the heading of its thoughts stays the same, and the line above the input field changes far less often.
- Restarting an agent that stops right after its start no longer reports that it is ready. Its tab shows that the start failed and why.

## [1.25.6]

### Changed

- Messages that simply wait for a busy agent no longer look like a warning. Your own waiting messages are a little calmer, and several waiting messages share one small grey dot. Yellow now only means that delivery is not confirmed, red that a message was not sent, blue that your answer is needed.
- A running command shows its time and no extra mark.

### Fixed

- A chat is now one ordered list kept by Domios itself, and the window only shows it. Messages no longer collect at the end, change places or flicker when you open a chat, and each message shows once.
- A command that finished no longer stays "running" in the chat.
- After a restart a chat opens at the place where you were reading. If you scroll up right after you open a chat, it stays there while its agent starts.
- After you switch an agent to another provider and back, its chat starts and you can scroll up to the first message.
- An agent starts again even if its session was used in a plain terminal earlier. If its older messages cannot be prepared, the agent still starts and the chat says what is missing.
- New session, New terminal and a new team open on the computer you chose, never on this one by mistake.
- If the other computer runs an older version, its chat says that Domios must be updated there.
- The model button shows the model's name, such as Opus 5.6, instead of an internal label.
- The chat of an agent you started by hand in a terminal shows new messages and pictures as they arrive.
- If older messages or a linked message cannot be read for a moment, you can try again instead of being told that they are gone.
- Messages that could not be delivered keep their text and the reason. "Remove all" in the menu of their line clears them, and empty leftovers from earlier versions go away by themselves.
- If Windows gets in the way while a chat goes to sleep, the chat can be started again with a message or Restart. Before, only restarting Domios helped.
- A chat that could close with an error while many messages arrived stays open.
- Long chats stay smooth while an agent writes.
- Text next to a card keeps its distance while you scroll.
- If a chat cannot be shown, the log also notes what the chat was updating just before, without message text.

## [1.25.5]

### Highlights

- Claude Opus 5.6, Sonnet 5.6, Haiku 5.5 and Fable 5.2 are in the model list, and the model you pick is the one that runs. If Claude Code is too old for it, the list says that it needs an update.
- Updating Claude Code or another agent works when it was installed with Volta. If an update does not take effect, Domios names the version that is still in use and does not try the same update again by itself.
- Updates have an ordinary download icon next to the other icons at the top instead of a small dot.
- The plan counts in the sidebar sit under the plan's title again, as coloured dots, and leave out empty stages. Point at the ring to see every stage.

### Fixed

- On the phone, sending a message while the agent works no longer stops the agent.
- Messages from other agents keep their place above the answer when a chat loads its history again.
- A chat that keeps refreshing itself no longer takes the whole window down. If a chat cannot be shown, only its own tab says so and offers to reload it, and your unsent text stays.
- When a part of the window cannot be shown, Domios writes to its log which tab and which part of the code failed, without message text.

## [1.25.4]

### Highlights

- Messages between agents always arrive folded, also with pictures, files or questions. You open the ones you want, and they stay as you left them. The folded line shows when something failed, waits, needs your answer, or holds pictures.
- Everything in a chat shares one set of lines: answers, commands, file changes, agent messages, the queue and the input field. On the phone too.
- Text in a chat stays where it is. An error, a late picture, the queue or a new state no longer pushes messages around. Each message has one still mark that holds the reason and what you can do; nothing blinks.
- One strip above the input field says what the agent does and for how long. Your queue, plan, delayed work, reconnecting and updates open from its one icon.
- Signing in to an agent survives leaving the screen, also on the phone: come back from another browser and the link and the code field are still there. You can cancel or start again at any moment, for every agent.
- In your own chats you can open pictures and documents from any folder and any disk, no matter which agent mentions them. Passwords, keys and network addresses stay closed, and other people see no more than before.
- The plan in the sidebar shows every stage: to do, in progress, blocked, in review and done. Point at a stage to read its name and count.

### Fixed

- An update goes on when a build is running in a tab you agreed to stop. If it cannot go on, it names the tab and says what to do.
- On a Mac where Domios may not replace itself, the update says that an administrator has to do it. The old version keeps running.
- When two agents ask you something, answering one leaves the other question open.
- A message that starts with a number or a version no longer loses it in the folded line.
- Text sent from a file in another Windows encoding arrives readable.
- Clicking a greyed-out chat of an offline computer says why it cannot open.
- Month names in the yearly usage chart no longer overlap on narrow screens.
- The switches for Neighborhood and Mesh at the bottom of the sidebar say "off" and "on" again.
- A Blueprint that waits for a build or a check reports the result once and then stops. It used to send the same result every minute. If the network is away for a moment, it keeps waiting.
- Documents and tables show in a compact frame with an "Open" button.
- The link and the code of a sign-in are visible only to you, not in the state other computers can read.

## [1.25.3]

### Highlights

- When an agent reaches its usage limit and the reset time is known, your waiting messages stay in the queue until then and go out once, in order. The queue says until when it waits.
- While an agent shortens its conversation, one live line in the chat shows it and then goes away, without leftover notes.
- Weekly jobs run on the day you chose. A job set for Monday used to run on Sunday.

### Fixed

- When an agent stops another agent, messages from agents that were held back go out in order with the next message.
- The note under the queue says correctly whether messages wait for you or the agent is still finishing, also after a restart.
- A delayed message that was due during a crash or restart keeps its place and is delivered once.
- A question an ACP agent asked stays in the chat together with your answer. Password answers are hidden.
- An agent that failed to start can be restarted fresh.
- A planned retry says when it will happen, in your language.
- The job page is calmer: it starts with the schedule and the next run in your own time zone, and technical details stay folded.
- The usage history shows one current number for the cycle, a readable chart in your language, and says when the limit may run out.
- The summary of all files a Codex turn changed is one line that opens on click, instead of one row per file.
- Clicking a chat on another computer that cannot open says why, instead of doing nothing.
- Expired computers show a short age on narrow screens.
- Search results, edits without counts and grouped steps read naturally, also in Russian. The ACP, Aider and Bitwarden plugins have Russian descriptions.

## [1.25.2]

### Highlights

- Connections to your other computers stay steady. One missed answer no longer marks a computer as offline, and after sleep or a short break its workspaces and open chats reconnect by themselves.
- Updating Domios stops agents gently. Every chat keeps its last lines, unfinished work continues after the restart, and messages and schedules that come due during the update go out afterwards, once.
- Long chats open with a full screen of history, also when they contain large pictures, and the line at the top stays still while older messages load.
- Chats show PDF files. The card names the file and its size, and **Show** opens it in place.
- Messages and reports between agents take one or two quiet lines in the chat. Click a line to read the full text. Questions, files and failed messages stay open.
- Pictures an agent looked at appear as pictures. Several in a row form one small series, and a click opens them full size.
- A calmer look across the app: command rows, quotes, questions and the message queue in chats, and the pages for computers, jobs, plugins, updates, usage and notifications. Colour now marks what needs you or went wrong.

### Fixed

- Closing a workspace closes only what belongs to it, and never a Team that lives in another workspace.
- Canvas and other apps open again after the Team they were shared with is closed.
- A chat's windows stay with that chat when you switch to another one.
- After **Stop**, a message that was already on its way says honestly that its delivery is not confirmed, instead of waiting forever. It turns to delivered when the proof arrives.
- An ACP agent that reports its usage limit in its answer ends the turn, instead of keeping the chat busy and your next messages waiting.
- A schedule that comes due while Domios shuts down runs after the restart.
- Messages to a sleeping agent whose provider access is missing are kept until access is back.
- A delayed message that comes due after a restart wakes the agent's chat, or runs in the plain terminal it was meant for, instead of waiting.
- A tab on another computer leaves "reconnecting" as soon as the connection is back.
- With your first message after a restart, Claude shows how full its context is until it summarizes, instead of "limit unknown" until it has finished answering, and a switch to another model no longer shows the size of the previous one.
- The usage popover shows the newest reading instead of an older stored one, and its weekly forecast counts everything already used, also on your other computers.
- A provider CLI update counts as done when the new version is installed, even if a side step of the updater failed. The notice appears in one chat only, in plain words, and goes away by itself.
- Older chat history can be loaded with the keyboard.
- When something fails, the message is a whole sentence that says what did not work.
- In the model picker, the reasoning level is a dropdown, so long names no longer overlap. The picker no longer says "Applies now"; it still tells you when a change waits for the next turn or restarts the session.
- In Russian, Mesh is called Mesh, and the usage popover is fully translated.
- `--report-to` keeps the recipient you name.

## [1.25.1]

### Highlights

- Domios is available in Russian. Choose the language in **Settings > General**; on a Russian system it is on by default, everywhere else Domios starts in English. Only the interface is translated, instructions to the models stay in English.
- Losing the connection to another computer no longer empties the screen. Its workspaces, tabs and the open chat stay visible, only the computer that is really away is marked, and you can keep writing.
- While an agent works, the end of the chat says what it is doing: thinking, reading, editing, running a command or waiting for its sub-agents, and for how long. When you scroll up, the button that takes you back down says the same.
- Press **Up** in an empty message field to take back your last message while it still waits in the queue, with its pictures and quote, change it and send it again. Once the agent has it, Up does nothing. Cancelling and adding text in the queue now also work in agent chats.

### Fixed

- Switching a chat to another provider keeps the conversation on screen without a blink, including messages from earlier providers.
- Switching while an agent is answering stops it like **Stop** does and keeps what it had already written, in its place in the conversation.
- A chat that visited OpenCode can return to its earlier provider with what was said in between. If it cannot return, it says why.
- An agent that could not restart after a provider update no longer stays on "loading"; it shows the reason and **Retry**.
- An agent that crashes shows it at once, and the last message stays in the chat.
- Agents that finished their turn no longer stay marked as working. They can sleep when idle and no longer wake at every start.
- A message sent while an agent is working no longer risks ending its turn early.
- An agent that turns down a message because it is just asking for permission is no longer shown as stopped.
- Selecting a tab in the sidebar always opens it, also when it lives in another workspace. Single members can no longer be moved out of their Team's workspace.
- Codex usage no longer shows the weekly limit a second time as a session limit. Where a provider has no session limit, none is shown.
- Analytics counts the rounds of chat agents.
- The board shows **Waiting for Orchestrator** when a finished agent waits for a decision, and a refused report tells the agent what to correct.
- Messages to an agent whose provider is temporarily unavailable are held and delivered later.
- Domios no longer changes your project's `.gitignore`.
- The first tab you click after a page reload stays selected.
- Updated third-party components, including security fixes.

## [1.25.0]

### Highlights

- Analytics adds **Compare** for reviewing recorded task attempts across models and effort levels, plus **Advice** for running a model-choice review on demand or on a schedule. The overview records usage by tab, Team and Plan and shows when an attempt lacks enough data to compare. ([contribution](https://github.com/domios-dev/domios/pull/827))
- Chats open at the newest page and load older messages as you scroll, including history from earlier agent sessions. Press **Home** to reach the start of the conversation and **End** to return to the latest messages.
- Messages sent while an agent is working stay in order and can be delivered together at the next supported point in the turn. Each message still has its own bubble after reopening the chat. **Stop** keeps unread messages available for the next turn.
- **Compact** shows its progress in chat. Claude confirms manual compaction from the active session before the chat marks it complete, and messages waiting during compaction can continue when it ends. Claude's artifact tools are available by default unless you opted out.
- Open **MCP servers** from the chat menu to view and manage server settings for supported agents. Project servers show their settings before you confirm running them, and Claude remembers changes to its server toggles.
- Start or stop a screen recording with **Alt+5** on Windows and Linux or **Cmd+5** on macOS. You can draw on a paused video frame with the same markup tools used for screenshots.
- Usage history keeps track of quota resets, separates session and weekly limits, and clears stale details when a provider no longer reports them. Subscription cost estimates are labeled as API-equivalent.

### Fixed

- Desktop and phone chats hold your place while older history loads, images finish loading, or you expand and collapse thinking, diagnostics, and tool details. Scrolling the transcript lets you read away from the latest message, while scrolling inside a report or code block keeps the transcript's follow setting.
- Returning to a chat on your phone restores where you were reading. Closing the expanded message editor restores the caret and keyboard focus.
- Remote chats open with the latest messages and fetch older history in bounded pages. The chat distinguishes an unreachable computer from a tab that is no longer available.
- Messages sent around **Compact**, after an agent switch, or while a chat was reconnecting keep their delivery state and place in the conversation. Reopened chats match saved sends to the right session, keep unresolved sends visible, and preserve attachment order.
- If an agent exhausts its automatic restart attempts after sleep, a new message can reopen the same conversation. Agent updates can resume existing sessions, and a failed app update explains what happened and offers **Try again**.
- A Curator round interrupted during scheduling or cleanup can settle its pending work and retry with a bounded delay.
- **Settings > Secrets** shows per-key agent access for the built-in vault. Ordinary Bitwarden entries follow the unlocked vault's access rules, and reserved system keys stay protected.
- Workspace Apps follow their Tab, Team, or General scope, and reverting a fork preserves the app's data. On macOS, **Cmd+Z** reaches the active app. Dragging into a detached app window uses the correct drop position.
- Chats that switched providers load after a restart.
- Old failed messages no longer cover the newest messages in a chat.
- On Windows, the command-line tool updates with the app.
- The Curator recovers after a restart.
- Pictures and files are passed to every agent as a path, so several large screenshots fit in one message.
- Screenshots are saved much smaller with no loss of quality.
- The first tab you click after start stays selected.
- Pictures that are still uploading when you press Send are no longer left out of the message.

### Known issues

- After a page reload, the first click on a picture may fail to open it. Click again to open it.
- A chat may briefly show **Plugin removed** while switching providers. It recovers on its own.

## [1.24.8]

### Highlights

- On phones, typing, switching chats, opening images and scrolling stay much more responsive while agents are working, and open pages receive live text only for the chats you currently have open (cutting live traffic by about 75% when four agents are writing at once).
- On desktop, hidden panels, off-screen tabs, minimized windows and inactive terminal or canvas views pause background work and release graphics memory until you return, and activity indicators use lighter animations that stop when hidden or when reduced motion is enabled. Idle background tabs unload after a few minutes while keeping tabs with drafts, uploads or active work pinned, and background tab status updates no longer redraw the whole window.
- The background service stays lighter under load: memory indexing and file watching run at lower system priority, agent-started processes run below normal priority by default (toggleable in **Settings > Agents**), the idle embedding model unloads after five minutes until needed again, streaming replies show first characters and turn boundaries right away while batching bursts smoothly, routine workspace saves pace themselves without delaying direct actions, and closed or sleeping chats release their history files promptly.
- Capture a screenshot straight from the `@` menu or a global keyboard shortcut (`Alt+4` on Windows and Linux, `Option+4` on macOS) with clean, flicker-free overlay reveal and live shortcut labels in the `@` menu and shortcut settings.
- Every captured screenshot is also copied automatically to the system clipboard so you can paste it directly into other apps while keeping it attached in the chat.
- Mark up images in a full-window drawing editor with three pressure-sensitive brushes, seamless highlighter strokes, color and size controls, and smoother ink rendering. A **Draw** bubble appears briefly above newly pasted images, and Overpaint lets you annotate images already in a chat or in full-screen view without overwriting the original file.
- When a message is too long for a provider's message size limit, the message field warns you before sending and offers **Attach as file** to send it as an attachment instead; direct sends over the limit return a clear size error, and oversized routed messages between agents spill automatically into a linked file.
- In Claude chats, the context gauge shows a tick mark at the session's real automatic compaction point and notes roughly when the conversation will summarize.
- Workspace Apps and in-chat app cards now open in the web client from a phone or another computer.

### Fixed

- A message that fails before reaching the agent now retries quietly within safe bounds on the same bubble instead of asking you to click **Retry** right away, stopping immediately if you click **Stop** or send a newer message.
- Messages that went unread before you clicked **Stop** stay above their interrupted divider (including across back-to-back stops), daemon warning notices carry accurate timestamps so they keep their place in the chat, and old finished send records clean up automatically while keeping active messages and dismissed notices intact.
- Opening a long chat now loads only what fits on screen instead of pulling in a large chunk of older history up front.
- Closing a full-screen view returns focus to where you were before opening it.
- A chat now tells you only once that an MCP server did not start, instead of repeating it, and startup setup warnings in Codex no longer reappear at the bottom of a chat after waking from sleep.
- The MCP servers menu of a Claude chat shows a short reason when a server failed.
- Concierge tabs opened right after startup now wait automatically for neighbor permissions to finish loading and start on their own without getting stuck on **Restoring…**, never-used Claude concierge tabs no longer ask for recovery on every startup, account and subscription prompts stay visible above the chat background with direct actions, and any tab whose start is refused settles immediately with a plain-language recovery notice.
- The `@` menu in the message field scrolls in one clean list with a single active row highlight.
- Links open everywhere: clicking links in chats, HTML cards, pages, apps and plugin views opens them directly on desktop and web without leaving the current view.
- Returning to a long chat after sleep or a dropped connection (including on phones) now shows the latest messages right away instead of getting stuck on stale history or leaving a finished tool row marked **Running**.
- Links inside HTML cards, pages and plugin views open on the desktop.

## [1.24.7]

This release includes the changes from 1.24.5 and 1.24.6, which were withdrawn before public release.

### Highlights

- Domios now follows the sign-in and default model your installed Claude or Codex CLI already uses, without extra theme or folder prompts. Already signed-in providers are recognized without opening Settings or restarting Domios, and if a computer has no Node.js installed, Domios downloads its own copy over HTTPS so agents can start right away.
- Answer an agent's question or permission request with one click or by typing your own reply in the message field; once answered, the card disappears. Unanswered questions stay open without timing out and reach the notification bell, your phone or Telegram as soon as you leave the tab.
- Claude chats now use the Claude Agent SDK with **Fork from here** on a reply while keeping later messages in the original chat, live switching of model, effort and permission mode without restarting, and **Plan mode** to review a proposed plan in the chat. Your `claude.ai` connectors stay available in your own chats, MCP forms and sign-in links work in the chat, and you can press **Tab** to accept a suggested next message or **Escape** to dismiss it.
- Codex chats add `/review` for uncommitted changes, branches, commits or custom instructions, a skill picker via `/` and `$`, and direct chat approvals, MCP forms and **Auto** mode explanations. Open **MCP servers** from the chat's **⋮** menu to inspect connections, reload, reconnect, sign in or toggle servers where supported.
- Messages sent while Claude or Antigravity is working join the running turn instead of waiting for it to finish. Clicking **Stop** ends the current reply while leaving Claude's background agents running, delivers any waiting messages right away as the next turn, and offers one-click resend if the stopped message itself went unread or could not be sent again; background commands and subagents appear separately above the message field so you can inspect output, jump to their source or stop a task when supported.
- Scrolling back through long chats loads older pages step by step without jumping your place or holding the whole conversation in memory. Very large chats now get up to five minutes to open, and clicking **Stop** while a chat is starting cancels it cleanly without blocking the tab.
- Attached images in the message field offer **Draw** to mark up a copy without changing the original file. Pasting text strips hidden invisible characters while keeping normal emoji and scripts, and shows how many were removed.
- When you save a key through a masked key card, the card shows where it will be saved and lets you choose whether agents on that computer can use it or keep it protected (reserved system keys stay protected with no switch). You can review and change agent access anytime in **Settings > Secrets**.

### Fixed

- Telegram messages sent to chat tabs were sometimes reported as not delivered even though they arrived, and could be sent a second time after a restart.
- When you choose a mode that asks for permission, Domios now really asks. Before, a second setting could approve requests for you even when your chosen mode said to ask.
- A digit typed in the message field no longer answers an open permission request. Number keys now work only on the request card itself, and secret answers stay in a hidden field out of notifications, logs and history.
- Leaving **Full access** in Claude always takes effect, and if Claude or Codex refuses **Full access**, the chat says so and shows the mode actually running. Model and effort choices typed via `/model` and `/effort` are kept across sleep and restart.
- Putting a tab to sleep refuses while background work is still running and never kills it. Waking a sleeping tab no longer shows a false "connection could not be completed" error, and a message sent right after waking is delivered at once.
- A message refused before sending returns whole to the message field with its attachments and quote, and the notice tells you when the agent is available again instead of sending on its own. Clicking **Retry** on an undelivered message from two open windows sends it once.
- `/clear` starts a fresh conversation cleanly without dropping a message or changing your model, mode or account. You can switch a tab to or from Claude before its first message, and messages sent while switching a tab to another agent now wait until the handoff is accepted so the new agent keeps the earlier conversation.
- Claude usage refreshes after a reply instead of continuing to show a limit that has already reset, and weekly limits for individual models appear separately. Long Claude turns no longer fail after 256 KB of tool output, sub-agents' live streams stay out of the main chat while their final results, errors and questions still appear, retries appear as one calm line, and npm-installed Claude Code works on Windows without failing on an old Node.js version.
- Long idle Claude chats can optionally compact before their prompt cache expires.
- Stopping a running Codex `/review` cancels it cleanly. Codex offers the models your installed CLI reports, shows effort levels and tool actions in plain words, lists secondary usage limits under their own names, and opens older Codex session files; context restores once after compaction, and MCP error text hides keys and personal folder paths.
- Parallel tool calls in Antigravity and OpenCode no longer drop results or fail the batch. Important agent notices appear once as a plain warning row instead of leaving the chat looking stuck, while noisy internal notices stay hidden.
- Background work counts only tasks the agent reports instead of its tool servers or hooks, and shows only work that is still running. Running commands stay shown as running after a reload, commands cut off by **Stop** or a restart are marked interrupted, failed commands show their last lines of output, and streamed reply order is preserved when restoring a session.
- Chat file previews open an agent's own files without waiting on a busy index, show up to 256 media or comparison items in one message, and recover once if a media preview fails to load. Named SVG and glTF previews and source code in folders with words like `password` open cleanly while secret stores and `.env` files stay protected.
- A single unreadable event, failed history read or dropped stream no longer ends a live turn or closes the agent, and a lost turn-end signal recovers automatically. Errors shown in the app no longer display raw technical debug text.
- First-start setup explains what Domios hooks do before adding them, preserves settings saved at the same time, and gives clear next steps if setup fails.
- Updating while another program holds an install file waits briefly for it to release and relaunches the previous version cleanly if the file stays locked. If an installed provider plugin fails to load, Domios falls back to the bundled copy.
- Domios warns beside the selected machine when it is overloaded, and `domios machine-load` checks CPU, memory and disk locally or over mesh.
- The CLI explains when a command may already have run so you can check its result before retrying, and dispatching a task that needs no repository with `--placement shared` no longer requires a Git checkout.
- A key saved through a masked key card could not be used by the agent that asked for it. The card now shows where the key will be saved and turns agent access on by default for ordinary secrets, and you can change it anytime in **Settings > Secrets**.
- Clicking **Stop** right after sending a message—before the first reply appears, in both Claude and Codex—stops the turn reliably instead of failing. Stopped Codex turns now show the interrupted divider both live and when reloading or scrolling back through history. Messages waiting after **Stop** stay visible in order across restarts and clear cleanly on `/clear`, and waiting agent cards show their waiting status until they resume.
- Older delivered messages no longer jump to the bottom of the chat when reopening a tab or scrolling back through history. Messages that are still sending or queued stay at the bottom even when earlier history is trimmed, and sends that settle after an uncertain state move into place immediately.
- Warning notices that arrive while a chat is opening wait until the conversation loads and appear at the right point in the timeline, and repeated warnings for the same ongoing issue appear once instead of stacking up.
- Sending a message from your phone or from another agent no longer restarts Claude and stops its background work. Typing `/compact` while background work is running is refused with an explanation instead of ending that work.
- Uploading an image retries once by itself if the connection dropped while the app was in the background, and waking the app reconnects on the first try. Dropping several files at once keeps readable files without a file extension alongside images instead of skipping them.

### Known issues

- In Codex's sandboxed modes on Windows, commands can fail to start when PowerShell was installed from the Microsoft Store. Domios now shows one notice per session advising you to install PowerShell 7 using Microsoft's MSI installer and restart the tab.
- Claude may skip suggestions on the first turn or when your account is close to its usage limit. Tab accepts a visible suggestion only.

## [1.24.6]

### Fixed

- Claude chats signed in with a Claude subscription work in every tab: Team, project, Worker and scheduled tabs as well as the General Agent. In 1.24.5 they were refused outside the General Agent's tab.
- Tabs that 1.24.5 refused to start continue after the update. Their conversation is kept and a waiting task is sent once.
- A provider you are already signed in to is recognized without opening Settings or restarting Domios. If you are signed out, the tab opens and offers sign-in there.
- Claude usage refreshes after a reply and no longer keeps showing a limit that has already reset. Weekly limits for individual models appear separately.
- You can switch a tab to or from Claude before its first message.

### Known issues

- After switching a tab from Claude to some other agents, wait for the switch to finish before sending a message. A message sent too early can leave the new agent without the earlier conversation.
- If 1.24.5 refused to switch a tab from Codex to Claude, choose **Start new session** in that tab. The earlier messages stay visible, but Claude does not receive them.

## [1.24.5]

### Highlights

- Claude chats now use the Claude Agent SDK. You can answer questions, review tool requests and continue a conversation from a selected reply with **Fork from here**. The original conversation keeps its later messages.
- Open **MCP servers** from the chat's **⋮** menu to check connections and reconnect, enable or disable servers when the session supports those actions.
- The chat shows background commands and subagents separately once each has run for five seconds. Expand a task to inspect its latest output, jump to its source or stop that task when supported. On phones, the controls share the space above the input with delayed messages.
- When Claude suggests a next message, press **Tab** to put it in the input for editing. Press **Escape** to dismiss it.
- The General Agent introduces Teams and apps on first use. You can ask for a walkthrough when you need one.

### Fixed

- The background task list excludes the Claude session process itself. Late updates from a finished Codex command no longer make it appear to be running again.
- Chat preserves the order of streamed replies when restoring a session and shows the last lines of output when a command fails.
- The CLI explains when a command may already have run so you can check its result before retrying. Dispatching a task that needs no repository with `--placement shared` no longer requires a checkout.

### Known issues

- Claude may skip suggestions on the first turn or when your account is close to its usage limit. Tab accepts a visible suggestion only.

## [1.24.4]

### Fixed

- Opening Domios while an update is still installing no longer stops on a "could not start" page: the window waits until the install completes, then continues, or hands over to the newly installed version.
- `domios update install --mesh PEER --json` reports a started installer hand-off as success with one JSON document, instead of exiting with an error and no output while the peer restarts.

### Known issues

- None reported for this version.

## [1.24.3]

### Highlights

- **Updating With `domios update` Alone**: `domios update` and `domios update check` always ask for a fresh answer, locally and on paired machines, and a bare `domios update install` applies the new release natively on DMG, NSIS, MSI, Debian and AppImage installs. Debian installs pick the Debian update feed even when an AppImage environment variable was inherited.
- **Plugin Reinstalls Keep Running Chats**: Reinstalling or reloading a chat plugin no longer cuts a chat turn that is in progress; the turn waits for the install to finish and continues on the new version.
- **Plugin Commands Run on the Machine You Name**: `domios plugin <id> <verb> --mesh PEER` now runs on that peer and names the machine that answered, instead of silently running on the local machine.

### Fixed

- Update hints name `domios identify` instead of a command that does not exist.
- Removing a worktree reached through a Windows short (8.3) path or a linked parent folder now matches the path Git recorded, and orphaned Windows terminal hosts started through a short path are cleaned up.
- Upgrades are no longer counted as a first run in the opt-in usage analytics.

### Known issues

- None reported for this version.

## [1.24.2]

### Highlights

- **macOS Memory Leak Fixed**: Domios on macOS no longer grows memory over long sessions. Every request to the daemon now releases its response, body stream and abort signals as soon as it settles, so the WebKit renderer stops accumulating hundreds of thousands of pinned fetch objects.
- **Responsive Typing Under Load**: Typing stays fluid while agents stream. The composer sizes itself without collapsing the editor on every keystroke, keystrokes no longer re-measure chat insets or force layout outside the chat, and streaming activity indicators stop waking the main thread every frame.
- **Faster Tab Switching**: Switching tabs re-renders only the chat you open instead of every mounted chat, composer and sidebar row; Blueprint cards, the usage capsule and empty composer lists stay still when nothing changed, and chat rows are measured once per layout.
- **Streaming Tool Calls as Append Deltas**: Chat-backend and live-runtime rows that grow are sent as verified appends instead of full rewrites, and edit tool calls show a live edit line from their arguments while they stream.
- **Rich Entity Cards**: When an agent creates a Team, plan, workspace or app, chat shows a live card for it, including entities on paired machines; cards use flat member rows, a shorter roster and plain wording when something is missing, and a closed Team is shown by name in a closed state.
- **Calmer Secure Input Card**: Secret requests appear as an in-theme card in the same style as other chat cards.

### Changed

- Agents spawned from a Team tab join that Team automatically; `--no-team` keeps a spawn outside it. Workers in a second repository can file reports against their own repository's base.
- Teams can be moved together with their bound workspaces, plans and tabs; the Team picker shows a Team field with **Change team** and a **Choose a team** view.
- `domios app run <app> <verb>` calls a running Workspace App's command-line entry directly, and `domios app dock` reports the placement the app actually received.
- Repeated runtime failures collapse into one named card with a count, failure cards carry the provider's real reason (or say that none was given), and a tab that booted successfully no longer shows an old boot failure.
- Linux streams use a WebSocket carrier on WebKitGTK for steadier live output.
- The composer is focused when you switch tabs on desktop, never on touch devices.

### Fixed

- A message you just sent shows "Awaiting confirmation" while delivery is confirmed instead of briefly flashing as unconfirmed.
- Send status recovers after a stream resync, a retried message keeps one bubble while its retry is prepared, and chat tails open quickly regardless of how much unseen history they have.
- Scroll gestures and backfill no longer re-render the chat body; tab header overflow is measured on first resize.
- Stalled interactive prompts are named on the launch-failed card and classified from structured fields only.
- App surfaces reconnect after undocking, inspect cleanup and reload capture are ordered correctly, and hidden app surfaces pause their animation loops.
- Windows scheduled and background consoles run headless instead of opening Terminal windows, and Windows credential recovery is more robust.
- Closing a tab no longer logs an error when its last input reaches an already closed terminal.
- The apps panel attachment chip toggles its panel and announces its state to assistive technology.
- A Neighbors concierge no longer reports "no reply" moments before its answer arrives.
- A Claude Code Neighbors concierge on Windows can send its reply through the PowerShell tool as well as Bash (`provider-claude` 1.14.55).

### Known issues

- None known.

## [1.24.1]

### Highlights

- **Workspace App Isolation & Native WebViews**: Workspace Apps run in isolated per-app origins with host-bound bridges, CSP `frame-ancestors`, navigation guards, and native per-app WebViews on macOS and Linux. Dock zones drop arbitrary max caps, prune closed apps accurately, and surface refused placements clearly.
- **Official-Channel Agent Installs & Store Plugin Updates**: Agents can install verified official-channel plugins and apps without owner consent prompts while preserving consent checks for unverified packages, and Store Plugins adds **Check for updates** and **Update all**.
- **Audio Studio & Video Studio Project Management**: Audio Studio adds inline-confirmed project delete in the switcher and a live Settings **Projects folder** selector matching Video Studio; Video Studio's project row menu floats cleanly above the switcher.
- **Renderer Responsiveness & Memory Stability**: Incremental streaming markdown, compositor-only animations, hidden-layer blur suppression, reduced per-chunk tab re-renders, and mount-cycle leak fixes keep typing, scrolling, and long sessions smooth.
- **Empty Split Pane & Chat-Backend Enhancements**: Empty split panes let you open a new tab or pick a recent tab directly, and chat-backend sessions add image attachments, manual compaction, history paging, and clearer send error details.

### Fixed

- ACP interrupted tool calls settle on thread resume and turn resume, and unscoped running tool rows settle on lifecycle end and restore.
- Provider tool-summary truncation and text cutting handle UTF-8 code points and lone surrogates safely across provider plugins, including `provider-claude` 1.14.54.
- Sidebar General Agent cards reflect the viewed local or remote peer's provider icon, paired machines show their own Jobs and Services, app chips wrap cleanly, selection cues stop blinking, and offline Team member release names both member and machine.
- Typing while an agent works swaps Stop for Send, still-running tool calls echo at the chat tail once output appears below them, and pad-inbox staged images clear their pending chat bubble.
- Agent-opened apps no longer steal user focus, plugin host fetches are scoped cleanly to their owning VM and session, and plugin channel refresh scratch paths stay within Windows `MAX_PATH`.
- Browser CDP coordinate mapping accounts for CSS scaling, tab header overflow handles wrapping and focus loss cleanly, and Neighbors concierge row layout renders reliably.

### Known issues

- Cloud VPS creation surfaces remain hidden behind a default-off feature flag in 1.24.1.

## [1.24.0]

### Highlights

- **Workspace Apps**: Run, build, and share interactive apps inside Domios across General, Team, and tab scopes. Apps support isolated managed backends, live file-watch refresh, restart persistence, ATP team bundling, full sidebar viewing, control, and Store drag-and-drop on observed remote machines over the Mesh, and clear sidebar app rows with home vs borrowed state, visible Stop, scope Remove, and safe drags.
- **Floating Windows & Tear-Off**: Float and magnetically edge-snap both Workspace Apps and tabs inside Domios, tear apps off seamlessly into native frameless OS windows that keep following the cursor while loading, drag detached windows back onto Domios edges or owners, and drag app cards directly from Store Apps onto General, a Team, or an agent.
- **Live Transcript Workspace App**: Live Transcript is now a built-in Workspace App with swipe-up open, a fast deterministic explicit Send path, Concierge Thoughts with clearer error states, local runtime auto-wake, and LARK trigger integration.
- **Rich Media & Documents**: Chat and canvases now render `ds-audio`, `ds-video`, `ds-model3d`, and `ds-compare` blocks with Range streaming, Mesh relay, a Media Inspector, and a unified fullscreen lightbox. The Documents panel adds smart grouping, type filters, and CSV/TSV table views.
- **Redesigned Store & Composer Suggestions**: Browse Apps, Teams, and Plugins in a unified Store with a slide-out detail panel, and accept inline Prompt Suggestions right in the composer.

### Changed

- Drag apps and tabs into split views with resizable dividers. Open boards in one Canvas per scope, and use the simplified new-tab picker.
- Open the built-in Browser in an app frame and sign in to Google from it. Remove apps from General and choose a custom apps folder.
- Embed apps in chat, ask about an area of an app, and use the Canvas floating toolbar.
- Telegram bot tokens use local secrets, with existing tokens migrated automatically. Interrupted turns and model switches appear as markers in chat.
- Long assistant messages auto-collapse cleanly above 1100px, Mermaid diagrams adapt to the active light or dark theme, and single file edits render inline alongside other tool cards.
- Live dictation over the Mesh transcribes on the local host, releasing a hold-to-dictate gesture auto-sends the message, and LARK receiver status updates live from HID telemetry with compact battery badges and 1-click Grant & Connect.
- Closing an empty workspace skips the confirmation dialog, close dialogs use a unified confirmation layout, and the titlebar uses updated coffee (keep awake) and app grid (Store) icons.
- Embedded agent skills are slimmer, moving reference material into on-demand `domios docs` entries (`CLI-GUIDE`, `CHILD-PTY`, `WORKSPACE-APPS`, `CHAT-BLOCKS`).

### Fixed

- Moving the apps folder includes workspace-scoped apps and supports moving them back safely.
- Remote sends retain one message bubble, and chat rows avoid unnecessary re-renders during streaming.
- Arriving chat messages render immediately without needing the jump-to-latest arrow, and opening a remote Team board or task status navigates to that peer's Plan canvas.
- ACP stream reduction runs in linear time for faster stream accounting, and launch credential files clean up deterministically on daemon shutdown.
- Oversized images and large audio attachments fall back cleanly to Agent Pad paths instead of failing inline size limits; PTY image attachment admission uses fast header-only checks with deferred atomic preparation, and chat-backend tabs skip lossy JPEG prep.
- Window header drags shield app iframes from press and recover cleanly across pointer-capture loss; detached app windows stay alive on tray close, preserve backend runtime dependencies on save, and keep revision updates idempotent across restarts.
- Transient `degraded` or `spawn_failed` agent resumes recover automatically within bounded retries.
- Cloud machine ingress recovers expired memberships on reverse-stream reconnect and hydrates cross-device cloud machines from backend usage.

### Known issues

- Cloud VPS creation surfaces remain hidden behind a default-off feature flag in 1.24.0.

## [1.23.4]

### Highlights

- Windows can install the OpenCode CLI on machines without Node.js or npm. Domios also reuses compatible CLI binaries installed by the OpenCode and Claude desktop apps. [#788](https://github.com/domios-dev/domios/issues/788)
- Switch between Canvas and List in the machine panel. The list groups machines by status and lets you review and remove stale entries together.
- Repeated tool calls can appear in a single expandable chat row.

### Fixed

- Live chat keeps messages and tool groups in transcript order when a late update changes a timestamp. Completed routed reports stay rendered while transcript replay catches up.
- Provider setup identifies missing prerequisites and offers an official install route and a re-check.
- Update success requires the replacement client and server to be running the target build. The native window can reattach when the server returns.
- Remote terminal links, selection copy, and OSC 52 clipboard writes work in remote views.
- Browser hit testing handles overlays and associated labels more reliably.
- ACP tool calls retain terminal output after completion, render inline images without truncation corruption, and authorize local previews from reported tool locations.
- Chat-backend tabs with oversized system prompts preserve or recompose their instructions across desk save and restart without omitting the tab.
- Live dictation rotates transcription sessions seamlessly without a 5-minute recording cap and buffers capture stalls while keeping committed text.
- Neighbors receiver takeover preview works on a cold start before local receiver projection is populated, enrolling keys only on explicit confirmation.
- Neighbors receiving listeners rearm automatically after scoped grant changes and refreshes without false key-revocation stops.

### Known issues

- Cloud machine creation is unavailable while the server flag is off. Existing cloud machines still have wake, sleep, and delete controls.

## [1.23.3]

### Highlights

- Long chats scroll smoothly. Dragging the scrollbar, fast flicks, Home and End no longer show blank frames or jumps, End reaches the latest message, and older history loads automatically as you scroll up.
- Manage another machine from the sidebar: create and close workspaces, and close Teams and agents on the machine you are viewing over the mesh.
- OpenCode starts new users on a free model with a fresh model list. When an expired OpenCode Console key breaks the free model, Domios explains how to fix it.
- Agents mention tabs as clickable chips, including tabs on other machines.

### Changed

- A restoring tab shows Restoring in its header subtitle.
- General keeps a separate session for each provider, so switching providers and back resumes the earlier conversation.
- The Background Processes box shows one card per command and collapses its helper processes.
- Task history in Worker briefs is compact and collapsed in chat.
- Chat bubbles follow the theme instead of a machine's mesh color.

### Fixed

- Jumping to the latest message in a long chat no longer crashes the view.
- Browser surfaces and their Chrome pages close with the tab that owns them; startup removes any left behind.
- Mesh commands accept every peer id that Domios prints, reconnect after the mesh is turned off and on, and deliver remote Worker acknowledgements and reports to the Orchestrator that dispatched them.
- Settings changes and CLI updates apply to the remote machine you are viewing.
- Remote chat attachments open and send correctly.
- A General tab restored with a mismatched provider and session accepts messages again.
- Live model switches work on Claude terminal tabs, and the chat snapshot survives switching General to a Claude terminal session.
- Switching General's provider completes its install check without repeating onboarding.
- The Codex CLI version check no longer stays pending. On Windows, CLI version checks wait on process completion instead of polling.
- On Windows, version checks for agent CLIs installed as `.cmd` scripts work again and no longer create a stray `--version` folder. You can delete any `--version` folder left in the Domios install folder.
- OpenCode without its CLI installed shows how to install it and offers a plain terminal.
- Dreams writes complete, verified diaries with links into the Memory graph.
- Cron runs report their real result instead of completing as failed.
- The tab header's Chat/Terminal switch is no longer collapsed.
- Numeric settings keep every step during rapid key presses, use the decimal point regardless of locale, and have accessible names.
- Continue-task text no longer truncates the task name in the composer header.
- Domios uses less CPU with many agent tabs: fewer WebView repaints and refetches, a smaller state payload, and faster plan reads.

### Known issues

- Browser clicks on an element whose role or name changed after the snapshot can target a stale element.
- On a discrete 800px mouse-wheel step, a long chat can flash its top edge for a single frame.

## [1.23.2]

### Highlights

- Applying a look sweeps the new theme across the whole interface. The reveal starts at the Apply button or, for chat commands, at the center of the chat. With reduced motion enabled, the theme fades in.
- The default team's Curator flags outstanding cleanup in each review round.
- Remove another machine from your account in Mesh Inventory or with `domios mesh remove`. If the machine is online, Domios signs it out first.

### Changed

- The tab header's Chat/Terminal switch uses the shared animated, icon-only segmented control.
- When you apply a look to the remote machine you're viewing, the new theme sweeps across the interface immediately. Changes to that machine's look also appear live.

### Fixed

- Mouse Back and Alt+Left no longer unload Domios and return you to the startup page. Thanks to [@zuev93](https://github.com/domios-dev/domios/pull/778) for the original fix.
- The sidebar highlights a single tab while you're viewing another machine. Switching machines selects that machine's last active tab, and returning restores yours.
- Claude background-process chips clear when completion or stop notifications arrive, even while the agent is idle or when one notification covers several processes.
- Claude opens Domios-owned data folders without a trust prompt. The approval applies to the resolved Domios folder.
- The machine switcher shows each machine's state below its name.

### Known issues

- A restored General tab with a mismatched provider and session can refuse incoming messages, including a look proposal forwarded from another machine.

## [1.23.1]

### Highlights

- Memory has a refreshed header and tab controls that adapt to narrow screens. Dreams shows each night's work as a constellation, with a detail view for the run and links into the Memory graph.
- General can propose a look for another machine paired to your account. You choose whether to apply it on that machine and can undo the change from the proposal card.

### Changed

- The Chat/Terminal toggle sits to the left of the tab name. The chat header hides the machine name when the mesh has only one machine.
- The selected sidebar tab no longer shows an accent bar, and the newest dream uses a New label without an accent stripe.
- Dream runs record the nodes they touched, the actions they took, the edges they created, and their current stage. The diary is linked to its run as soon as its draft is created.

### Fixed

- Routed messages stay in a single chat card when they arrive during an agent's turn.
- Restored chat bubbles with image attachments no longer show a large blank gap.
- Text attachments keep their original filenames.
- The queue chip is read-only in tabs where a manager or concierge controls input.
- Nightly REM runs on Windows without Bash or the Unix `date` command. Run timestamps use the host start time, and graph cleanup keeps removed edges from reappearing.
- Browser clicks that change the route within the same page now report completion. Browser actions promptly report blocking dialogs and leave them for the owner to handle. Named Browser profiles survive a restart.
- The Secrets dialog is available again from Settings, and the help points to the restored entry.
- Windows QA tools recognize the named pipe for an owned DEV tab while retaining their instance and caller checks.

### Known issues

- A restored General tab with a mismatched provider and session can refuse incoming messages, including a look proposal forwarded from another machine.

## [1.23.0]

### Highlights

- Appearance Lab "Try it": preview palettes, wallpapers, roundness, shadows, border brightness and text size live on the real app, then Apply or Discard. Every change shows exactly what it will look like, and Undo names the look it returns to.
- Chat wallpapers: a gallery of patterns, colours and fills, your own SVG or image, per-machine looks. Chats have no backdrop by default.
- Ask General for a look: it proposes a themed card with live contrast readings and Apply, and small tweaks ("make the background weaker") apply right away with Undo.
- Appearance changes play a smooth reveal over the real interface, without the text flickering.

### Changed

- Calmer interface: softer shadows, a quieter selected tab, even border brightness, a subtler focused composer, more air between sidebar rows.
- The machine menu shows each machine's live status and uses its peer theme for the entry colour.
- When the selected tab is scrolled out of the sidebar, a small "Name ↓" cue brings it back into view.
- File changes in chat show one row per file with the diff; raw tool data is under View raw.
- Background processes and sub-agents are labelled as such.
- The Updates button hides when everything is up to date.
- Try it opens in a side panel that overlays chat.
- Appearance Lab keeps contrast results near the colour controls and updates previews smoothly while you edit.
- Live agent activity appears in chat, and tool rows stay stable while work settles.
- macOS Login Items associates Domios background services with the app.
- Managed Payments explains when subscription plan changes take effect at renewal.
- Chat has a new top bar with a soft fade, the tab title, role and machine, and a compact Chat/Terminal toggle.
- The machine menu adds Add machine and Open Mesh, with an invitation when no other machines are paired.
- Press Ctrl+C or Cmd+C to copy selected chat messages.
- Queued messages appear in the composer context row.

### Fixed

- Closing a worker tab always works, even while its task is in review.
- A browser pane never shows another browser's page after one closes, and agent browsers close with their agent.
- Claude tabs with recent bound sessions resume automatically after a restart.
- Usage, @mentions, boards and images in a chat viewed from another machine come from that machine.
- Typing into rich web editors (for example X) through the browser tool registers the text.
- Settings Back and Analytics behave predictably; the macOS sidebar no longer jumps on hover.
- Lower server CPU under agent and mesh-viewer load.
- Remote shared tabs close like local tabs. Detach is gone, and only the owner with Full access can close a tab across machines.
- Restart works when a launch stalls.
- Team browser tabs restore without showing a false error.
- Neighbors no longer shows 'Neighbor gateway unavailable' after you toggle Neighborhood while signed out.
- Built-in themes switch from Settings without a contrast error, and light themes adapt the wallpaper for readability.
- The browser toolbar stays clear of the 'Take control' toast.
- New General sessions start on macOS without the 'General session configuration changed' error.
- Notification answers are delivered reliably, and notification history stays bounded.
- Cron runs without an attached session can complete and show the correct final status.

## [1.22.0]

### Highlights

- Live Transcript v2: a floating transcript panel with flowing passages, pause markers and a phone-size bottom sheet. It filters silence hallucinations in English and Russian, and forwards remarks addressed to an agent with a visible receipt.
- A local Concierge for Live Transcript can run on LM Studio or Ollama on this machine, with no hidden agent tabs. You can mark a wrong send and undo it, and those decisions are kept privately for training.

### Fixed

- Chat messages no longer stick or reappear after delivery during a running turn.
- The machine name in the title bar no longer overlaps its icons in narrow windows.
- The built-in browser reports the real screen width, so sites lay out for the actual window.
- Removed the "Try Live Transcript" bubble from the composer microphone; swipe-up lock and the tab menu entry remain.

### Known issues

- Local Concierge needs a running LM Studio or Ollama server; without one, Live Transcript uses the cloud Concierge.

## [1.21.1]

### Fixed

- Updates no longer fail when one tab's saved state exceeds 64 KiB (desk completion error).

## [1.17.3]

### Fixed

- Windows installer failed to run (exit 2) on Windows PowerShell 5.1; fixed.

## [1.17.2]

This update improves startup and session restoration, terminal input, mesh recovery, and update handling.

- Restore working tabs and OpenCode sessions more reliably, with clearer startup progress and fewer loading-state flashes.
- Improve streaming tool cards and terminal/chat continuity.
- Fix mesh admission and recovery. Machines removed from your mesh stop retrying and ask you to sign in again.
- While the plan cannot be verified, Domios keeps you unlocked and shows checking; paid features still require a verified plan.
- Improve updater recovery, platform packaging and signed macOS update archives.
- Include the DECRQSS terminal fix.

### Update notes and known limitations

- Updating from 1.17.1 may require closing tabs or using the installer.
- Adoption with 1.17.x peers stays on legacy links.
- The stray terminal "m" has not yet been attributed to a cause; the DECRQSS fix does not establish that it is resolved.
- The mimo provider key error is upstream.

## [1.17.1]

### Fixed

- Restore Enter submission in Terminal view on Windows and macOS by retaining the xterm input textarea after each Enter; disable inline predictive text on macOS. Fixes rollacode/codeterm-releases#99.
- Added update-restart cleanup regression tests. The main-thread cleanup fix already shipped in 1.17.0; this release adds coverage (Refs rollacode/codeterm-releases#98).

## [Unreleased]

### Added

- **`codeterm bridge migrate --to PEER`** — hot-relocate the active
  Telegram poller (and any future single-poller bridge) from the
  current host to a paired mesh peer without restarting either daemon.
  Orchestrates a six-step flow over `/api/bridge/{state,start,stop,announce}`
  + the existing mesh relay: source preflight → release source →
  enable + claim target via the target's own vault → verify both →
  optional `--announce` sentinel → auto-rollback on any failure.
  Exit codes: `0` success, `1` generic failure (rollback OK), `5`
  preflight (target unreachable / missing peer / no token + no vault),
  `6` usage error (running via `--mesh` is rejected — must run on the
  source machine), `7` split-brain (rollback also failed). Supports
  `--service` (default `telegram`), `--announce`,
  `--announce-chat-id` (default `186809246`), `--no-rollback`,
  `--force`, and `--claim-timeout-ms` (default `10000`). Each daemon
  resolves its own vault — secrets never cross the mesh, matching
  the existing `--mesh PEER mem secret …` local-only contract.
- **REST API: bridge runtime control.** Four new endpoints under
  `/api/bridge/*`:
  - `GET /api/bridge/state` — runtime + config snapshot
    (`active`, `config_enabled`, `token_present`,
    `has_secret_in_vault`, `started_at`, `last_poll_ok`,
    `last_poll_error`, `error_count`, `instance_name`).
    `has_secret_in_vault` uses `SecretStore::has` and never decrypts.
  - `POST /api/bridge/start` — `{service?, ensure_token?, wait_for_lock_ms?}`.
    With `ensure_token: true` the daemon pulls
    `telegram_bot_token` from the local vault when the token file is
    missing (412 if not in vault). Persists
    `integrations.telegram_enabled=true`, then waits for
    `last_poll_ok >= started_at` to confirm the upstream lock was
    claimed. 409 on Telegram conflict (another poller still active).
  - `POST /api/bridge/stop` — `{service?, timeout_ms?}`. Persists
    `telegram_enabled=false` **only after** the supervisor stop
    succeeds, so timeouts don't desync config from runtime.
    408 on timeout, idempotent when already idle.
  - `POST /api/bridge/announce` — `{service?, chat_id, text}`. One-shot
    outbound text via the existing channel; 503 if the bridge isn't
    active locally.
- **`BridgeSupervisor::op_guard()`** (tokio Mutex) serializes start /
  stop / boot-time spawn so concurrent operations on the same daemon
  never race.

### Changed

- **Docs (`docs/API.md`, `docs/MESH.md`, `docs/SKILLS.md`)** updated
  to cover the new REST endpoints and the migration orchestration
  including secret-locality guarantee and exit codes. Codeterm skill
  (`skills/codeterm/SKILL.md` + `references/telegram.md`) gained a
  `bridge migrate` quick-reference.

### Fixed

- **Team bootstrap no longer burns a turn on a readiness ping.** A freshly
  paired Planner read "say you are ready" as "tell the Orchestrator", wrote a
  pad file and sent it across, which forced the Orchestrator to wake, read and
  reply before the user had stated any goal. Both idle wake-up surfaces
  (`prompts/team_bootstrap_starter.md`, `prompts/planner_suffix.md`) now keep
  the acknowledgement inside the agent's own tab and name the counterpart
  message as reserved for a draft, decision, evidence or state change. The
  Planner surface prices every later message the same way, so a bare
  acknowledgement or restatement is not sent at all. Two prompt-surface
  regression tests guard the wake-up and the standing rule.

## [1.17.0] — 2026-10-28

Domios 1.17.0 gives each friend a receiving machine and a concierge whose
access follows the friendship's grants, with clearer conversation status
and controls throughout the app. Changes since v1.16.0:

### Neighbors

- **Choose where each friend is received.** Receive one friend on this
  machine from the sidebar, concierge row or conversation, with explicit
  takeover confirmation. Other friends can keep receiving on their current
  machines. The all-friends control identifies this machine and the number
  of friends affected. Moving receiving away retires that friend's local
  concierge and its delegated access.
- **Concierge access follows the friendship grant.** Scope, memory,
  workspace, file and machine-access permissions govern the concierge and
  its delegated agents. Applying permissions starts a fresh concierge
  session with the new instructions; the friend's conversation remains.
  Restoring an unchanged grant resumes the existing session.
- **General can edit the complete grant.** Partial changes preserve other
  fields, including memory enabled/disabled, allowed memory areas,
  workspace access, files, tab requests, interactive content, machine
  access and folder scope. Memory can be turned off explicitly.
- **Empty messages are refused before sending.** Empty or whitespace-only
  text returns `empty_body` without queueing a submission. File-only
  messages remain supported. Receiver-takeover and non-receiving-machine
  errors explain why the operation was refused.
- **Read receipts reflect actual reading or handling.** A visible incoming
  message or confirmed concierge handling advances the read state after
  delivery acknowledgement is committed. Delivery alone does not mark a
  message read; reconnects preserve newer read status.
- **See and stop concierge work.** Conversations show incoming handling
  status and provide Stop for the friend's active concierge. Replies to an
  owner-stopped request are refused before sending and are not offered as
  retryable submissions.
- **Flag suspicious incoming messages.** Owners and authorized agents can
  flag instructions, requests for private data, malicious links, spam or
  other concerns. Flags stay local and appear with the message; they are
  not sent to the friend or forwarded to bridges.
- **Choose concierge model, effort and speed** from the providers and
  options that support concierge work. The selected model appears below
  the concierge in the sidebar.

### Agents and interface

- **Codex Cloud is available in the new-session picker.** Environment
  discovery refreshes after sign-in and on request, so the picker can
  offer the available Cloud environments and execution modes.
- **The bundled control skill is now named `domios`.** Agent guidance and
  skill mirroring use the new name.
- **Consistent loading states** across the app, including terminal boot,
  with shared activity indicators and a Mesh card that keeps its size
  while loading.
- **Clearer session controls:** readable program names in command lines,
  and improved model and destination pickers. After a connection drops,
  the loaded app stays usable with a quiet reconnect pill while updates
  are paused; initial connection still has a loading state.
- **Mesh discovery improvements** include passive detection of macOS
  system-extension Tailscale and framed LocalAPI response handling.
- **Jobs is easier to navigate.** Import Blueprints from a file or
  repository through a dialog with a drop area; select General, a
  workspace or a Team with the shared destination picker. Jobs show as
  working only while a run executes, and an empty list has a clear empty
  state.

### Upgrade note

- **Upgrade both ends of a Mesh connection to 1.17.0.** The running app's
  version is the peer minimum, so a 1.17.0 installation refuses older
  peers. Official plugins keep their independently managed versions and
  minimum-host requirements; the app version bump does not bump plugins.

## [1.1.14] — 2026-05-05

Patch: stop the periodic console-window flash users were seeing on
Windows every ~15 seconds. Mesh discovery was shelling out to
`tailscale.exe ip -4` to learn its CGNAT IP, and each spawn briefly
attached a fresh `conhost` window before the GUI app got control back.

### Fixed

- **No more console flashing on Windows** — replaced the periodic
  `tailscale.exe` invocation in mesh discovery with a programmatic
  scan of local network interfaces (`if-addrs`) filtering for the
  Tailscale CGNAT range `100.64.0.0/10`. Same result, no subprocess,
  no flicker. The `/api/network` endpoint that exposed the same probe
  now reuses the helper.
- **Audited every other external-binary spawn** for the same
  conhost-flash failure mode and routed each through the existing
  `process_util::no_window_std` / `no_window_tokio` helper:
  `schtasks` (self-update + orchestrator), `reg` (PATH install),
  `where`/`which` (CLI probe), `opencode` (model list), and the
  `codeterm mem run-worker` subprocess.

## [1.1.1] — 2026-04-29

Patch: nightly memory dreamer was being marked Failed in cron history
even though the REM worker spawned successfully and produced
`daily_dream_<date>` mem items each night. Plus per-platform CI
plumbing on the develop branch.

### Fixed

- **Cron status race after explicit `cron complete`** — when an agent
  inside a cron tab called `codeterm cron complete`, the backend
  marked the run Success and closed the tab, but the
  `RunWatcherRegistry` watchdog kept its 30-second idle timer alive.
  After the tab closed there was no more output, the timer tripped,
  and `finish_run` overwrote the Success with Failed. `cron_complete`
  now calls `run_watcher.mark_completed_externally` on the tab's pty
  before `close_tab`, so the watchdog exits cleanly. Confirmed
  against the dreamer's 2026-04-25 → 2026-04-29 run logs.

### Added

- **Per-platform release workflows** — `.github/workflows/release.yml`
  was split into `release-windows.yml`, `release-macos.yml`, and
  `release-linux.yml`. Each builds independently on a tag push and can
  be suppressed via repo Variables `RELEASE_WINDOWS_ENABLED` /
  `RELEASE_MACOS_ENABLED` / `RELEASE_LINUX_ENABLED` (set to `false`).
  Secret rename `TAURI_PRIVATE_KEY` → `TAURI_SIGNING_PRIVATE_KEY`
  matches the actual repo secret.
- **Documentation review pass** — README translations carry
  TRANSLATION-TODO markers for the three sections that drifted from
  English (top-of-features GIFs, per-OS install split, "Canvas Tabls"
  rename). Stale references to deleted plans / endpoints in `docs/`,
  `.claude/agents/`, and prompt files are corrected.
- **Stronger orchestrator suffix** — `prompts/orchestrator_suffix.md`
  now mandates a final `codeterm agent report` call so spawning
  parents see completion immediately instead of polling status.

### Notes

- v1.1.1 ships **Windows-only** assets directly from a local BLACKSTAR
  build. The new per-platform workflows landed but went un-validated
  in CI because Actions free minutes were exhausted; revisit after the
  monthly quota resets. macOS DMGs are still produced manually from
  MacBook per `github-release` skill.

## [1.1.0] — 2026-04-29

The "resilience + features" push. Seven feature branches plus three
cleanup followups landed in `develop` on 2026-04-25; a pty cleanup fix
merged on 2026-04-26 and the wake-up auto-injection on 2026-04-29.
Design rationale for the 04-25 batch lives in the mem decisions chain
(`fact_design_decisions_chain_2026_04_25_codeterm_resilience_featur`).

### Added

- **General Agent wake-up auto-injection** — the L0 identity + L1
  critical-context payload from `codeterm mem wake-up` is now rendered
  directly into the GA system prompt under a new `## Live mem snapshot`
  section, so the agent boots already aware of identity, rules, peers,
  and critical facts without spending a turn on the CLI. Wake-up
  failures fall back to an empty section so GA bootstrap never blocks
  on mem. (4ea3e3f, merged in 4eb6088.)

- **Self-update via `tauri-plugin-updater`** — `codeterm update --check`,
  `--apply`, `--channel <stable|rc|nightly>`. Manifests are signed with
  ed25519 (public key embedded in `tauri.conf.json`). Auto-install runs
  the 9-step graceful shutdown (mem WAL checkpoint, supervisor stop,
  signed binary swap) and tabs auto-resume after restart. CI release
  workflow ships Win + macOS Intel + macOS ARM signed assets +
  channel-aware manifests. (Phases 1–4: 9215040, f1dfc7f, 5a6658b,
  fe8e738; merged in 540d42e.) See
  [`docs/contributing/auto-update-testing.md`](docs/contributing/auto-update-testing.md)
  and [`docs/plans/auto-update.md`](docs/plans/auto-update.md).

- **Agent restart CLI / API** — `codeterm agent restart --tab ID
  [--force] [--grace-secs N]` and `POST /api/tabs/{id}/agent/restart`.
  Reuses the existing `/exit` + auto-resume tab lifecycle (no new
  restart logic). Returns `202` with `session_was_stale` to signal
  whether the recorded session id was still valid; `429` rate-limits
  per-tab to avoid restart loops. (f7e130a, merged in d9577d8.)

- **Voice transcription in the Telegram bridge** — when
  `[integrations.voice_transcribe] enabled = true`, the bridge POSTs
  audio attachments to a local Whisper daemon (`daemon_url`, default
  `http://127.0.0.1:7891`) and substitutes the returned text inline
  before the message reaches any agent PTY. Covers Claude, Codex, and
  future agents with one upstream change instead of per-client hooks.
  (f994f48, merged in 6f99c38.) See
  [`docs/contributing/voice-transcription-testing.md`](docs/contributing/voice-transcription-testing.md).

- **Telegram HTML sanitizer** (`src-tauri/src/bridge/sanitize.rs`) —
  whitelists Bot-API HTML tags (`<b>`/`<strong>`, `<i>`/`<em>`, `<u>`,
  `<s>`, `<code>`, `<pre>`, `<a>`, `<tg-spoiler>`, `<blockquote>` and
  synonyms) and HTML-escapes everything else, including stray
  `<word>` substrings (e.g. `<date>` placeholders) that previously
  broke Telegram's parser. Long messages are split tag-aware so a
  `<code>` block can't be cut mid-tag. The General Agent prompt was
  updated to document the new whitelist. (f644a06, merged in 6b5a5ee.)

- **Mem subprocess supervisor with circuit breaker** — dreaming and
  librarian extraction now run as child processes of the daemon, gated
  by a circuit breaker (3 failures in 60s opens the circuit, manual
  reset). Worker death no longer takes the API down. Routed via
  `codeterm mem run-worker`. (0c94077, 4e29b75, eaa414e, merged in
  400778e.) See [`docs/RESILIENCE.md`](docs/RESILIENCE.md).

- **Mem heavy-ops semaphore + 503 timeout** — bounded concurrency on
  the heavy mem path; API connection-acquisition returns `503` after
  a short timeout instead of blocking indefinitely. Plus per-batch
  lock release in dreaming so API requests always win contention.
  (b54d5c8, 8a2d003, f67cf85; merged in 400778e.)

- **`codeterm agent reports` listing fix** — the parent-side reports
  CLI now correctly resolves the read-key against the writer's key
  (extracted as the free fn `resolve_report_target` with regression
  tests). Added `--limit N` and reverse-output ordering. (a5fe019,
  merged in 5505465.)

### Fixed

- **PTY child process termination on `PtyManager::kill`** — closing a
  tab now explicitly kills the child process instead of relying on
  shell-side cleanup, fixing leaked subprocesses when the user closed
  a tab mid-command. (be0d045, merged in 8227b5e.)

### Changed

- **`resolve_cli_path` resolution chain** — 5 steps:
  `CODETERM_CLI_PATH` env override → `data_dir/bin/codeterm` →
  `current_exe`-as-CLI → sibling lookup of `current_exe` → `PATH`.
  Replaces the 2-step heuristic that broke on Tauri MSI installs and
  macOS `.app` bundles. (24bd8a8.)

- **General Agent prompt** (`src-tauri/prompts/general_agent.md`) —
  new sections for self-update, agent restart, and voice transcription;
  Telegram-formatting section now documents the sanitizer.

### Internal cleanup

- Dropped dead in-process dreaming/librarian wrappers, gated the
  remaining helpers as `#[cfg(test)]` (5d3ca26).
- Annotated dreaming async test fixtures + the CLI SQL mirror so the
  sync/async split is visible at the call site (f1ea1f9).
- Test verifying in-process vs subprocess `history_log` parity
  (5d53208) — closes the cleanup followup #4 from the resilience plan.

### Documentation

- `docs/API.md` revision 30 → 31: documented agent restart endpoint
  + body, expanded the Updates section with channel endpoints +
  auto-install + manifest_url override semantics, and reorganised the
  cron paragraphs that had drifted under the wrong header.
- New contributor playbooks: `docs/contributing/voice-transcription-testing.md`,
  `docs/contributing/agent-restart-testing.md`,
  `docs/contributing/auto-update-testing.md`,
  `docs/contributing/auto-update-signing.md`.
- `docs/plans/auto-update.md` flagged as **shipped 2026-04-25**.
- README mirrored to all translation locales (auto-translated drafts)
  with the new agent restart, bridges, voice transcription,
  self-update, and supervisor sections. (1fb2bab, 12ea9a1.)
