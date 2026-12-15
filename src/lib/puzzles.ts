import { Chess } from 'chess.js'

export type PuzzleMode = 'new' | 'due'
export type PuzzleResult = 'solved' | 'failed'

export type Puzzle = {
  id: string
  fen: string
  moves: string // UCI moves space-separated; first is opponent setup move (Lichess convention)
  rating: number
  ratingDeviation: number
  popularity: number
  themes: string
  gameUrl: string
  openingTags: string
  moveCount: number
}

export type PuzzleCategory = {
  key: string
  kind: string
  label: string
  count: number
}

export type PuzzleRecommendation = {
  key: string
  kind: string
  label: string
  count: number
  reason: string
}

export type PuzzleTopicStat = {
  topicKey: string
  attempts: number
  solved: number
  failed: number
  totalTimeMs: number
  totalMistakes: number
  lastPracticed: string | null
}

export type PuzzleStatus = {
  ready: boolean
  playable: boolean
  importing: boolean
  phase: 'idle' | 'importing' | 'indexing' | 'ready' | 'error'
  importedRows: number
  bytesRead: number
  totalBytes: number
  importError: string | null
  error: string | null
  csvPath: string
  csvExists: boolean
  csvSize: number
  imported: boolean
  puzzleCount: number
  dueCount: number
  freshCount: number
  userLevel: number
  categories: PuzzleCategory[]
  recommendations: PuzzleRecommendation[]
  topicStats: PuzzleTopicStat[]
  stats: { totalAttempts: number; totalSolved: number; totalFailed: number; streak: number }
}

export type PuzzleNext = {
  puzzle: Puzzle | null
  card: PuzzleCardState | null
  mode: PuzzleMode
  userLevel: number
  dueCount: number
  freshCount: number
  puzzleCount: number
  importing?: boolean
  error?: string | null
}

export type PuzzleCardState = {
  puzzleId: string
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

export type PuzzleAttemptLog = {
  puzzleId: string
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
  result: PuzzleResult
  solvedFirstTry: number
  mistakes: number
  elapsedMs: number
  revealed: number
  mode: PuzzleMode
  userLevelBefore: number
  userLevelAfter: number
}

export type PuzzleStep = {
  from: string
  to: string
  promotion?: string
  san: string
  fenAfter: string
}

export type PreparedPuzzle = {
  puzzle: Puzzle
  /** Position after opponent's setup move (the position the user must solve from). */
  startFen: string
  /** The opponent setup move (played automatically). */
  setupMove: PuzzleStep
  /** Remaining solution moves, starting with the user's first move. */
  solution: PuzzleStep[]
  /** Whose turn it is for the solver (after setup move). */
  playerColor: 'w' | 'b'
  orientation: 'white' | 'black'
}

export function parseUciMove(uci: string): { from: string; to: string; promotion?: string } | null {
  const m = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci.trim())
  if (!m) return null
  return { from: m[1], to: m[2], promotion: m[3] }
}

export function preparePuzzle(puzzle: Puzzle): PreparedPuzzle | null {
  const game = new Chess()
  try {
    game.load(puzzle.fen)
  } catch {
    return null
  }
  const uciMoves = puzzle.moves.trim().split(/\s+/).filter(Boolean)
  if (uciMoves.length < 2) return null // need at least setup + one player move

  const parsed = uciMoves.map(parseUciMove)
  if (parsed.some((m) => !m)) return null

  const steps: PuzzleStep[] = []
  for (const move of parsed as Array<{ from: string; to: string; promotion?: string }>) {
    let result
    try {
      result = game.move({ from: move.from, to: move.to, promotion: move.promotion })
    } catch {
      return null
    }
    steps.push({
      from: result.from,
      to: result.to,
      promotion: result.promotion,
      san: result.san,
      fenAfter: result.after,
    })
  }

  const [setupMove, ...solution] = steps
  if (!setupMove || solution.length === 0) return null
  const playerColor = solution[0].san ? (setupMove.fenAfter.split(' ')[1] as 'w' | 'b') : (game.turn() as 'w' | 'b')
  // player is the side to move after setup
  const turnAfterSetup = setupMove.fenAfter.split(' ')[1] === 'b' ? 'b' : 'w'
  return {
    puzzle,
    startFen: setupMove.fenAfter,
    setupMove,
    solution,
    playerColor: turnAfterSetup,
    orientation: turnAfterSetup === 'b' ? 'black' : 'white',
  }
}

export function matchesPuzzleMove(
  expected: PuzzleStep,
  move: { from: string; to: string; promotion?: string | null },
): boolean {
  return (
    move.from === expected.from &&
    move.to === expected.to &&
    (move.promotion ?? null) === (expected.promotion ?? null)
  )
}

export function puzzleThemes(puzzle: Puzzle): string[] {
  return puzzle.themes
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

export function formatPuzzleThemes(puzzle: Puzzle, limit = 4): string {
  return puzzleThemes(puzzle).slice(0, limit).join(' · ')
}

export function puzzleOpeningTags(puzzle: Puzzle): string[] {
  return (puzzle.openingTags ?? '')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

export function puzzleAllTags(puzzle: Puzzle): string[] {
  return [...new Set([...puzzleThemes(puzzle), ...puzzleOpeningTags(puzzle)])]
}

export function humanizeTag(tag: string): string {
  const special: Record<string, string> = {
    oneMove: 'One-move',
    short: 'Short',
    long: 'Long',
    veryLong: 'Very long',
    mate: 'Checkmate',
    rookEndgame: 'Rook endgame',
    pawnEndgame: 'Pawn endgame',
    bishopEndgame: 'Bishop endgame',
    knightEndgame: 'Knight endgame',
    queenEndgame: 'Queen endgame',
    queenRookEndgame: 'Queen & Rook endgame',
    discoveredAttack: 'Discovered attack',
    doubleCheck: 'Double check',
    exposedKing: 'Exposed king',
    hangingPiece: 'Hanging piece',
    trappedPiece: 'Trapped piece',
    backRankMate: 'Back rank mate',
    smotheredMate: 'Smothered mate',
    arabianMate: 'Arabian mate',
    anastasiasMate: "Anastasia's mate",
    bodensMate: "Boden's mate",
    hookMate: 'Hook mate',
    dovetailMate: 'Dovetail mate',
    operaMate: 'Opera mate',
    pillsburysMate: "Pillsbury's mate",
    killBoxMate: 'Kill box mate',
    vukovicMate: 'Vukovic mate',
    xRayAttack: 'X-Ray attack',
    enPassant: 'En passant',
    kingsideAttack: 'Kingside attack',
    queensideAttack: 'Queenside attack',
  }
  if (special[tag]) return special[tag]
  const mate = /^mateIn(\d+)$/.exec(tag)
  if (mate) return `Mate in ${mate[1]}`
  const spaced = tag.replace(/_/g, ' — ').replace(/([a-z])([A-Z])/g, '$1 $2').trim()
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : tag
}
