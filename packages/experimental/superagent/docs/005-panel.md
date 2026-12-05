# 005 Panel

Open **Superagent** in the DeepSeek Harness sidebar to see your task progress. **Local chat** opens the supervisor conversation. **Session analysis** opens history review. **Repository automation** opens the workflow for [authorized repository work](001-domain.md).

## Workbench

Choose a project or select a task under **Needs your attention**, **In progress**, **Continue later**, or **Recently updated**. Select a row to see its latest recorded updates. On narrow screens, **Back to task list** returns to your selection. The board reads Codex, Claude Code and Antigravity CLI histories independently. Current tasks and Session archive share the same board. The detail heading shows the current goal in two lines and expands to the full text. Drafts open directly into instruction review, and pending decisions appear above progress. A shared Codex App Server can also report that a turn is running or waiting for the owner.

The selected task’s actions appear above **Recent progress**. Answer a question, decide on an approval, or use **Add instruction** when the running task accepts input. **Join current turn** sends to the displayed turn on a shared Codex server with its current permissions. **Continue original session** starts the next turn in a saved Codex, Claude Code or Antigravity conversation after you confirm the original client has exited. The workbench keeps instruction drafts by recipient, including the specific shared turn.

For a live Claude Code background session, **Attach in Terminal** opens `claude attach` in Terminal on the Mac running DSH. The workbench checks the native session ID, project, background ID, process ID and start time again when you click. The terminal receives no task prompt. A foreground Claude session stays with its original client. Use **Hand off to another agent** to edit the notes and choose permissions for a new destination session.

Choose **Set up auto-archive** and enter the number of idle days. This rule starts disabled. While the workbench is open, it files eligible sessions based on their last recorded activity. Opening the workbench or reading a row preserves that timestamp. Running tasks, pending decisions, saved sessions and Codex sessions marked for protection stay visible. Search **Session archive** and choose **Restore to workbench** to keep a conversation under **Continue later**. New activity in a locally filed conversation brings it back to the workbench. Filing changes only the workbench.

## Local chat

The chat uses your DSH model. Ask where earlier work stopped, or ask Superagent to prepare a task. A draft identifies the agent, project, access and prompt. Review it and select **Send task** to start execution. **New task** opens the same choices when you already know the instructions. Local work uses the selected project and does not require GitHub setup.

A task stays under the question that created it. Edit the instructions in its review dialog. When another task is running in the same project, choose a compatible turn to receive the instructions or start a separate session in that folder. The separate option does not resume the original; concurrent project writes are refused. A request with a Git diff, an incompatible permission mode or an unrelated native session cannot be appended. The task list puts approvals, unsent drafts, failures and uncertain outcomes first. Expand a task to read its appended instructions, full prompt, path and output.

**Hand off to another agent** prepares editable notes from the original session's goal, tool evidence, file references and last update. Choose a different agent and review the project and permissions; DSH, Codex and Claude Code default to read-only. Antigravity uses its native permission rules and terminal sandbox. Its result and observed file deliveries appear with the originating task. **Return result to original session** lets you review a message before sending it back to the native conversation. Handing off does not interrupt the source or copy its permissions.

Choose **Resume a session** for Codex, Claude Code or Antigravity and select the original session. Use **Confirm the original client has closed** after it exits. The task displays the original ID and uses it to resume. **Include current Git diff** attaches up to 32 KiB of tracked changes against `HEAD` in the selected folder.

To open a saved Codex task in the Codex desktop app on macOS, copy the native session ID from the task and run `open "codex://threads/<session-id>"` with that ID. Use the session ID, not the Superagent task ID. A new, unnamed Codex thread takes the task title or, if none was supplied, up to 72 characters from the first line of the instructions. If Codex rejects the name, the task still runs and its ID still opens it. An older unnamed thread may appear under its first prompt in the project history. Continuing a thread does not rename it.

Use **Send directly** to send a message to the selected running task. **Stop execution** interrupts that turn. Review native command or file approval requests beside the task and decide once. DSH tasks open in the normal DSH Session for native approval prompts. A task with an unknown outcome keeps its status and any available native ID for inspection.

When a compatible shared Codex App Server is configured, choose **Join an active turn on the shared server** to send to the original running turn. That path keeps the server's current permissions. **Return control** disconnects Superagent and leaves the shared turn running.

To stop a Claude Code background process and run a new turn from local chat, explicitly choose **Stop the Claude background session and continue**. Superagent verifies the process has closed before sending the task under the original session ID. If it cannot confirm the process stopped, check the original session.

## Session analysis

Choose DSH, Codex, Claude Code, or Antigravity and filter recent sessions by project, date, or title. **Read** opens bounded text and tool records in the panel. Start from the sidebar or choose **Analyze with Superagent** from a DSH session row or its conversation menu. You can compare up to six sessions across sources in one report.

DSH uses the current Host session query service. Codex uses the installed local App Server and includes available archived history. Set `analysisCodexCli` in the plugin's profile configuration to select a different executable. Claude Code uses the Agent SDK's local history reader. Antigravity reads the CLI profile through ACP session list and load. History coverage depends on the records each source exposes and preserves.

Choose a model connected in DSH and optionally ask a question. **Preview model input** shows the text to review, including any truncation. Disable tool calls and results to restrict the preview to conversation text and turn status. **Confirm and analyze** sends the fixed excerpts and question to the selected model. The request omits attachment bytes, reasoning, system instructions from the original sessions, and tool arguments. Text can still contain local paths or secrets that appeared in a conversation or tool output.

Completed reports and their citations are saved in the profile's Superagent database. Open an evidence reference to see the cited excerpt and its source position. For DSH, **Open original DSH session** returns to the conversation. **Use in a new session draft** stages the suggestion in the DSH composer for review. Starting analysis needs no configured repository.

## Repository automation

### Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, current executor capacity and queue, and activity counts for the last 24 hours. Links open the relevant detail or filtered list |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
