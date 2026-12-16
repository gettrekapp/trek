// The Learn plugin's client half: Learn From and Suggest improvements in the worktree menus, its notice, and Learn's settings (Knowledge, Suggestions).
import { defineClientPlugin } from '../../../src/shared/plugins/client.ts'
import { LEARN_MANIFEST } from '../manifest.ts'
import { createLearnMenu } from './menu.ts'
import { notices } from './notice.ts'
import { LearnNotice } from './Notice.tsx'
import { LearnSettings } from './LearnSettings.tsx'
import './learn.css'

export const learnClientPlugin = defineClientPlugin({
  manifest: LEARN_MANIFEST,
  slots: {
    worktreeMenu: createLearnMenu({ show: (text, action) => notices.show(text, action) }),
    overlay: LearnNotice,
    settings: LearnSettings
  }
})
