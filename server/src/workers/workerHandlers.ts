// Worker servers, home side: attaching, detaching, re-attaching and the Accepting switch.
import { codedError } from '../errors.ts'
import { requireBoolean, requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import type { WorkerHub } from './hub.ts'

function hubOf(ctx: V2Context): WorkerHub {
  if (!ctx.workers) throw codedError('NOT_FOUND', 'This server has no worker servers')
  return ctx.workers
}

export const workerHandlers = {
  'project.attachWorker': (p: any, ctx: V2Context) => ({
    workerId: hubOf(ctx).attach(requireString(p.projectId, 'projectId'), requireString(p.url, 'url'), requireString(p.token, 'token'))
  }),
  'project.detachWorker': (p: any, ctx: V2Context) => {
    hubOf(ctx).detach(requireString(p.projectId, 'projectId'), requireString(p.workerId, 'workerId'))
    return null
  },
  // A new token for a worker that refused the old one (needs-auth): stored, and the link reconnects with it.
  'project.reattachWorker': (p: any, ctx: V2Context) => {
    hubOf(ctx).reattach(requireString(p.projectId, 'projectId'), requireString(p.workerId, 'workerId'), requireString(p.token, 'token'))
    return null
  },
  'project.setWorker': (p: any, ctx: V2Context) => {
    hubOf(ctx).setAccepting(requireString(p.projectId, 'projectId'), requireString(p.workerId, 'workerId'), requireBoolean(p.accepting, 'accepting'))
    return null
  },
  // Server labels (L): a worker's custom tags and a fresh detection pass, run on the worker over the link.
  'project.setWorkerTags': (p: any, ctx: V2Context) =>
    hubOf(ctx).workerLabelsCall(requireString(p.projectId, 'projectId'), requireString(p.workerId, 'workerId'), 'server.setTags', { tags: p.tags }),
  'project.detectWorkerLabels': (p: any, ctx: V2Context) =>
    hubOf(ctx).workerLabelsCall(requireString(p.projectId, 'projectId'), requireString(p.workerId, 'workerId'), 'server.detectLabels', {})
}
