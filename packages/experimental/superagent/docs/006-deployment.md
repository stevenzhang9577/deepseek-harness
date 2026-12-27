# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **DeepSeek Harness Desktop or a dedicated Web profile.** Desktop starts Superagent with the application and opens its panel in the same window. For browser access, create a named profile from the Web template and serve its panel on `127.0.0.1`.
- **Optional repository automation.** The worker comments, pushes branches and opens pull requests through a GitHub CLI signed in as a dedicated agent account. A Feishu bot can also receive work requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors, `dsh-superagent-router` for the main Session, and `dsh-superagent-assistant` for delegated work. Keep these presets enabled for Superagent to create and resume Sessions. Choose a personal preset when starting an unrelated Session.

Opening a blank managed Session can select the profile's default preset. dsh-superagent restores the Session's managed preset before its first turn.

The managed presets supply the agent's Git and command environment. A Session that already ran under an older preset without that environment can still be opened for review. Superagent refuses shell calls in that Session.

By default, the worker runs with DSH's workspace-write permissions and the router uses read-only permissions. Deploy under a dedicated OS account containing only agent credentials. DSH's workspace-write mode still permits host reads and can permit network access. Use a separate VM or container when the repository or its requests are untrusted. The `legacy` mode provides the prototype's unrestricted shell for deliberate migration.

## Prerequisites

- For local work, use a current DSH build on a POSIX host. Configure a DSH model for chat and DSH tasks. Install and authenticate the CLI for each external agent you use. Antigravity requires `agy acp`. Install Git to attach a project diff.
- For GitHub automation, use Git 2.32 or later, GitHub CLI (`gh`) 2.48 or later, and a repository on github.com. Configure a prepare command that gives each ticket its own workspace. Install `git-lfs` if the repository uses Git LFS.
- For Feishu requests, use `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot. Source CLI fields point to the corresponding `gh` or `lark-cli` wrapper.
- Eval and Execution use the profile's default DSH model unless their settings specify another.

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

### Desktop

Quit the initialized Desktop app. From the root of a built DSH checkout, run its bundled `dsh` command.

```sh
dsh plugin --profile desktop add "link:$PWD/packages/experimental/superagent"
```

Reopen Desktop and choose **Superagent** in the sidebar to [view progress and continue local work](005-panel.md#workbench). Open **Repository automation** and use **Settings** to configure repository sources and execution.

### Web

From the root of a built DSH checkout, create the named profile and add the local bundle.

```sh
pnpm dsh --profile superagent --from-default-profile web --dump-config
pnpm dsh plugin --profile superagent add "link:$PWD/packages/experimental/superagent"
```

`--from-default-profile` replaces the named profile. Use it only when you intend to create or replace that profile.

## Machine configuration

For Web, merge [the example patch](../examples/profile.cordis.patch.yml) into the profile's `cordis.patch.yml`. Set an absolute `stateDir` and bind the listener to `127.0.0.1` on an available port. For Desktop, add a `dsh-superagent` row to the Desktop profile patch if you need to override the defaults below.

| Key | Default | Meaning |
| --- | --- | --- |
| `stateDir` | `superagent/` in the Desktop profile directory. Required for Web | Absolute directory for the database, runtime lock, worker shims, agent Git configuration, and default ticket directories |
| `enableFeishu` | `false` | Mount the optional Feishu source. Configure the bot in the panel after enabling it |
| `analysisCodexCli` | Codex on `PATH` or the macOS Homebrew path | Absolute path to the installed Codex executable for history and local turns |
| `localCodexSocket` | Unset | Unix socket of the owner-controlled Codex App Server for managed threads and shared live control |
| `localAgyCli` | `agy` on PATH or in `~/.local/bin` | Antigravity CLI with `agy acp` support. Sign in with `agy acp --login` and complete any account verification requested by Antigravity. |
| `localClaudeCli` | Claude on `PATH` or the macOS Homebrew path | Absolute path to the installed Claude Code executable for local tasks |
| `localClaudeUseUserConnection` | `false` | Pass the local user's configured Claude Code endpoint and authentication environment to the Claude Code child process. Superagent continues to isolate settings sources, hooks, and tools. |
| `localClaudeModel` | Unset | Explicit model for local Claude Code tasks. Use a model supported by the selected Claude endpoint. |
| `workerPermissionMode` | `workspace-write` | Worker filesystem permission mode. The legacy option restores unrestricted shell access |
| `governedMergeReviewers` | `[]` | GitHub users whose independent approval can authorize an exact-head merge. See Governed execution from the package README |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | From the schema | Limits for saved prompts and thread context read during assessment |

Machine limits support live updates. Apply state directory, source selection, or reviewer changes through the profile configuration. An invalid configuration prevents startup and appears in the DSH log.

Use a separate `stateDir` for each GitHub repository. Saved threads and polling cursors use issue numbers, which can recur across repositories. Older queued replies without a URL also lack a repository identifier.

Local chat uses the profile's DSH model. Native tasks use the local CLI's account. GitHub setup applies to repository automation. For direct control of a running Codex turn, the configured socket must lead to the App Server process that owns the selected turn.

On macOS, use the Codex desktop app and Superagent on the same App Server if new threads should appear in an already open sidebar. The Desktop profile keeps folder registration and trust prompts when `localCodexSocket` points to the standard `~/.codex/app-server-control/app-server-control.sock` in the default Codex home. Set the field to its absolute path and restart DSH.

The desktop build tested here (`26.1201.41126`) accepts an explicit Unix WebSocket URL at launch. Start the daemon with the desktop app's bundled CLI and, after fully quitting Codex, open it with that URL. This keeps the endpoint on the user's Unix socket.

```sh
/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex app-server daemon start
open --env "CODEX_APP_SERVER_WS_URL=ws+unix://localhost${HOME}/.codex/app-server-control/app-server-control.sock:/rpc" -b com.openai.codex
```

The launch option applies to the new app process. To use the same backend on a later cold start, rerun these commands. A normal Finder launch can use a separate App Server. The tested desktop build disables its account workspace switching service while the explicit App Server URL is set.

## Start and stop

Open or quit Desktop to start or stop its Superagent runtime. In a Web installation, run:

```sh
pnpm dsh --profile superagent
```

For Web, open the local URL printed by DSH and sign in as the Host owner. Choose **Superagent** to review sessions or open repository automation. Restarting Desktop or the Web profile recovers pending repository work from its state directory.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git clone --no-local "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "$DSH_SUPERAGENT_DIR" &&
   git -C "$DSH_SUPERAGENT_DIR" fetch --no-tags origin "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}" &&
   git -C "$DSH_SUPERAGENT_DIR" switch -c "agent/$DSH_SUPERAGENT_NAME" FETCH_HEAD
   ```

   A full clone keeps Git metadata inside the writable directory. List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and any additional review required by the team.

### Management API

The panel uses a local HTTP API under `/orchestrator/api/`. Requests require a DSH Host owner credential, the `x-orchestrator-request: 1` header, and a loopback host matching the Web listener port. A supplied `Origin` must match the loopback origin.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

The panel uses these management routes. [The API type](../src/app/api.ts) describes their request and response data.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

Managed Session shells and ticket preparation commands receive these overrides. The Host and personal Sessions keep their own environment.

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Build the updated DSH checkout, with the Superagent package included.
4. Reopen Desktop or restart the Web profile and inspect the Superagent overview.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Use the package built with the running DSH checkout |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
