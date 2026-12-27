/** Default deployment and machine fixtures for tests. */
import type { Volatile } from '@deepseek-ai/cordis'
import type { Deployment, FeishuBot, Machine } from '../../src/deployment.ts'

/** Mutable Volatile reference for simulating live configuration updates. */
export const reference = <T>(value: T): Volatile<T> & { set(next: T): void } => {
  let current = value
  return {
    get: () => current as never,
    set: (next) => {
      current = next
    },
  }
}
export const testMachine = (overrides: Partial<Machine> = {}): Machine => ({
  enableFeishu: true,
  workerPermissionMode: 'legacy',
  stateDir: '/tmp/dsh-superagent-test',
  localCodexProjectRoot: reference('/tmp/dsh-superagent-projects'),
  localCodexIdleMs: reference(300_000),
  localClaudeUseUserConnection: reference(false),
  localClaudeModel: reference(undefined),
  promptMaxChars: reference(100000),
  admissionContextMaxPages: reference(10),
  admissionContextTimeoutMs: reference(15000),
  ...overrides,
})
const DEFAULT_FEISHU: FeishuBot = { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Widgets Bot' }
type DeploymentOverrides = Omit<Partial<Deployment>, 'feishu'> & { feishu?: FeishuBot | null }

export const testDeployment = ({ feishu = { ...DEFAULT_FEISHU }, ...overrides }: DeploymentOverrides = {}): Deployment => ({
  ...testMachine(),
  repository: 'acme/widgets',
  github: { cli: '/bin/false', login: 'agent-bot', noreply: '7+agent-bot@users.noreply.github.com' },
  ...feishu === null ? {} : { feishu },
  ...overrides,
})
