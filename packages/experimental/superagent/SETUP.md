# Superagent setup

1. Use [Deployment](docs/006-deployment.md) to create a dedicated Web profile, install the bundle, and set an absolute state directory.
2. Open that profile's local Web UI as the Host owner. In **Superagent → Sources**, configure the managed GitHub repository and its agent account. Configure Feishu there if the profile enables it.
3. In **Policy**, allow the people who can request work. In **Execution**, select a model and a per-ticket checkout command. Review **Prompts** for repository-specific delivery instructions.
4. Check **Overview** for any setup requirement. Use [Governed execution](docs/governed-execution.md) if the repository uses exact-head review and managed merging.
