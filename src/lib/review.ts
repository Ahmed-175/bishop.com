import type { MoveNode, RepertoireSide, Study, Variation } from './studies'

export type RatingName = 'again' | 'hard' | 'good' | 'easy'

export type ReviewCardState = {
  variationId: string
  studyId: string
  due: string
  state: number
  stability: number
  difficulty: number
  reps: number
  lapses: number
  learningSteps: number
  lastReview: string | null
  scheduledDays: number
  elapsedDays: number
}

export type ReviewLogEntry = {
  variationId: string
  studyId: string
  rating: number
  state: number
  due: string
  stability: number
  difficulty: number
  elapsedDays: number
  lastElapsedDays: number
  scheduledDays: number
  learningSteps: number
  review: string
}

export type VariationPerformanceStats = {
  variationId: string
  studyId: string
  attempts: number
  successes: number
  failures: number
  totalMoveTimeMs: number
  timedMoveCount: number
  incorrectAttempts: number
  totalSolvingTimeMs: number
  lastReview: string | null
}

export type AttemptResultInput = {
  variationId: string
  studyId: string
  reviewedAt: string
  totalSolvingTimeMs: number
  avgMoveTimeMs: number
  timedMoveCount: number
  incorrectAttempts: number
  expectedMoves: number
  completed: boolean
  failed: boolean
  rating: number
}

export type PersonalDifficulty = 'provisional' | 'easy' | 'moderate' | 'difficult'

export type DifficultyAssessment = {
  label: PersonalDifficulty
  score: number
  reasons: string[]
  avgMoveTimeMs: number
  errorRate: number
  successRate: number
}

export function emptyPerformanceStats(variationId: string, studyId: string): VariationPerformanceStats {
  return {
    variationId,
    studyId,
    attempts: 0,
    successes: 0,
    failures: 0,
    totalMoveTimeMs: 0,
    timedMoveCount: 0,
    incorrectAttempts: 0,
    totalSolvingTimeMs: 0,
    lastReview: null,
  }
}

export function applyAttemptToStats(
  stats: VariationPerformanceStats,
  attempt: AttemptResultInput,
): VariationPerformanceStats {
  return {
    ...stats,
    studyId: attempt.studyId || stats.studyId,
    attempts: stats.attempts + 1,
    successes: stats.successes + (attempt.completed ? 1 : 0),
    failures: stats.failures + (attempt.failed ? 1 : 0),
    totalMoveTimeMs: stats.totalMoveTimeMs + Math.max(0, attempt.totalSolvingTimeMs),
    timedMoveCount: stats.timedMoveCount + Math.max(0, attempt.timedMoveCount),
    incorrectAttempts: stats.incorrectAttempts + Math.max(0, attempt.incorrectAttempts),
    totalSolvingTimeMs: stats.totalSolvingTimeMs + Math.max(0, attempt.totalSolvingTimeMs),
    lastReview: attempt.reviewedAt,
  }
}

export type Baseline = { avgMoveTimeMs: number; errorRate: number; successRate: number }

