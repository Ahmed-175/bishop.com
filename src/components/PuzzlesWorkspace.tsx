import { useEffect, useMemo, useRef, useState } from 'react'
import { Chess } from 'chess.js'
import type { Move, Square } from 'chess.js'
import { createEmptyCard, fsrs, Rating, type Card, type Grade } from 'ts-fsrs'
import Board, { type BoardTheme } from './Board'
import { formatPuzzleThemes, humanizeTag, matchesPuzzleMove, preparePuzzle, puzzleAllTags, type PreparedPuzzle, type PuzzleMode, type PuzzleStatus } from '../lib/puzzles'
import { loadNextPuzzle, loadPuzzleCount, loadPuzzleStatus, savePuzzleAttempt } from '../lib/puzzleStore'
import type { PuzzleAttemptLog, PuzzleCardState } from '../lib/puzzles'

const OPPONENT_DELAY_MS = 450
const SETUP_DELAY_MS = 350

type Feedback = { kind: 'info' | 'correct' | 'wrong'; text: string }
type RatingName = 'again' | 'hard' | 'good' | 'easy'

const RATING_TO_GRADE: Record<RatingName, Grade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
}

type Session = {
  prepared: PreparedPuzzle
  mode: PuzzleMode
  /** index in prepared.solution for the next expected move */
  solutionIndex: number
  /** fen currently shown on board */
  fen: string
  lastMove: { from: string; to: string } | null
  awaitingUser: boolean
  completed: boolean // solved
  failed: boolean // revealed or gave up on this attempt
  mistakes: number
  solvedFirstTry: boolean
  revealed: boolean
  startedAt: number
  finishedAt: number | null
}

function cardFromState(state: PuzzleCardState): Card {
  return {
    due: new Date(state.due),
    stability: state.stability,
    difficulty: state.difficulty,
    elapsed_days: state.elapsedDays,
    scheduled_days: state.scheduledDays,
    reps: state.reps,
    lapses: state.lapses,
    learning_steps: state.learningSteps,
    state: state.state as Card['state'],
    last_review: state.lastReview ? new Date(state.lastReview) : undefined,
  }
}

function stateFromCard(puzzleId: string, card: Card): PuzzleCardState {
  return {
    puzzleId,
    due: card.due.toISOString(),
    state: card.state as number,
    stability: card.stability,
    difficulty: card.difficulty,
    reps: card.reps,
    lapses: card.lapses,
    learningSteps: card.learning_steps,
    lastReview: card.last_review ? card.last_review.toISOString() : null,
    scheduledDays: card.scheduled_days,
    elapsedDays: card.elapsed_days,
  }
}

function logFromFsrs(
  puzzle: { id: string; rating: number },
  log: {
    rating: number
    state: number
    due: Date
    stability: number
    difficulty: number
    elapsed_days: number
    last_elapsed_days: number
    scheduled_days: number
    learning_steps: number
    review: Date
  },
  meta: { result: 'solved' | 'failed'; solvedFirstTry: boolean; mistakes: number; elapsedMs: number; revealed: boolean; mode: PuzzleMode; userLevelBefore: number; userLevelAfter: number },
): PuzzleAttemptLog {
  return {
    puzzleId: puzzle.id,
    rating: puzzle.rating,
    state: log.state as number,
    due: log.due.toISOString(),
    stability: log.stability,
    difficulty: log.difficulty,
    elapsedDays: log.elapsed_days,
    lastElapsedDays: log.last_elapsed_days,
    scheduledDays: log.scheduled_days,
    learningSteps: log.learning_steps,
    review: log.review.toISOString(),
    result: meta.result,
    solvedFirstTry: meta.solvedFirstTry ? 1 : 0,
    mistakes: meta.mistakes,
    elapsedMs: meta.elapsedMs,
    revealed: meta.revealed ? 1 : 0,
    mode: meta.mode,
    userLevelBefore: meta.userLevelBefore,
    userLevelAfter: meta.userLevelAfter,
  }
}

type DifficultyChoice = 'easier' | 'level' | 'harder'

type RunStats = {
  target: number
  attempted: number
  solved: number
  failed: number
  totalMs: number
  perTopic: Record<string, { attempted: number; solved: number; failed: number; ms: number }>
}

