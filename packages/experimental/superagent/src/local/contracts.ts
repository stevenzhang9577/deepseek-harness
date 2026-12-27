/** Owner workbench requests and the state shown alongside its conversation. */
import { z } from 'zod'
import { analysisSources, externalSourceSchema, sessionRefSchema, type AnalysisSession, type AnalysisSessionRef } from '../analysis/contracts.ts'

/** Length of a single prompt entered or reviewed in the local workbench. */
export const LOCAL_PROMPT_LIMIT = 12_000
/** Maximum length of an explicit task title. Older receipts can hold a full prompt here. */
export const LOCAL_TITLE_LIMIT = 100
/** Validates a human or draft task prompt. */
export const localPrompt = z.string().trim().min(1).max(LOCAL_PROMPT_LIMIT)
const folder = z.string().max(4096).regex(/^\/[^\0\r\n]*$/u)
const access = z.enum(['read-only', 'workspace-write', 'agy-native']).describe('Antigravity requires agy-native. Other agents use read-only or workspace-write.')

const projectChoice = z.union([
  z.object({ id: z.string().min(1).max(200), root: folder.optional().describe('Selected root when the project has several folders.') }).strict(),
  z.object({ name: z.string().trim().min(1).max(100), directory: folder.optional().describe('Existing folder explicitly identified by the owner. Omit to create a folder for the project.') }).strict(),
])
/** Selection from the native project catalog or the name of a new project. */
export type ManagedProjectChoice = z.infer<typeof projectChoice>
/** One independently tracked Codex assignment in the owner's batch. */
export const managedCodexItemSchema = z.object({
  project: projectChoice, title: z.string().trim().min(1).max(LOCAL_TITLE_LIMIT),
  prompt: localPrompt, access: z.enum(['read-only', 'workspace-write']),
}).strict()
/** Validated project, work request and access mode for one dispatch. */
export type ManagedCodexItem = z.infer<typeof managedCodexItemSchema>
/** An instruction, native question answer, or one progress check for an exact managed receipt. */
export const managedCodexReplySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), taskId: z.uuid(), text: localPrompt }).strict(),
  z.object({ kind: z.literal('answer'), taskId: z.uuid(), requestId: z.uuid(), replies: z.record(z.string().min(1).max(128), localPrompt) }).strict(),
  z.object({ kind: z.literal('nudge'), taskId: z.uuid() }).strict(),
])
/** Validated follow-up addressed to a managed task. */
export type ManagedCodexReply = z.infer<typeof managedCodexReplySchema>

/** Targets select either a project for new work or an exact native session for continuation. */
export const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new'), source: z.enum(analysisSources), cwd: folder, access }).strict(),
  z.object({ kind: z.literal('resume'), source: externalSourceSchema, id: z.uuid(), access }).strict(),
]).refine(target => (target.source === 'agy') === (target.access === 'agy-native'), 'Select the access mode supported by the target agent.')
/** A local task's user-reviewed target and permission mode. */
export type LocalTarget = z.infer<typeof targetSchema>
/** Validates a task the supervisor proposes for its owner to review. */
export const draftSchema = z.object({
  target: targetSchema,
  prompt: localPrompt,
  title: z.string().trim().min(1).max(LOCAL_TITLE_LIMIT).optional(),
  includeDiff: z.boolean().optional(),
}).strict()
/** A task draft, before the owner authorizes dispatch. */
export type LocalDraft = z.infer<typeof draftSchema>

/** The owner's choice when a native history entry may also have a live writer. */
export const handoffSchema = z.enum(['closed', 'shared', 'claude-background'])
/** Owner authorization to resume a closed session, join a shared turn, or stop a Claude background process and resume. */
export type LocalHandoff = z.infer<typeof handoffSchema>
/** Owner request initiating a local task without a supervisor draft. */
export const startSchema = draftSchema.extend({
  id: z.uuid(),
  handoff: handoffSchema.optional(),
  expectedTurnId: z.string().min(1).max(128).optional(),
  transfer: z.object({ from: sessionRefSchema, parentId: z.uuid().optional() }).strict().optional(),
})
/** Idempotent start request for the local workbench. */
export type LocalStart = z.infer<typeof startSchema>

