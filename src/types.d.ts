export {}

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

export type ReviewVariationStats = {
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

export type MoveTimingEntry = {
  moveId: string
  moveNumber: number
  turn: 'w' | 'b'
  san: string
  timeMs: number
  mistakes: number
}

export type ReviewAttemptInput = {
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
  moveTimes?: MoveTimingEntry[]
}

export type PuzzleRecord = {
  id: string
  fen: string
  moves: string
  rating: number
  ratingDeviation: number
  popularity: number
  themes: string
  gameUrl: string
}

export type PuzzleStatus = {
  ready: boolean
  csvPath: string
  csvExists: boolean
  csvSize: number
  imported: boolean
  puzzleCount: number
  dueCount: number
  freshCount: number
  userLevel: number
  stats: { totalAttempts: number; totalSolved: number; totalFailed: number; streak: number }
}

export type PuzzleNextResult = {
  puzzle: PuzzleRecord | null
  card: PuzzleCardState | null
  mode: 'new' | 'due'
  userLevel: number
  dueCount: number
  freshCount: number
  puzzleCount: number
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
  result: 'solved' | 'failed'
  solvedFirstTry: number
  mistakes: number
  elapsedMs: number
  revealed: number
  mode: 'new' | 'due'
  userLevelBefore: number
  userLevelAfter: number
}

declare global {
  interface Window {
    desktop?: {
      platform: string
      versions: { electron: string; chrome: string; node: string }
      studies: {
        load: () => Promise<unknown>
        save: (payload: unknown) => Promise<void>
      }
      variations: {
        load: () => Promise<unknown>
        save: (payload: unknown) => Promise<void>
      }
      review: {
        loadCards: () => Promise<unknown>
        loadStats: () => Promise<unknown>
        saveReview: (payload: { card: ReviewCardState; log: ReviewLogEntry; attempt?: ReviewAttemptInput }) => Promise<void>
      }
      reminders: {
        get: () => Promise<unknown>
        set: (payload: {
          enabled?: boolean
          startup?: boolean
          paused?: boolean
          morningTime?: string
          eveningTime?: string
          dailyGoal?: number
        }) => Promise<unknown>
      }
      engine: {
        analyze: (fen: string) => Promise<unknown>
        stop: () => Promise<unknown>
      }
      puzzles: {
        status: () => Promise<unknown>
        next: (payload?: { mode?: 'new' | 'due'; excludeIds?: string[]; tags?: string[]; ratingCenter?: number; ratingWindow?: number }) => Promise<unknown>
        count: (payload?: { mode?: 'new' | 'due'; tags?: string[]; ratingCenter?: number; ratingWindow?: number }) => Promise<unknown>
        saveAttempt: (payload: { card: PuzzleCardState; attempt: PuzzleAttemptLog }) => Promise<unknown>
      }
    }
  }
}