function ratingCenterFor(level: number, choice: DifficultyChoice): number {
  return choice === 'easier' ? level - 200 : choice === 'harder' ? level + 200 : level
}

function formatCount(n: number): string {
  if (n >= 10000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

const CATEGORY_KIND_ORDER = ['phase', 'motif', 'mate', 'endgame', 'length', 'opening'] as const
const CATEGORY_KIND_LABELS: Record<string, string> = {
  phase: 'Game phase',
  motif: 'Tactical motifs',
  mate: 'Checkmate patterns',
  endgame: 'Endgame types',
  length: 'Puzzle length',
  opening: 'Openings',
}
const CATEGORY_KIND_CAPS: Record<string, number> = {
  phase: 3,
  motif: 16,
  mate: 12,
  endgame: 6,
  length: 4,
  opening: 14,
}

type Props = { theme: BoardTheme }

export default function PuzzlesWorkspace({ theme }: Props) {
  const [mode, setMode] = useState<PuzzleMode>('new')
  const [status, setStatus] = useState<PuzzleStatus | null>(null)
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [difficulty, setDifficulty] = useState<DifficultyChoice>('level')
  const [sessionTarget, setSessionTarget] = useState<number>(10)
  const [matchCount, setMatchCount] = useState<number | null>(null)
  const [sessionRun, setSessionRun] = useState<RunStats | null>(null)
  const [summary, setSummary] = useState<RunStats | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [recentIds, setRecentIds] = useState<string[]>([])
  const [showSolution, setShowSolution] = useState(false)
  const timerRef = useRef<number | null>(null)
  const sessionRef = useRef<Session | null>(null)
  const statusRef = useRef<PuzzleStatus | null>(null)
  // In-memory FSRS card cache (keeps scheduling correct within a session).
  const puzzleCardCacheRef = useRef<Map<string, PuzzleCardState>>(new Map())
  const sessionRunRef = useRef<RunStats | null>(null)
  const scheduler = useMemo(() => fsrs(), [])

  useEffect(() => { sessionRef.current = session }, [session])
  useEffect(() => { statusRef.current = status }, [status])
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])

  const refreshStatus = async () => {
    const next = await loadPuzzleStatus()
    if (next) {
      setStatus(next)
      statusRef.current = next
    }
    return next
  }

  // Load status once on mount; poll only while the one-time import runs.
  // (Previously this effect depended on the status it set, re-invoking the
  // status IPC in a loop and hammering the main process.)
  useEffect(() => {
    let cancelled = false
    let timer: number | null = null
    let inFlight = false
    const load = async () => {
      if (inFlight) return
      inFlight = true
      try {
        const next = await loadPuzzleStatus()
        if (cancelled || !next) return
        setStatus(next)
        statusRef.current = next
        if (next.importing) timer = window.setTimeout(load, 3000)
      } finally {
        inFlight = false
      }
    }
    void load()
    return () => {
      cancelled = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])

  // Debounced count of puzzles matching the current training selection.
  useEffect(() => {
    if (session !== null || !status?.playable) {
      setMatchCount(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        const result = await loadPuzzleCount({
          mode,
          tags: selectedTags,
          ratingCenter: ratingCenterFor(statusRef.current?.userLevel ?? 1200, difficulty),
          ratingWindow: 250,
        })
        if (!cancelled && result) setMatchCount(result.count)
      })()
    }, 350)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, selectedTags, difficulty, status?.userLevel, status?.playable, session === null])

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const setSessionState = (next: Session | null) => {
    sessionRef.current = next
    setSession(next)
  }

  const applyRun = (next: RunStats | null) => {
    sessionRunRef.current = next
    setSessionRun(next)
  }

  const ensureRunStarted = () => {
    if (!sessionRunRef.current) {
      applyRun({ target: sessionTarget, attempted: 0, solved: 0, failed: 0, totalMs: 0, perTopic: {} })
    }
  }

  const loadPuzzle = async (targetMode: PuzzleMode, overrides?: { tags?: string[] }) => {
    clearTimer()
    setLoading(true)
    setFeedback(null)
    setShowSolution(false)
    const tags = overrides?.tags ?? selectedTags
    const ratingCenter = ratingCenterFor(statusRef.current?.userLevel ?? 1200, difficulty)
    const basePayload = { mode: targetMode, tags, ratingCenter, ratingWindow: 250 }
    try {
      const next = await loadNextPuzzle({ ...basePayload, excludeIds: recentIds })
      if (!next) {
        setFeedback({ kind: 'wrong', text: 'Puzzles are not available in this build.' })
        return
      }
      if (next.error) {
        setFeedback({ kind: 'wrong', text: `Could not load a puzzle: ${next.error}` })
        return
      }
      if (next.importing && !next.puzzle) {
        setFeedback({ kind: 'info', text: 'Importing the puzzle database… this happens once. Please wait a moment.' })
        void refreshStatus()
        return
      }
      if (next.userLevel) {
        setStatus((prev) => prev ? { ...prev, userLevel: next.userLevel, dueCount: next.dueCount, freshCount: next.freshCount, puzzleCount: next.puzzleCount } : prev)
      }
      if (!next.puzzle) {
        setSessionState(null)
        setFeedback({
          kind: 'info',
          text: tags.length > 0
            ? 'No puzzles match these topics at this difficulty. Try “Easier” or clear a topic.'
            : targetMode === 'due'
              ? 'No due puzzles right now. Try New puzzles.'
              : 'No new puzzles found for this level.',
        })
        void refreshStatus()
        return
      }
      const prepared = preparePuzzle(next.puzzle)
      if (!prepared) {
        setRecentIds((prev) => [...prev, next.puzzle!.id].slice(-30))
        const retry = await loadNextPuzzle({ ...basePayload, excludeIds: [...recentIds, next.puzzle.id] })
        const preparedRetry = retry?.puzzle ? preparePuzzle(retry.puzzle) : null
        if (!retry?.puzzle || !preparedRetry) {
          setSessionState(null)
          setFeedback({ kind: 'wrong', text: 'Could not load a valid puzzle (data may be malformed).' })
          return
        }
        if (retry.card) puzzleCardCacheRef.current.set(retry.puzzle.id, retry.card as PuzzleCardState)
        ensureRunStarted()
        startPrepared(preparedRetry, targetMode)
        return
      }
      if (next.card) puzzleCardCacheRef.current.set(next.puzzle.id, next.card as PuzzleCardState)
      ensureRunStarted()
      startPrepared(prepared, targetMode)
    } catch (error) {
      console.error('Failed to load puzzle', error)
      setFeedback({ kind: 'wrong', text: 'Could not load a puzzle. Please try again.' })
    } finally {
      setLoading(false)
    }
  }

  const startPrepared = (prepared: PreparedPuzzle, targetMode: PuzzleMode) => {
    setRecentIds((prev) => [...prev.filter((id) => id !== prepared.puzzle.id), prepared.puzzle.id].slice(-30))
    // Show the initial FEN first, then auto-play the opponent setup move.
    const base: Session = {
      prepared,
      mode: targetMode,
      solutionIndex: 0,
      fen: prepared.puzzle.fen,
      lastMove: null,
      awaitingUser: false,
      completed: false,
      failed: false,
      mistakes: 0,
      solvedFirstTry: true,
      revealed: false,
      startedAt: Date.now(),
      finishedAt: null,
    }
    setSessionState(base)
    const side = prepared.playerColor === 'w' ? 'White' : 'Black'
    setFeedback({ kind: 'info', text: `Find the best move for ${side}.` })

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const current = sessionRef.current
      if (!current || current.prepared.puzzle.id !== prepared.puzzle.id) return
      // Play setup move (opponent's previous move).
      const afterSetup: Session = {
        ...current,
        fen: prepared.startFen,
        lastMove: { from: prepared.setupMove.from, to: prepared.setupMove.to },
        awaitingUser: true,
      }
      setSessionState(afterSetup)
      setFeedback({ kind: 'info', text: `Your turn (${side}). Find the best move.` })
    }, SETUP_DELAY_MS)
  }

  const resetCurrent = () => {
    const current = sessionRef.current
    if (!current) return
    clearTimer()
    startPrepared(current.prepared, current.mode)
  }

  const revealSolution = () => {
    const current = sessionRef.current
    if (!current || current.completed) return
    clearTimer()
    setShowSolution(true)
    setSessionState({
      ...current,
      awaitingUser: false,
      failed: true,
      completed: false,
      revealed: true,
      solvedFirstTry: false,
      finishedAt: current.finishedAt ?? Date.now(),
    })
    const remaining = current.prepared.solution.slice(current.solutionIndex).map((s) => s.san)
    setFeedback({ kind: 'wrong', text: remaining.length > 0 ? `Solution: ${remaining.join(' ')}` : 'Solution revealed.' })
  }

  const handleMove = (move: Move): boolean => {
    const current = sessionRef.current
    if (!current || current.awaitingUser !== true || current.completed || current.failed) return false
    if (timerRef.current !== null) return false
    const expected = current.prepared.solution[current.solutionIndex]
    if (!expected) return false

    // Only accept the expected player's move (solution is linear, alternating player/opponent).
    if (!matchesPuzzleMove(expected, move)) {
      setSessionState({ ...current, mistakes: current.mistakes + 1, solvedFirstTry: false })
      setFeedback({ kind: 'wrong', text: 'Not the solution. Try again, or reveal it.' })
      return false
    }

    const nextIndex = current.solutionIndex + 1
    const afterPlayer: Session = {
      ...current,
      fen: expected.fenAfter,
      lastMove: { from: expected.from, to: expected.to },
      solutionIndex: nextIndex,
      awaitingUser: false,
    }

    // If no more moves, solved.
    if (nextIndex >= current.prepared.solution.length) {
      setSessionState({ ...afterPlayer, completed: true, awaitingUser: false, finishedAt: Date.now() })
      setFeedback({ kind: 'correct', text: current.mistakes === 0 ? 'Correct. Puzzle solved.' : 'Correct. Puzzle solved (with retries).' })
      return true
    }

    // Next is opponent response (auto-play).
    const opponent = current.prepared.solution[nextIndex]
    setSessionState(afterPlayer)
    setFeedback({ kind: 'correct', text: `Correct. ${move.san}` })
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const latest = sessionRef.current
      if (!latest || latest.prepared.puzzle.id !== current.prepared.puzzle.id) return
      if (latest.solutionIndex !== nextIndex) return
      const afterOpponent: Session = {
        ...latest,
        fen: opponent.fenAfter,
        lastMove: { from: opponent.from, to: opponent.to },
        solutionIndex: nextIndex + 1,
        awaitingUser: nextIndex + 1 < latest.prepared.solution.length,
        completed: nextIndex + 1 >= latest.prepared.solution.length,
        finishedAt: nextIndex + 1 >= latest.prepared.solution.length ? Date.now() : latest.finishedAt,
      }
      setSessionState(afterOpponent)
      if (afterOpponent.completed) {
        setFeedback({ kind: 'correct', text: latest.mistakes === 0 ? 'Correct. Puzzle solved.' : 'Correct. Puzzle solved (with retries).' })
      } else {
        setFeedback({ kind: 'info', text: `Opponent played ${opponent.san}. Your move.` })
      }
    }, OPPONENT_DELAY_MS)
    return true
  }

  const handleRate = async (ratingName: RatingName) => {
    const current = sessionRef.current
    if (!current || saving) return
    if (!current.completed && !current.failed) return
    setSaving(true)
    try {
      const now = new Date()
      const existing = puzzleCardCacheRef.current.get(current.prepared.puzzle.id)
      const baseCard = existing ? cardFromState(existing) : createEmptyCard(now)
      const scheduling = scheduler.repeat(baseCard, now)
      const grade = RATING_TO_GRADE[ratingName]
      const result = scheduling[grade]
      const nextCard = stateFromCard(current.prepared.puzzle.id, result.card as Card)
      const attemptMeta = {
        result: current.completed ? 'solved' as const : 'failed' as const,
        solvedFirstTry: current.solvedFirstTry && current.completed,
        mistakes: current.mistakes,
        elapsedMs: Math.max(0, (current.finishedAt ?? Date.now()) - current.startedAt),
        revealed: current.revealed,
        mode: current.mode,
        userLevelBefore: statusRef.current?.userLevel ?? 0,
        userLevelAfter: statusRef.current?.userLevel ?? 0,
      }
      const log = logFromFsrs(
        current.prepared.puzzle,
        result.log as unknown as { rating: number; state: number; due: Date; stability: number; difficulty: number; elapsed_days: number; last_elapsed_days: number; scheduled_days: number; learning_steps: number; review: Date },
        attemptMeta,
      )
      const saved = await savePuzzleAttempt(nextCard, log)
      puzzleCardCacheRef.current.set(current.prepared.puzzle.id, nextCard)
      if (saved?.userLevel) {
        setStatus((prev) => prev ? { ...prev, userLevel: saved.userLevel } : prev)
      }
      await refreshStatus()

      // Record into the focused training run (if any) for the summary.
      let nextRun: RunStats | null = null
      const run = sessionRunRef.current
      if (run) {
        const solved = current.completed
        nextRun = {
          ...run,
          attempted: run.attempted + 1,
          solved: run.solved + (solved ? 1 : 0),
          failed: run.failed + (solved ? 0 : 1),
          totalMs: run.totalMs + attemptMeta.elapsedMs,
          perTopic: { ...run.perTopic },
        }
        for (const tag of puzzleAllTags(current.prepared.puzzle)) {
          const entry = nextRun.perTopic[tag] ?? { attempted: 0, solved: 0, failed: 0, ms: 0 }
          nextRun.perTopic[tag] = {
            attempted: entry.attempted + 1,
            solved: entry.solved + (solved ? 1 : 0),
            failed: entry.failed + (solved ? 0 : 1),
            ms: entry.ms + attemptMeta.elapsedMs,
          }
        }
        applyRun(nextRun)
      }

      setSessionState(null)
      setShowSolution(false)
      if (nextRun && nextRun.attempted >= nextRun.target) {
        applyRun(null)
        setSummary(nextRun)
        setFeedback(null)
        return
      }
      setFeedback({ kind: 'info', text: `Saved (${ratingName}). ${current.completed ? 'Solved.' : 'Recorded as failed.'}` })
      await loadPuzzle(current.mode)
    } catch (error) {
      console.error(error)
      setFeedback({ kind: 'wrong', text: 'Failed to save puzzle result.' })
    } finally {
      setSaving(false)
    }
  }

  const currentPuzzle = session?.prepared.puzzle ?? null
  const boardFen = session?.fen ?? (currentPuzzle?.fen ?? new Chess().fen())
  const boardLastMove = session?.lastMove ? { from: session.lastMove.from as Square, to: session.lastMove.to as Square } : null
  const orientation = session?.prepared.orientation ?? 'white'
  const playerLabel = session ? (session.prepared.playerColor === 'w' ? 'White' : 'Black') : null

  const solutionLine = useMemo(() => {
    if (!session) return ''
    return session.prepared.solution.map((s) => s.san).join(' ')
  }, [session])

  const remainingLine = useMemo(() => {
    if (!session) return ''
    return session.prepared.solution.slice(session.solutionIndex).map((s) => s.san).join(' ')
  }, [session])

  const dueCount = status?.dueCount ?? 0
  const freshCount = status?.freshCount ?? 0
  const puzzleCategories = status?.categories ?? []
  const groupedCategories = CATEGORY_KIND_ORDER
    .map((kind) => ({
      kind,
      label: CATEGORY_KIND_LABELS[kind] ?? kind,
      items: puzzleCategories.filter((c) => c.kind === kind).slice(0, CATEGORY_KIND_CAPS[kind] ?? 12),
    }))
    .filter((group) => group.items.length > 0)
  const recommendations = status?.recommendations ?? []

  const categoryLabelFor = (key: string): string =>
    puzzleCategories.find((c) => c.key === key)?.label ?? humanizeTag(key)

  const summaryDerived = useMemo(() => {
    if (!summary || summary.attempted === 0) return null
    const entries = Object.entries(summary.perTopic)
      .filter(([, v]) => v.attempted > 0)
      .map(([key, v]) => ({ key, ...v, rate: v.solved / v.attempted }))
    const strongest = entries.length > 0
      ? [...entries].sort((a, b) => b.rate - a.rate || b.attempted - a.attempted)[0]
      : null
    const weakest = entries.length > 0
      ? [...entries].sort((a, b) => a.rate - b.rate || b.attempted - a.attempted)[0]
      : null
    return {
      accuracy: Math.round((summary.solved / summary.attempted) * 100),
      avgMs: Math.round(summary.totalMs / summary.attempted),
      strongestLabel: strongest ? categoryLabelFor(strongest.key) : null,
      weakestLabel: weakest ? categoryLabelFor(weakest.key) : null,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary, puzzleCategories])

  const importPct = status && status.totalBytes > 0
    ? Math.min(100, Math.round((status.bytesRead / status.totalBytes) * 100))
    : status && status.importedRows > 0
      ? null
      : null

  const toggleTag = (key: string) => {
    setSelectedTags((prev) => (prev.includes(key) ? prev.filter((t) => t !== key) : [...prev, key].slice(0, 6)))
  }

  const startSmartPick = (key: string) => {
    setSummary(null)
    applyRun(null)
    setSelectedTags([key])
    void loadPuzzle(mode, { tags: [key] })
  }

  return (
    <>
      <div className="board-area">
        <Board
          fen={boardFen}
          lastMove={boardLastMove}
          onMove={session && session.awaitingUser && !session.completed && !session.failed ? handleMove : undefined}
          theme={theme}
          orientation={orientation}
          topLabel={orientation === 'white' ? 'Opponent (Black)' : 'Opponent (White)'}
          topSub={currentPuzzle ? `Puzzle #${currentPuzzle.id} · ${currentPuzzle.rating}` : 'Tactical Training'}
          bottomLabel={orientation === 'white' ? 'You (White)' : 'You (Black)'}
          bottomSub={session ? (session.completed ? 'Solved' : 'Find the best move') : `Level ${status?.userLevel ?? '...'}`}
        />
      </div>

      <aside className="panel review" aria-label="Puzzles">
        <div className="panel-head">
          <div className="panel-title-wrap">
            <span className="panel-title">Tactical Puzzles</span>
          </div>
          <span className="puzzle-level">Level {status?.userLevel ?? '...'}</span>
        </div>

        <div className="puzzle-mode-switch" role="group" aria-label="Puzzle mode">
          <button type="button" aria-pressed={mode === 'new'} onClick={() => setMode('new')}>New</button>
          <button type="button" aria-pressed={mode === 'due'} onClick={() => setMode('due')}>Due ({dueCount})</button>
        </div>

        {!session && (
          <div className="puzzle-training">
            {recommendations.length > 0 && (
              <div className="smart-picks" aria-label="Recommended topics">
                <span className="smart-picks-title">Smart picks for you</span>
                {recommendations.map((rec) => (
                  <button
                    key={rec.key}
                    type="button"
                    className="smart-pick"
                    title={`${rec.reason} · ${rec.count.toLocaleString()} puzzles`}
                    onClick={() => startSmartPick(rec.key)}
                  >
                    <span className="smart-pick-label">{rec.label}</span>
                    <span className="smart-pick-reason">{rec.reason}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="train-controls">
              <div className="puzzle-mode-switch train-difficulty" role="group" aria-label="Difficulty">
                <button type="button" aria-pressed={difficulty === 'easier'} onClick={() => setDifficulty('easier')}>Easier</button>
                <button type="button" aria-pressed={difficulty === 'level'} onClick={() => setDifficulty('level')}>My level</button>
                <button type="button" aria-pressed={difficulty === 'harder'} onClick={() => setDifficulty('harder')}>Harder</button>
              </div>
              <label className="train-size">
                <span>Session</span>
                <select value={sessionTarget} onChange={(e) => setSessionTarget(Number(e.target.value))} aria-label="Session size">
                  <option value={10}>10 puzzles</option>
                  <option value={20}>20 puzzles</option>
                  <option value={30}>30 puzzles</option>
                </select>
              </label>
            </div>

            {status?.playable && (
              <p className="train-match-line" aria-live="polite">
                {selectedTags.length === 0
                  ? matchCount !== null ? `${matchCount.toLocaleString()} puzzles near your level` : 'Counting puzzles…'
                  : matchCount !== null
                    ? `${matchCount.toLocaleString()} puzzles match · ${selectedTags.map((t) => categoryLabelFor(t)).join(' + ')}`
                    : 'Counting matching puzzles…'}
                {selectedTags.length > 0 && (
                  <button type="button" className="train-clear" onClick={() => setSelectedTags([])}>
                    Clear topics
                  </button>
                )}
              </p>
            )}

            {groupedCategories.length > 0 && (
              <div className="cat-groups" aria-label="Puzzle topics">
                {groupedCategories.map((group) => (
                  <div key={group.kind} className="cat-group">
                    <span className="cat-group-label">{group.label}</span>
                    <div className="cat-chips">
                      {group.items.map((cat) => {
                        const active = selectedTags.includes(cat.key)
                        return (
                          <button
                            key={cat.key}
                            type="button"
                            className={`cat-chip${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            title={`${cat.label} · ${cat.count.toLocaleString()} puzzles`}
                            onClick={() => toggleTag(cat.key)}
                          >
                            <span>{cat.label}</span>
                            <span className="cat-chip-count">{formatCount(cat.count)}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="review-scroll scroll-area">
          {!session && (
            <div className="review-body">
              <div className="review-summary-cards">
                <div className="stat-tile">
                  <span className="stat-tile-value">{status ? dueCount : '–'}</span>
                  <span className="stat-tile-label">Due</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{status ? freshCount : '–'}</span>
                  <span className="stat-tile-label">Near level</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{status ? status.stats.streak : '–'}</span>
                  <span className="stat-tile-label">Streak</span>
                </div>
              </div>

              {(status?.error || status?.importError) && (
                <div className="puzzle-error" role="alert">
                  <span>{status.error ?? status.importError}</span>
                  <button type="button" className="review-secondary" onClick={() => void refreshStatus()}>
                    Retry
                  </button>
                </div>
              )}

              {status?.importing && !status.playable && (
                <div className="puzzle-import" aria-live="polite">
                  <span>
                    Importing puzzle database… {importPct !== null ? `${importPct}%` : ''}
                    {status.importedRows > 0 ? ` · ${status.importedRows.toLocaleString()} puzzles` : ''}
                  </span>
                  <span className="puzzle-import-note">This happens once; puzzles will load from the local database afterwards.</span>
                </div>
              )}

              {status?.importing && status.playable && (
                <p className="review-hint">
                  Finishing puzzle indexing in the background — you can train right away.
                  {importPct !== null ? ` Progress: ${importPct}%` : ''}
                  {status.importedRows > 0 ? ` (${status.importedRows.toLocaleString()} rows processed)` : ''}
                </p>
              )}

              {summary && summaryDerived && (
                <div className="session-summary" aria-label="Session summary">
                  <p className="session-summary-title">Session complete</p>
                  <div className="review-stats-grid">
                    <div className="stat-tile">
                      <span className="stat-tile-value">{summary.solved}/{summary.attempted}</span>
                      <span className="stat-tile-label">Solved</span>
                    </div>
                    <div className="stat-tile">
                      <span className="stat-tile-value">{summaryDerived.accuracy}%</span>
                      <span className="stat-tile-label">Accuracy</span>
                    </div>
                    <div className="stat-tile">
                      <span className="stat-tile-value">{(summaryDerived.avgMs / 1000).toFixed(1)}s</span>
                      <span className="stat-tile-label">Avg solving time</span>
                    </div>
                    <div className="stat-tile">
                      <span className="stat-tile-value">{summary.failed}</span>
                      <span className="stat-tile-label">Failed</span>
                    </div>
                  </div>
                  {(summaryDerived.strongestLabel || summaryDerived.weakestLabel) && (
                    <p className="session-summary-topics">
                      {summaryDerived.strongestLabel && <span>Strongest: <strong>{summaryDerived.strongestLabel}</strong></span>}
                      {summaryDerived.weakestLabel && summaryDerived.weakestLabel !== summaryDerived.strongestLabel && (
                        <span>Needs work: <strong>{summaryDerived.weakestLabel}</strong></span>
                      )}
                    </p>
                  )}
                  <div className="session-summary-actions">
                    <button
                      type="button"
                      className="review-primary"
                      onClick={() => {
                        setSummary(null)
                        applyRun(null)
                        void loadPuzzle(mode)
                      }}
                    >
                      Train again
                    </button>
                    <button type="button" className="review-secondary" onClick={() => setSummary(null)}>
                      Done
                    </button>
                  </div>
                </div>
              )}

              <p className="review-hint">
                {!status
                  ? 'Loading puzzles…'
                  : status.error
                    ? 'Puzzle database unavailable — see the message above.'
                    : !status.csvExists && !status.playable
                      ? 'Puzzle database not found. Place lichess_db_puzzle.csv in assets/.'
                      : status.importing && !status.playable
                        ? 'Importing puzzle database…'
                        : mode === 'due'
                          ? `${dueCount} due puzzle${dueCount === 1 ? '' : 's'} available.`
                          : `${freshCount.toLocaleString()} new puzzle${freshCount === 1 ? '' : 's'} near your level.`}
              </p>

              {feedback && <p className={`review-feedback is-${feedback.kind}`}>{feedback.text}</p>}

              <button
                type="button"
                className="review-primary"
                onClick={() => void loadPuzzle(mode)}
                disabled={loading || !status?.playable}
              >
                {loading ? 'Loading…' : mode === 'due' ? 'Start Due Review' : 'Next Puzzle'}
              </button>
            </div>
          )}

          {session && currentPuzzle && (
            <div className="review-body">
              <div className="review-session-head">
                <div className="review-progress">
                  <span>Rating {currentPuzzle.rating}</span>
                  <span>{playerLabel} to move</span>
                </div>
                <p className="review-line-name">{session.completed ? 'Solved' : session.failed ? 'Puzzle' : 'Find the best move'}</p>
                <p className="review-side-note">{formatPuzzleThemes(currentPuzzle) || 'Tactical puzzle'}</p>
                {sessionRun && (
                  <p className="review-side-note">
                    Puzzle {Math.min(sessionRun.attempted + 1, sessionRun.target)} of {sessionRun.target} · {sessionRun.solved} solved
                  </p>
                )}
              </div>

              <p className={`review-feedback is-${feedback?.kind ?? 'info'}`} aria-live="polite">
                {feedback?.text ?? 'Your move.'}
              </p>

              <div className="review-stats-grid">
                <div className="stat-tile">
                  <span className="stat-tile-value">{session.mistakes}</span>
                  <span className="stat-tile-label">Mistakes</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{session.mode === 'due' ? 'Due' : 'New'}</span>
                  <span className="stat-tile-label">Mode</span>
                </div>
              </div>

              {showSolution && (
                <p className="puzzle-solution" aria-label="Solution">
                  <span className="puzzle-solution-label">Solution</span> {solutionLine}
                </p>
              )}

              {!session.completed && !session.failed && (
                <div className="puzzle-actions">
                  <button type="button" className="review-secondary" onClick={resetCurrent}>Retry</button>
                  <button type="button" className="review-secondary" onClick={revealSolution}>Reveal Solution</button>
                </div>
              )}

              {(session.completed || session.failed) && (
                <div className="review-rating">
                  <p className="review-rating-label">Rate This Puzzle (FSRS)</p>
                  <div className="review-rating-buttons">
                    <button type="button" className="review-rate is-again" disabled={saving} onClick={() => void handleRate('again')}>Again</button>
                    <button type="button" className="review-rate is-hard" disabled={saving} onClick={() => void handleRate('hard')}>Hard</button>
                    <button type="button" className="review-rate is-good" disabled={saving} onClick={() => void handleRate('good')}>Good</button>
                    <button type="button" className="review-rate is-easy" disabled={saving} onClick={() => void handleRate('easy')}>Easy</button>
                  </div>
                </div>
              )}

              {(session.completed || session.failed) && !showSolution && remainingLine === '' && null}

              {!session.completed && !session.failed && (
                <button type="button" className="review-secondary" onClick={() => { clearTimer(); setSessionState(null); setShowSolution(false); setFeedback(null); }}>
                  Back
                </button>
              )}
            </div>
          )}
        </div>

        {status && (
          <div className="puzzle-stats-footer">
            <span>{status.stats.totalSolved} solved</span>
            <span>{status.stats.totalFailed} failed</span>
            <span>Streak {status.stats.streak}</span>
          </div>
        )}
      </aside>
    </>
  )
}
