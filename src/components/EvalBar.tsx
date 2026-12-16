import type { BoardOrientation } from './Board'
import { formatEngineScore, whiteWinPercent, type EngineScore } from '../lib/engine'

type EvalBarProps = {
  score: EngineScore | null
  analyzing: boolean
  orientation: BoardOrientation
}

export default function EvalBar({ score, analyzing, orientation }: EvalBarProps) {
  const whitePct = score ? whiteWinPercent(score) : 50
  const whiteFillPct = orientation === 'white' ? whitePct : 100 - whitePct
  const label = score ? formatEngineScore(score) : analyzing ? '…' : '—'

  return (
    <div className="eval-bar-wrap" aria-hidden="true">
      <div className="eval-bar" title={score ? `Evaluation ${label} (White perspective)` : undefined}>
        <div
          className="eval-white"
          style={
            orientation === 'white'
              ? { bottom: 0, height: `${whiteFillPct}%` }
              : { top: 0, height: `${whiteFillPct}%` }
          }
        />
      </div>
      <span className="eval-label">{label}</span>
    </div>
  )
}
