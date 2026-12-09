---
kind: upgrade-guide
description: "Workspace storage writes version 3 when it saves Workspace changes."
---

# Workspace directory settings

English | [中文](guide.zh.md)

## Change

Workspace storage writes version 3 and reads version 2. New settings are saved in the existing Workspace store. Session logs keep their original format and working directories.

## Migration

1. If you plan to return to an earlier release, shut down DSH and back up its configured Workspace storage before upgrading.
2. Update DSH and open the Workspace list. Existing records appear with their original primary directory and Session membership. Open **Edit workspace** to manage folders.
3. To return to the earlier release after saving any Workspace changes, close DSH and restore the Workspace store from the pre-upgrade backup. The earlier reader refuses a store stamped version 3.
