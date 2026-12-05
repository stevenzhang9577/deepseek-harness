# Superagent setup

1. Follow [Deployment](docs/006-deployment.md) to install the bundle in a Desktop or Web profile.
2. As the Host owner, choose **Superagent** in the sidebar to open the [local chat and tasks](docs/005-panel.md#local-chat). Local work needs a DSH model connection for chat and an installed CLI for any selected native agent.
3. To enable repository work, open **Repository automation**. Configure GitHub and its agent account under **Sources**. If the profile enables Feishu, configure it there too.
4. In **Policy**, allow the people who can request work. In **Execution**, select a model and a per-ticket workspace command. Review **Prompts** for repository-specific delivery instructions.
5. Check **Overview** for remaining setup requirements. See [Governed execution](docs/governed-execution.md) to configure reviewed pull request merges.
