---
kind: upgrade-guide
description: "Superagent refuses shell calls from older managed Sessions whose presets lack its Git and command environment."
---

# Use Superagent presets for managed shell calls

English | [中文](guide.zh.md)

## Change

Superagent supplies its Git environment through the managed Session presets. Previously, it set that environment for the entire Host process. Older Sessions created with the Standard preset can still be opened for review. Superagent refuses their shell calls to prevent them from using the Host's account.

## Migration

1. Keep the Superagent bundle enabled when opening its existing Sessions.
2. For ongoing work, use a Session created under the current managed presets. If the original installation's main Session is locked to Standard, create a separate [Superagent installation](../../../../packages/experimental/superagent/docs/006-deployment.md) with its own `stateDir`. Keep the original state and Sessions for review.
3. In the active installation, open **Superagent** and check that its main Session shows the Superagent router preset.
