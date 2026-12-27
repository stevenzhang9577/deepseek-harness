import { expect } from 'vitest'

type Matcher = 'any' | 'anything' | 'arrayContaining' | 'objectContaining' | 'stringMatching' | 'stringContaining'

export const matching: { [Name in Matcher]: (...args: Parameters<typeof expect[Name]>) => unknown } = expect
