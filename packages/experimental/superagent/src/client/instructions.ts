/** In-memory instructions shared by the workbench and local chat while the panel is open. */
import { useState } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { Call } from './api.ts'

interface Draft {
  text: string
  request?: { text: string; id: string }
  sending?: boolean
}

type Recipient = 'supervisor' | { taskId: string } | { session: string; turn?: string }

/** Panel-scoped editor for a supervisor, running task, or reviewed session instruction. */
export type InstructionDrafts = (recipient: Recipient) => {
  text: string
  sending: boolean
  setText: (value: string) => void
  send: (call: Call) => Promise<void>
  clearSent: () => void
}

/**
 * Keep edits and retries bound to the original recipient, including during navigation.
 * @returns A reader with edit, delivery and acknowledgement actions for one draft.
 */
export function useInstructionDrafts(): InstructionDrafts {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map())
  return (recipient: Recipient) => {
    const key = JSON.stringify(recipient)
    const draft = drafts.get(key)
    const text = draft?.text ?? ''
    const edit = (change: (previous: Draft) => Draft) => {
      setDrafts((previous) => {
        const next = new Map(previous)
        const updated = change(previous.get(key) ?? { text: '' })
        if (updated.text || updated.sending) next.set(key, updated)
        else next.delete(key)
        return next
      })
    }
    const setText = (value: string) => { edit(current => ({ ...current, text: value })) }
    const clearSent = () => { edit(current => ({ text: current.text === text ? '' : current.text })) }
    const send = async (call: Call) => {
      const prompt = text.trim()
      if (!prompt || draft?.sending || (recipient !== 'supervisor' && 'session' in recipient)) return
      const request = draft?.request?.text === prompt ? draft.request : { text: prompt, id: randomUUID() }
      edit(current => ({ ...current, request, sending: true }))
      try {
        if (recipient === 'supervisor') await call('POST local/message', { body: request })
        else await call('POST local/tasks/:id/steer', { id: recipient.taskId, body: { requestId: request.id, text: prompt } })
      } catch (error) {
        edit(current => ({ ...current, sending: false }))
        throw error
      }
      clearSent()
    }
    return { text, sending: !!draft?.sending, setText, send, clearSent }
  }
}
