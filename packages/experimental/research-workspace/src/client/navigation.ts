/** Persist research page selection through transitions to a native conversation. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { PaperId, TopicId } from '../types.ts'
import type { ReadingLocation } from './view-types.ts'

/** The two main views and the reader entered from either. */
export type ResearchSection = 'library' | 'topic' | 'reader'

/** User-owned reading and research selections. */
interface ResearchNavigation {
  section: ResearchSection
  readerOrigin: 'library' | 'topic'
  reader?: ReadingLocation
  topicId?: TopicId
  paperIds: PaperId[]
}

const navigationActions = {
  show: (state: ResearchNavigation, section: ResearchSection) => { state.section = section },
  openPaper: (state: ResearchNavigation, location: ReadingLocation, origin: 'library' | 'topic') => {
    state.reader = location
    state.readerOrigin = origin
    state.section = 'reader'
  },
  setPage: (state: ResearchNavigation, location: ReadingLocation) => { state.reader = location },
  selectTopic: (state: ResearchNavigation, id: TopicId) => { state.topicId = id },
  selectPapers: (state: ResearchNavigation, paperIds: PaperId[]) => { state.paperIds = paperIds },
}

/**
 * Store selections for the browser plugin's lifetime.
 * @returns the store shared by the page and sidebar navigation.
 */
export function createResearchNavigation(): EngineStoreHandle<ResearchNavigation, typeof navigationActions> {
  return defineStore({
    init: (): ResearchNavigation => ({ section: 'library', readerOrigin: 'library', paperIds: [] }),
    actions: navigationActions,
  })
}
