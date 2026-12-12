// @gettrek/plugin-sdk/client: the client half of Trek's plugin contract, as a feature plugin
// outside Trek's repository imports it. At run time the window provides these (globalThis.__trekPlugin).
export * from '../../../src/shared/plugins/client.ts'
export type * from '../../../src/shared/plugins/clientCore.ts'
export type * from '../../../src/shared/plugins/manifest.ts'
export type * from '../../../src/shared/plugins/tickets.ts'
export type * from '../../../src/shared/plugins/pullRequests.ts'
