// The Learn plugin's client half: Learn From and Suggest improvements in the worktree menus, its notice, and the Knowledge view.
import { defineClientPlugin } from '../../../src/shared/plugins/client.ts'
import { LEARN_MANIFEST } from '../manifest.ts'
import { createLearnMenu } from './menu.ts'
import { notices } from './notice.ts'
import { LearnNotice } from './Notice.tsx'
import { KnowledgeSettings } from './KnowledgeSettings.tsx'
import './learn.css'

export const learnClientPlugin = defineClientPlugin({
  manifest: LEARN_MANIFEST,
  slots: {
    worktreeMenu: createLearnMenu({ show: (text, action) => notices.show(text, action) }),
    overlay: LearnNotice,
    settings: KnowledgeSettings
  }
})