export function computeBaseline(all: VariationPerformanceStats[]): Baseline {
  const withData = all.filter((s) => s.attempts > 0)
  if (withData.length === 0) return { avgMoveTimeMs: 3500, errorRate: 0.15, successRate: 0.75 }
  const timed = withData.filter((s) => s.timedMoveCount > 0)
  const avgMoveTimeMs =
    timed.length > 0
      ? timed.reduce((sum, s) => sum + s.totalMoveTimeMs / Math.max(1, s.timedMoveCount), 0) / timed.length
      : 3500
  const errorRate =
    withData.reduce((sum, s) => {
      const denom = Math.max(1, s.timedMoveCount + s.incorrectAttempts)
      return sum + s.incorrectAttempts / denom
    }, 0) / withData.length
  const successRate = withData.reduce((sum, s) => sum + s.successes / Math.max(1, s.attempts), 0) / withData.length
  return {
    avgMoveTimeMs: clamp(avgMoveTimeMs, 800, 20000),
    errorRate: clamp(errorRate, 0.01, 0.9),
    successRate: clamp(successRate, 0.05, 0.99),
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

export function assessDifficulty(stats: VariationPerformanceStats, baseline: Baseline): DifficultyAssessment {
  const avgMoveTimeMs = stats.timedMoveCount > 0 ? stats.totalMoveTimeMs / stats.timedMoveCount : 0
  const errorRate = stats.incorrectAttempts / Math.max(1, stats.timedMoveCount + stats.incorrectAttempts)
  const successRate = stats.successes / Math.max(1, stats.attempts)
  const reasons: string[] = []

  // Provisional until we have enough signal.
  if (stats.attempts < 3 || stats.timedMoveCount < 4) {
    if (stats.attempts === 0) reasons.push('No review data yet')
    else reasons.push(`Provisional (${stats.attempts} attempt${stats.attempts === 1 ? '' : 's'})`)
    return { label: 'provisional', score: 0, reasons, avgMoveTimeMs, errorRate, successRate }
  }

  const timeRatio = avgMoveTimeMs / Math.max(1, baseline.avgMoveTimeMs)
  const errorRatio = errorRate / Math.max(0.01, baseline.errorRate)
  const successGap = clamp((baseline.successRate - successRate) / Math.max(0.05, baseline.successRate), -1, 1)
  const mistakeRate = stats.incorrectAttempts / Math.max(1, stats.attempts)

  // Transparent weighted score (higher = harder for me).
  const score =
    0.35 * clamp(timeRatio, 0.2, 3) +
    0.35 * clamp(errorRatio, 0.2, 3) +
    0.2 * clamp(1 + successGap, 0.2, 2.2) +
    0.1 * clamp(mistakeRate / 1.5, 0, 2)

  if (timeRatio >= 1.25) reasons.push('Slower than your average')
  if (errorRatio >= 1.25) reasons.push('More mistakes than usual')
  if (successRate < baseline.successRate - 0.1) reasons.push('Lower success rate')
  if (timeRatio <= 0.85 && errorRatio <= 0.85 && successRate >= baseline.successRate) reasons.push('Fast and accurate')

  let label: PersonalDifficulty = 'moderate'
  if (score < 0.9) label = 'easy'
  else if (score >= 1.25) label = 'difficult'

  if (reasons.length === 0) reasons.push(label === 'easy' ? 'Consistently recalled' : label === 'difficult' ? 'Needs reinforcement' : 'Mixed recall')
  return { label, score, reasons, avgMoveTimeMs, errorRate, successRate }
}

export function difficultyPriority(label: PersonalDifficulty): number {
  switch (label) {
    case 'difficult': return 3
    case 'moderate': return 2
    case 'easy': return 1
    default: return 1.5 // provisional: mild priority so we collect data
  }
}

export function sideForStudyId(studyId: string, studies: Study[]): RepertoireSide {
  return studies.find((study) => study.id === studyId)?.side ?? 'w'
}

export function variationHasUserMoves(variation: Variation, side: RepertoireSide): boolean {
  return variation.moves.some((move) => move.turn === side)
}

export function collectDescendantStudyIds(rootId: string, studies: Study[]): Set<string> {
  const out = new Set<string>([rootId])
  let added = true
  while (added) {
    added = false
    for (const study of studies) {
      if (study.parentId && out.has(study.parentId) && !out.has(study.id)) {
        out.add(study.id)
        added = true
      }
    }
  }
  return out
}

export function eligibleVariationsForScope(
  variations: Variation[],
  studies: Study[],
  scope: 'all' | string,
): Array<Variation & { side: RepertoireSide }> {
  const allowedStudyIds =
    scope === 'all' ? null : collectDescendantStudyIds(scope, studies)
  return variations.flatMap((variation) => {
    if (allowedStudyIds && !allowedStudyIds.has(variation.studyId)) return []
    const side = sideForStudyId(variation.studyId, studies)
    if (!variationHasUserMoves(variation, side)) return []
    return [{ ...variation, side }]
  })
}

export function isDue(card: ReviewCardState | undefined, nowMs: number): boolean {
  if (!card) return true // new cards are due
  const due = Date.parse(card.due)
  if (Number.isNaN(due)) return true
  return due <= nowMs
}

export type SelectionResult = {
  variation: (Variation & { side: RepertoireSide }) | null
  dueCount: number
  newCount: number
}

export function pickVariationForSession(
  eligible: Array<Variation & { side: RepertoireSide }>,
  cardsByVariationId: Map<string, ReviewCardState>,
  nowMs: number,
  recentVariationIds: string[] = [],
  difficultyByVariationId: Map<string, DifficultyAssessment> = new Map(),
): SelectionResult {
  if (eligible.length === 0) return { variation: null, dueCount: 0, newCount: 0 }

  const due: Array<Variation & { side: RepertoireSide }> = []
  const fresh: Array<Variation & { side: RepertoireSide }> = []
  for (const variation of eligible) {
    const card = cardsByVariationId.get(variation.id)
    if (!card) fresh.push(variation)
    else if (isDue(card, nowMs)) due.push(variation)
  }

  // Prioritize due cards; include new cards when there are no due ones.
  const pool = due.length > 0 ? due : fresh.length > 0 ? fresh : eligible

  // Avoid repeating the same variation when alternatives exist.
  const recent = new Set(recentVariationIds.filter(Boolean))
  let candidates = pool.filter((variation) => !recent.has(variation.id))
  if (candidates.length === 0) candidates = pool

  // Among due cards, prefer the most overdue (stable random tiebreaker via shuffle).
  const scored = candidates.map((variation) => {
    const card = cardsByVariationId.get(variation.id)
    const dueMs = card ? Date.parse(card.due) : 0
    const overdue = Number.isNaN(dueMs) ? nowMs : nowMs - dueMs
    return { variation, overdue: card ? overdue : Number.POSITIVE_INFINITY, rand: Math.random() }
  })

  scored.sort((a, b) => {
    // New cards (Infinity overdue in "due" pool case won't happen; in new pool all Infinity) get random order.
    if (a.overdue === b.overdue) return a.rand - b.rand
    // More overdue first.
    return b.overdue - a.overdue
  })

  // Prefer difficult/frequently forgotten variations (transparent: higher personal difficulty priority first),
  // while keeping randomness inside the top tier.
  scored.sort((a, b) => {
    const da = difficultyPriority(difficultyByVariationId.get(a.variation.id)?.label ?? 'provisional')
    const db = difficultyPriority(difficultyByVariationId.get(b.variation.id)?.label ?? 'provisional')
    if (da !== db) return db - da
    if (a.overdue === b.overdue) return a.rand - b.rand
    return b.overdue - a.overdue
  })

  const top = scored.length <= 2 ? scored : scored.slice(0, Math.max(2, Math.ceil(scored.length / 2)))
  const choice = top[Math.floor(Math.random() * top.length)] ?? scored[0]

  return {
    variation: choice?.variation ?? null,
    dueCount: due.length,
    newCount: fresh.length,
  }
}

export function buildChildrenIndex(moves: MoveNode[]): Map<string | null, MoveNode[]> {
  const children = new Map<string | null, MoveNode[]>()
  for (const move of moves) {
    const list = children.get(move.parentId) ?? []
    list.push(move)
    children.set(move.parentId, list)
  }
  return children
}

export function findNodeById(moves: MoveNode[], id: string | null): MoveNode | null {
  if (!id) return null
  return moves.find((move) => move.id === id) ?? null
}

// Returns the next nodes that belong to the player from a given position, auto-playing
// a single forced opponent move if needed. When multiple opponent branches exist, we
// cannot auto-choose (ambiguous) - returns them as opponent choices.
export type NextStep =
  | { kind: 'user'; options: MoveNode[] }
  | { kind: 'opponent-auto'; node: MoveNode }
  | { kind: 'opponent-choices'; options: MoveNode[] }
  | { kind: 'done' }

export function nextStep(
  children: Map<string | null, MoveNode[]>,
  parentId: string | null,
  side: RepertoireSide,
): NextStep {
  const options = children.get(parentId) ?? []
  if (options.length === 0) return { kind: 'done' }
  const userOptions = options.filter((node) => node.turn === side)
  const opponentOptions = options.filter((node) => node.turn !== side)

  // Prefer user moves at this position (shouldn't normally coexist with opponent moves).
  if (userOptions.length > 0) return { kind: 'user', options: userOptions }
  if (opponentOptions.length === 1) return { kind: 'opponent-auto', node: opponentOptions[0] }
  return { kind: 'opponent-choices', options: opponentOptions }
}

export function matchingUserMove(
  options: MoveNode[],
  move: { from: string; to: string; promotion?: string | null },
): MoveNode | null {
  return (
    options.find(
      (node) =>
        node.from === move.from &&
        node.to === move.to &&
        (node.promotion ?? null) === (move.promotion ?? null),
    ) ?? null
  )
}

export function randomPick<T>(items: T[]): T | null {
  if (items.length === 0) return null
  return items[Math.floor(Math.random() * items.length)] ?? null
}

export function buildLinePaths(moves: MoveNode[]): MoveNode[][] {
  if (moves.length === 0) return []
  const parents = new Set<string>()
  for (const node of moves) {
    if (node.parentId) parents.add(node.parentId)
  }
  const byId = new Map(moves.map((node) => [node.id, node]))
  const paths: MoveNode[][] = []
  for (const leaf of moves) {
    if (parents.has(leaf.id)) continue
    const path: MoveNode[] = []
    let current: MoveNode | undefined = leaf
    const seen = new Set<string>()
    while (current && path.length < 500 && !seen.has(current.id)) {
      seen.add(current.id)
      path.unshift(current)
      current = current.parentId ? byId.get(current.parentId) : undefined
    }
    if (path.length > 0) paths.push(path)
  }
  return paths
}

export function pickRandomLinePath(
  moves: MoveNode[],
  side: RepertoireSide,
  fromParentId: string | null = null,
): MoveNode[] | null {
  const paths = buildLinePaths(moves).filter((path) => {
    if (!path.some((node) => node.turn === side)) return false
    if (fromParentId === null) return true
    const idx = path.findIndex((node) => node.id === fromParentId)
    return idx >= 0
  })
  return randomPick(paths)
}

export function nodeOnPath(path: MoveNode[], parentId: string | null): MoveNode | null {
  return path.find((node) => node.parentId === parentId) ?? null
}
