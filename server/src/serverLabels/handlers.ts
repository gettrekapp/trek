// server.labels / server.setTags / server.detectLabels (server labels L).
import { codedError } from '../errors.ts'
import { isRecord } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import type { ServerLabelsService } from './service.ts'

function labelsOf(ctx: V2Context): ServerLabelsService {
  if (!ctx.labels) throw codedError('NOT_FOUND', 'This server has no labels')
  return ctx.labels
}

export const labelHandlers = {
  'server.labels': (_p: any, ctx: V2Context) => labelsOf(ctx).current(),
  'server.setTags': (p: any, ctx: V2Context) => {
    if (!isRecord(p)) throw codedError('BAD_REQUEST', 'params must be an object')
    const out = labelsOf(ctx).setTags(p.tags)
    console.log(`[labels] tags set to [${out.custom.join(', ')}] by token "${ctx.tokenName ?? ''}"`)
    return out
  },
  'server.detectLabels': (_p: any, ctx: V2Context) => labelsOf(ctx).detect()
}