/** Failures that can be shown without displaying internal CLI output. */
export const localFailures = [
  'busy', 'notFound', 'badDirectory', 'nativeUnavailable', 'agyLogin', 'claudeConnection', 'sessionUnavailable', 'handoffRequired',
  'sharedUnavailable', 'handoffUnconfirmed', 'terminalUnavailable', 'terminalOpenFailed', 'staleTurn', 'approvalGone', 'requestConflict', 'limitReached', 'sendUnknown', 'notSubmitted', 'diffUnavailable',
  'managedDisabled', 'projectUnavailable', 'projectAmbiguous', 'desktopProjectPending', 'codexOpenFailed',
] as const
/** Localization discriminator for an owner-facing local workbench failure. */
export type LocalFailure = typeof localFailures[number]

/** Source of truth for a local dispatch and its outcome. Session metadata, reply text, and failure reason are independently optional. */
export interface LocalTask extends LocalDraft {
  /** Native project membership, and the prior receipt if the owner continued its thread. */
  readonly managed?: { readonly projectId: string; readonly projectName: string; readonly parentId?: string; readonly automatic?: true }
  readonly expectedTurnId?: string
  readonly activityAt?: number
  readonly responseAt?: number
  readonly progress?: readonly TaskProgress[]
  readonly separateFrom?: AnalysisSessionRef
  readonly transfer?: { readonly from: AnalysisSessionRef; readonly parentId?: string | undefined }
  readonly forwardedTo?: string
  readonly artifacts?: readonly string[]
  readonly sharedAccess?: true
  readonly id: string
  readonly createdAt: number
  readonly supervisor: boolean
  readonly cwd: string
  readonly title?: string
  readonly session?: AnalysisSession
  readonly status: 'draft' | 'queued' | 'running' | 'completed' | 'failed' | 'stopped' | 'unknown' | 'released' | 'forwarded'
  readonly response?: string
  readonly failure?: LocalFailure
}

/** Short-lived approval tied to one native task and one provider request. */
export interface LocalApproval {
  readonly id: string
  readonly taskId: string
  readonly action: string
  readonly detail: string
}

/** Timestamped, observed updates in one local turn. */
export interface TaskProgress {
  readonly at: number
  readonly kind: 'started' | 'message' | 'instruction' | 'approval' | 'approved' | 'denied' | 'files' | 'command' | 'question'
  readonly text?: string
}

/** One open Codex input request, bound to its issuing task and original question IDs. */
export interface LocalQuestion {
  readonly id: string
  readonly taskId: string
  readonly questions: readonly { id: string; question: string; options?: readonly string[] }[]
}

/** A message or partial assistant response displayed in the workbench. */
export interface LocalMessage {
  readonly taskIds?: readonly string[]
  readonly receiptId?: string
  readonly id: string
  readonly role: 'user' | 'assistant' | 'status'
  readonly text: string
}

/** Owner workbench view backed by the DSH Session log and native task receipts. */
export interface LocalTaskView {
  readonly canOpenCodex?: boolean
  readonly tasks: readonly LocalTask[]
  readonly approvals: readonly LocalApproval[]
  readonly questions?: readonly LocalQuestion[]
  readonly controls: readonly { id: string; canSteer: boolean; canStop: boolean; shared: boolean }[]
  readonly canShareCodex: boolean
}

/** The local chat adds the supervisor's conversation to its task receipts. */
export interface LocalView extends LocalTaskView {
  readonly managedCodex?: boolean
  readonly supervisorId?: string
  readonly chatting: boolean
  readonly messages: readonly LocalMessage[]
}
