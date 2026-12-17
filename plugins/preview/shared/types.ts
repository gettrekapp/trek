// The preview plugin's wire types (hosted previews P2), shared by its server half and P3's client.

export const DEFAULT_CLOUD_URL = 'https://trek-cloud-api.fly.dev'
export const PREVIEW_SIZES = ['shared-1x', 'shared-2x', 'performance-2x'] as const
export type PreviewSize = (typeof PREVIEW_SIZES)[number]
export const DEFAULT_SIZE: PreviewSize = 'shared-1x'
/** The cloud's limit on one snapshot (gzip bytes) */
export const MAX_SNAPSHOT_BYTES = 500 * 1024 * 1024

/** What `preview.status` answers */
export type PreviewState = 'none' | 'creating' | 'building' | 'live' | 'sleeping' | 'failed' | 'signed-out' | 'offline'

export interface PreviewDeploySummary {
  id: string
  state: 'building' | 'live' | 'failed'
  startedAt: number
  finishedAt: number | null
  error?: string
}

export interface PreviewStatus {
  state: PreviewState
  url?: string
  size?: string
  latestDeploy?: PreviewDeploySummary | null
  /** The record's last deploy (this server's), for the panel */
  lastDeployAt?: number
  lastSnapshotBytes?: number
  error?: string
}

export interface PreviewAccount {
  configured: boolean
  url: string
}

export interface PreviewLogLine {
  seq: number
  text: string
}

export interface PreviewServiceInfo {
  name: string
  /** Container ports the service publishes (`ports:`), in order */
  ports: number[]
}

/** One branch's preview environment as `preview.list` answers it (no cloud call; no ids) */
export interface PreviewRecordView {
  repoId: string
  branch: string
  url: string
  size: string
  lastDeployAt?: number
  lastSnapshotBytes?: number
}
