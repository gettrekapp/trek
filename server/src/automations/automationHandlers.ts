// Automations' v2 methods: saving, deleting and running one now, and the missed-runs answer a
// window sends (PROTOCOL.md, "Automations"). Every change is on the project (`automations`), so
// the project topic carries it to every window.
import type { Automation } from '../../../src/shared/model/types'
import { codedError } from '../errors.ts'
import { deepEqual } from '../../../src/shared/sync/jsonDiff.ts'
import { recordSubject } from '../history/record.ts'
import { mcpCaller } from '../workflows/workflowHandlers.ts'
import { requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import { MAX_AUTOMATIONS, checkInput, checkWorkflowChoice, clearMissed, deleteAutomation, saveAutomation } from './model.ts'
import type { AutomationScheduler } from './scheduler.ts'

type Handler = (params: any, ctx: V2Context) => unknown

function scheduler(ctx: V2Context): AutomationScheduler {
  if (!ctx.automations) throw codedError('TOOL_ERROR', 'this server runs no automations')
  return ctx.automations
}

function idList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_AUTOMATIONS || value.some((v) => typeof v !== 'string' || v === '')) {
    throw codedError('BAD_REQUEST', `${field} must be a list of at most ${MAX_AUTOMATIONS} automation ids`)
  }
  return value
}

/** What a save changed: created, or edited (name, prompt, schedule, agent) and/or enabled/disabled */
function recordAutomationSave(ctx: V2Context, projectId: string, before: Automation | undefined, saved: Automation): void {
  const subject = { type: 'automation' as const, id: saved.id, name: saved.name }
  if (!before) {
    recordSubject(ctx, projectId, subject, 'automation.created')
    return
  }
  const edited =
    before.name !== saved.name || before.prompt !== saved.prompt ||
    !deepEqual(before.schedule, saved.schedule) || !deepEqual(before.llm ?? null, saved.llm ?? null) ||
    !deepEqual(before.workflow ?? null, saved.workflow ?? null)
  if (edited) recordSubject(ctx, projectId, subject, 'automation.edited')
  if (before.enabled !== saved.enabled) recordSubject(ctx, projectId, subject, saved.enabled ? 'automation.enabled' : 'automation.disabled')
}

export const automationHandlers: Record<string, Handler> = {
  'automation.save': (p, ctx) => {
    const s = scheduler(ctx)
    const now = s.now()
    const agents = ctx.sessions.agentRegistry
    let before: Automation | undefined
    let saved: Automation | undefined
    const result = ctx.projects.apply(p.projectId, (d) => {
      // Checked against the stored automation: its own agent, unchanged, passes even when the server lacks it.
      const storedOf = (id: string): Automation | undefined => d.automations?.find((a) => a.id === id)
      const input = checkInput(p.automation, now, agents, (id) => storedOf(id)?.llm, (id) => storedOf(id)?.workflow)
      // A workflow chosen (or kept, its inputs re-checked only when it is given again) must be the project's
      if (input.workflow) input.workflow = checkWorkflowChoice(d, input.workflow)
      // An agent turned off in the project is refused only when the automation takes it now (plugins
      // A1b): one that already had it stays editable (to disable it, say). Its runs fail meanwhile.
      const stored = input.id === undefined ? undefined : d.automations?.find((a) => a.id === input.id)
      if (input.llm && input.llm.provider !== stored?.llm?.provider) agents.checkOn(d.id, input.llm.provider)
      const { list, id } = saveAutomation(d.automations ?? [], input, now, ctx.projects.newId)
      d.automations = list
      // Now running a workflow: its run tab, from its prompt runs, stays open as a normal Global session (as on delete)
      const after = list.find((a) => a.id === id)
      if (after?.workflow && !stored?.workflow) {
        for (const s of d.globalSessions) {
          if (s.context?.kind === 'automation' && s.context.automationId === id) delete s.context
        }
      }
      // Copies: the draft is not ours once apply returns
      before = stored && structuredClone(stored)
      saved = structuredClone(list.find((a) => a.id === id))
      return { id }
    })
    // Only once the save went through: a refused one records nothing
    if (saved) recordAutomationSave(ctx, p.projectId, before, saved)
    return result
  },

  'automation.delete': (p, ctx) => {
    const id = requireString(p.automationId, 'automationId')
    let name = id
    ctx.projects.apply(p.projectId, (d) => {
      name = d.automations?.find((a) => a.id === id)?.name ?? id
      const list = deleteAutomation(d.automations ?? [], id)
      if (list.length > 0) d.automations = list
      else delete d.automations
      // Its run tab stays open, as a normal Global session.
      for (const s of d.globalSessions) {
        if (s.context?.kind === 'automation' && s.context.automationId === id) delete s.context
      }
    })
    recordSubject(ctx, p.projectId, { type: 'automation', id, name }, 'automation.deleted')
    return null
  },

  'automation.runNow': (p, ctx) => {
    const id = requireString(p.automationId, 'automationId')
    const projectId = requireString(p.projectId, 'projectId')
    // A workflow it starts keeps the calling session (and its run, for run_workflow's loop guard), as workflow.run's does
    const { run, error } = scheduler(ctx).run(projectId, id, 'manual', undefined, ctx.attribution, mcpCaller(ctx, projectId))
    if (error !== undefined) throw error
    return run.workflowRunId !== undefined ? { workflowRunId: run.workflowRunId } : { sessionId: run.sessionId }
  },

  'automation.resolveMissed': (p, ctx) => {
    const s = scheduler(ctx)
    const run = [...new Set(idList(p.run, 'run'))]
    const dismiss = idList(p.dismiss, 'dismiss')
    const projectId = requireString(p.projectId, 'projectId')
    const cleared = ctx.projects.apply(projectId, (d) => {
      const out = clearMissed(d.automations ?? [], [...run, ...dismiss])
      if (out.cleared.length > 0) d.automations = out.list
      return out.cleared
    })
    const toRun = run.filter((id) => cleared.includes(id))
    return {
      started: toRun.map((automationId) => {
        const { run: r } = s.run(projectId, automationId, 'missed')
        if (r.outcome !== 'ran') return { automationId, error: r.error }
        return r.workflowRunId !== undefined ? { automationId, workflowRunId: r.workflowRunId } : { automationId, sessionId: r.sessionId }
      })
    }
  }
}
