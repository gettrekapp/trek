// One hiker as crisp SVG pixels. Two-frame poses draw both frames and CSS alternates them;
// motion (bob, wave, hop, breathe) is CSS too, and reduced motion stills it (campsite.css).
import { memo } from 'react'
import type { Gear, Look } from '../shared/hiker.ts'
import { FRAMES, pixels, type Pose } from '../shared/pixels.ts'
import { SIGN_COLORS, type Sign } from '../shared/pose.ts'
import { META, sheetRects } from '../shared/spriteData.ts'

const MOTION: Partial<Record<Pose, string>> = {
  stand: 'cs-bob',
  map: 'cs-bob',
  wave: 'cs-wave',
  cheer: 'cs-hop',
  sleep: 'cs-breathe',
  walk: 'cs-step',
  binoculars: 'cs-bob',
  think: 'cs-breathe'
}

interface Props {
  look: Look
  pose: Pose
  gear?: Gear | 'none'
  /** Pixel size: 1 on a tab, 2 on a terminal's button row, 3 at camp */
  scale: number
  label: string
  grey?: boolean
  /** Drawn over the head. Not at scale 1: a tab has no room above, so its indicator shows a chip instead */
  sign?: Sign | null
  /** Hidden from assistive tech: its container already says who it is (a session tab) */
  decorative?: boolean
}

export const Hiker = memo(function Hiker({ look, pose, gear, scale, label, grey = false, sign = null, decorative = false }: Props): React.JSX.Element {
  const frames = FRAMES[pose]
  return (
    <svg
      className={`cs-hiker ${MOTION[pose] ?? ''}${grey ? ' cs-grey' : ''}`}
      width={12 * scale}
      height={16 * scale}
      viewBox="0 0 12 16"
      shapeRendering="crispEdges"
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
    >
      {sign && scale > 1 && (
        // The sign's board over the head (3.5 cells right, 8 up); its key colour is the theme's token
        <g className="cs-sign">
          {sheetRects(META.signs[sign].sheet).map((r, i) =>
            r.fill === META.signs[sign].key ? (
              <rect key={i} x={3.5 + r.x} y={-8 + r.y} width={r.w} height={r.h} style={{ fill: SIGN_COLORS[sign] }} />
            ) : (
              <rect key={i} x={3.5 + r.x} y={-8 + r.y} width={r.w} height={r.h} fill={r.fill} />
            )
          )}
        </g>
      )}
      {Array.from({ length: frames }, (_, f) => (
        <g key={f} className={frames === 2 ? `cs-frame cs-frame-${f}` : undefined}>
          {pixels(look, pose, f, gear).map((r, i) => (
            <rect key={i} x={r.x} y={r.y} width={r.w} height={r.h} fill={r.fill} />
          ))}
        </g>
      ))}
    </svg>
  )
})
