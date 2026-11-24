/** Creates the required fields of an open ticket for tests that inspect one part of it. */
import type { Ticket } from '../../src/core/index.ts'

export function testTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1',
    title: 'Fix',
    decisionId: 'd1',
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      actor: { source: 'github', id: 'alice' },
      scope: '',
      basis: { via: 'followup' },
    },
    createdAt: '',
    updatedAt: '',
    origin: { triggerId: 'tr1', triggerIds: [] },
    ...overrides,
  }
}
