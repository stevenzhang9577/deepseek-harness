# Governed execution

Superagent's existing Ticket, Mandate, Assignment and SQLite queue own work and delivery. The governed merge workflow adds a receipt for a single GitHub action. It uses the existing GitHub bot connection, queue and ticket page.

## Run locally

Follow [Deployment](006-deployment.md) to add the bundle to a dedicated Web profile. The [merge service tests](../tests/governed-merge.spec.ts) simulate the GitHub requests and check recovery after interruption.

The profile defaults to workspace-write workers and a read-only router. Keep each managed checkout's Git metadata in its own directory. A full clone does that. A linked Git worktree can require write access outside the ticket directory. Run the service under a dedicated account, and use an isolated VM or container for untrusted code.

Set up GitHub protection on the destination branch, including required status checks and stale-review dismissal. Give the agent account ordinary contributor privileges without repository rule bypass. The bundle's merge path checks a configured, independent reviewer. GitHub itself enforces branch rules, CI and permission to merge, including for writes made through the agent's repository credentials. Keep any personal or privileged CLI away from the worker account.

By default a human merges in GitHub. To enable governed merges, add trusted GitHub reviewer logins to `governedMergeReviewers` in the local profile patch, then restart the dedicated DSH profile.

```yaml
- id: dsh-superagent
  config:
    enableFeishu: false
    stateDir: /absolute/path/to/superagent-state
    workerPermissionMode: workspace-write
    governedMergeReviewers:
      - maintainer-login
```

## From PR to receipt

1. The DSH worker opens a PR on the ticket branch and binds it with `orchestrator_report`. It reports ready after validation and calls `orchestrator_request_merge`.
2. The proposal records the repository, ticket, PR number and exact head commit. A maintainer reviews that commit in GitHub. The ticket page displays the proposal while the worker can go idle.
3. The existing durable queue checks the current head, the independent review and the ticket's current authority. It writes the intent before doing the GitHub merge, using the head SHA as GitHub's conditional merge parameter.
4. A completed merge leaves a durable receipt. An interrupted write is reconciled by reading GitHub. If GitHub cannot confirm that exact head was merged, the receipt stays uncertain and the original request is held for human verification. **Check GitHub** on the ticket rechecks the receipt without submitting another merge. A changed head needs its own proposal and review.
5. The existing GitHub Source observes the merge and handles normal ticket completion and delivery to the source conversation.

The local panel displays GitHub review and execution facts. Approval takes place in GitHub. This workflow covers merging ticket-owned PRs. Arbitrary commands, pushing branches and creating PRs still use the configured checkout and agent account. Separate OS credentials and repository protections define that wider trust boundary.
