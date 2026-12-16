export type EngineScore = { type: 'cp' | 'mate'; valueWhite: number }

export type EngineCandidate = {
  rank: number
  uci: string
  score: EngineScore
  pv: string[]
}

export type AnalysisResult = {
  fen: string
  engineName: string
  depth: number
  candidates: EngineCandidate[]
  stale?: boolean
  error?: string
}

export async function analyzePosition(fen: string): Promise<AnalysisResult | null> {
  if (!window.desktop?.engine) return null
  try {
    return (await window.desktop.engine.analyze(fen)) as AnalysisResult
  } catch (error) {
    console.error('Engine analysis failed', error)
    return null
  }
}

export async function stopEngineAnalysis(): Promise<void> {
  try {
    await window.desktop?.engine.stop()
  } catch {
    // ignore
  }
}

/** Format a White-perspective score: pawns (e.g. +1.24) or mate (M3 / -M2). */
export function formatEngineScore(score: EngineScore): string {
  if (score.type === 'mate') {
    return score.valueWhite > 0 ? `M${score.valueWhite}` : score.valueWhite < 0 ? `-M${-score.valueWhite}` : 'M0'
  }
  const pawns = score.valueWhite / 100
  const sign = pawns > 0 ? '+' : ''
  return `${sign}${pawns.toFixed(2)}`
}

/** Lichess-style win probability for White from a White-perspective score. */
export function whiteWinPercent(score: EngineScore): number {
  if (score.type === 'mate') return score.valueWhite > 0 ? 100 : 0
  const win = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * score.valueWhite)) - 1)
  return Math.min(100, Math.max(0, win))
}
