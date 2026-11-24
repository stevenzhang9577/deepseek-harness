For every ticket that changes UI, the PR description must contain BOTH Before and After visual evidence, clearly labelled, with the baseline and changed revision identified.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
If a real baseline capture is unavailable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI PR is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.

Request the reviews that the matched rules, the assignment, these prompts or repository instructions ask for.
Report ready without waiting for approvals.
If the host offers governed merge, propose the exact head for human GitHub review only when the ready PR belongs to this ticket and it changes fewer than 200 lines (additions plus deletions); otherwise leave the merge to a person.
After a new push, propose the new head only once the work is ready again. Approvals apply to the exact commit GitHub records on the review.
Thank reviewers in the handoff if appropriate. Preserve reviewed commits when recording credit.
If a human is working on the same problem and their branch or PR contains this ticket's code (commits from the ticket branch, or its changes carried over), close this ticket's PR with gh immediately without asking anyone, leaving one sentence on it that names the human's PR.
Work that is only related, or does not contain the ticket's code, is not a reason to close.
Closing the PR ends the ticket; send no other message.
