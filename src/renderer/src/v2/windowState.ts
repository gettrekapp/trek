// The store patches a server window applies as it takes over the window and as
// it leaves its project. Pure: installV2.ts applies them.
import { OFF_VIEW } from '../../../shared/bot.ts'
import type { AppState } from '../store'

/** The projected slice and the window's server-mode state, emptied. */
export const EMPTY: Partial<AppState> = {
  project: null,
  activeWorktreeId: null,
  selected: null,
  projectPage: null,
  terminals: {},
  terminalOrder: {},
  activeTerminal: {},
  pluginTab: {},
  loadedWorktrees: {},
  hostWorktrees: {},
  terminalQueues: {},
  decisions: {},
  serverOffline: false,
  serverLink: null,
  serverAgents: null
}

/**
 * View state a window keeps from what it showed before (an open Global panel or
 * bot tab, the bot; the plugins' ticket info is per backend, and their own state their Runtime's): a server
 * window starts from none of it and leaves none behind. (The voice plugin's
 * queue stops with its Runtime, which unmounts when the window leaves.) The queue panels' open state is an app-wide
 * preference and stays.
 */
export const VIEW_RESET: Partial<AppState> = {
  globalPanelOpen: false,
  globalView: 'sessions',
  automationChosen: null,
  pluginSettingsRequest: null,
  automationEditing: false,
  workflowChosen: null,
  workflowRunChosen: null,
  botView: OFF_VIEW,
  botEvents: []
}

/** On install: the view reset; offline until ServerProjectWindow reports the real status. */
export const INSTALL_PATCH: Partial<AppState> = { ...VIEW_RESET, serverOffline: true, serverLink: null }

/** On leave: the slice emptied and the view reset. */
export const LEAVE_PATCH: Partial<AppState> = { ...EMPTY, ...VIEW_RESET }
