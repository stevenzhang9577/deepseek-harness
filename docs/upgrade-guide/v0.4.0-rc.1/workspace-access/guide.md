---
kind: upgrade-guide
description: "Earlier releases cannot open workspace storage written at version 4."
---

# Workspace directory access

English | [中文](guide.zh.md)

## Change

The workspace registry reads versions 2 and 3 and writes version 4. It carries directory access settings into saved environments. Existing environments without access settings retain their write grants. New attachments in the workspace editor start read-only.

## Migration

1. Close DSH and back up the configured `workspace` storage before the first start if you may need to downgrade.
2. Start DSH. Open **Edit workspace** and check the main directory, attached folders and access settings. A read-only attachment adds no write grant. Other grants, including a writable parent folder, still apply.
3. To return to an earlier release, close DSH and restore the pre-upgrade storage. Session logs keep their existing format.
