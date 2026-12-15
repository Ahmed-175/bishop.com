import { useEffect, useMemo, useRef, useState } from 'react'
import { Chess } from 'chess.js'
import type { Move, Square } from 'chess.js'
import { createEmptyCard, fsrs, Rating, type Card, type Grade } from 'ts-fsrs'
import Board, { type BoardTheme } from './Board'
import { formatPuzzleThemes, matchesPuzzleMove, preparePuzzle, type PreparedPuzzle, type PuzzleMode, type PuzzleStatus } from '../lib/puzzles'
import { loadNextPuzzle, loadPuzzleStatus, savePuzzleAttempt } from '../lib/puzzleStore'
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

type Props = { theme: BoardTheme }

export default function PuzzlesWorkspace({ theme }: Props) {
  const [mode, setMode] = useState<PuzzleMode>('new')
  const [status, setStatus] = useState<PuzzleStatus | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [recentIds, setRecentIds] = useState<string[]>([])
  const [showSolution, setShowSolution] = useState(false)
  const timerRef = useRef<number | null>(null)
  const sessionRef = useRef<Session | null>(null)
  const statusRef = useRef<PuzzleStatus | null>(null)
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

  useEffect(() => {
    void refreshStatus()
  }, [])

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

  const loadPuzzle = async (targetMode: PuzzleMode) => {
    clearTimer()
    setLoading(true)
    setFeedback(null)
    setShowSolution(false)
    try {
      const next = await loadNextPuzzle({ mode: targetMode, excludeIds: recentIds })
      if (!next) {
        setFeedback({ kind: 'wrong', text: 'Puzzles are not available in this build.' })
        return
      }
      if (next.userLevel) {
        setStatus((prev) => prev ? { ...prev, userLevel: next.userLevel, dueCount: next.dueCount, freshCount: next.freshCount, puzzleCount: next.puzzleCount } : prev)
      }
      if (!next.puzzle) {
        setSessionState(null)
        setFeedback({ kind: 'info', text: targetMode === 'due' ? 'No due puzzles right now. Try New puzzles.' : 'No new puzzles found for this level.' })
        void refreshStatus()
        return
      }
      const prepared = preparePuzzle(next.puzzle)
      if (!prepared) {
        setRecentIds((prev) => [...prev, next.puzzle!.id].slice(-30))
        const retry = await loadNextPuzzle({ mode: targetMode, excludeIds: [...recentIds, next.puzzle.id] })
        const preparedRetry = retry?.puzzle ? preparePuzzle(retry.puzzle) : null
        if (!retry?.puzzle || !preparedRetry) {
          setSessionState(null)
          setFeedback({ kind: 'wrong', text: 'Could not load a valid puzzle (data may be malformed).' })
          return
        }
        if (retry.card) puzzleCardCacheRef.current.set(retry.puzzle.id, retry.card as PuzzleCardState)
        startPrepared(preparedRetry, targetMode)
        return
      }
      if (next.card) puzzleCardCacheRef.current.set(next.puzzle.id, next.card as PuzzleCardState)
      startPrepared(prepared, targetMode)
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
      setSessionState(null)
      setShowSolution(false)
      setFeedback({ kind: 'info', text: `Saved (${ratingName}). ${current.completed ? 'Solved.' : 'Recorded as failed.'}` })
      await loadPuzzle(current.mode)
    } catch (error) {
      console.error(error)
      setFeedback({ kind: 'wrong', text: 'Failed to save puzzle result.' })
    } finally {
      setSaving(false)
    }
  }

  // in-memory FSRS card cache (keeps scheduling correct within a session; server remains source of truth for due list)
  const puzzleCardCacheRef = useRef<Map<string, PuzzleCardState>>(new Map())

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

  return (
    <>
      <div className="board-area">
        <Board
          fen={boardFen}
          lastMove={boardLastMove}
          onMove={session && session.awaitingUser && !session.completed && !session.failed ? handleMove : undefined}
          theme={theme}
          orientation={orientation}
        />
      </div>

      <aside className="review" aria-label="Puzzles">
        <div className="review-head">
          <span className="studies-title">Puzzles</span>
          <span className="puzzle-level">Level {status?.userLevel ?? '...'}</span>
        </div>

        <div className="puzzle-mode-switch" role="group" aria-label="Puzzle mode">
          <button type="button" aria-pressed={mode === 'new'} onClick={() => setMode('new')}>New</button>
          <button type="button" aria-pressed={mode === 'due'} onClick={() => setMode('due')}>Due ({dueCount})</button>
        </div>

        {!session && (
          <>
            <p className="panel-empty">
              {!status
                ? 'Loading puzzles...'
                : !status.csvExists
                  ? 'Puzzle database not found. Place lichess_db_puzzle.csv in assets/.'
                  : status.puzzleCount === 0
                    ? 'Importing puzzle database...'
                    : mode === 'due'
                      ? `${dueCount} due puzzle${dueCount === 1 ? '' : 's'} available.`
                      : `${freshCount} new puzzle${freshCount === 1 ? '' : 's'} near your level.`}
            </p>
            {status && status.csvExists && (
              <p className="review-hint">Rated by Lichess puzzle rating. Your level adapts from results.</p>
            )}
            {feedback && <p className={`review-feedback is-${feedback.kind}`}>{feedback.text}</p>}
            <button
              type="button"
              className="review-primary"
              onClick={() => void loadPuzzle(mode)}
              disabled={loading || !status?.csvExists}
            >
              {loading ? 'Loading...' : mode === 'due' ? 'Start due review' : 'Next puzzle'}
            </button>
          </>
        )}

        {session && currentPuzzle && (
          <>
            <div className="review-progress">
              <span>Puzzle rating {currentPuzzle.rating}</span>
              <span>{playerLabel} to move</span>
            </div>
            <p className="review-line-name puzzle-title">{session.completed ? 'Solved' : session.failed ? 'Puzzle' : 'Find the best move'}</p>
            <p className="review-side-note puzzle-meta">{formatPuzzleThemes(currentPuzzle) || 'Tactical puzzle'}</p>

            <p className={`review-feedback is-${feedback?.kind ?? 'info'}`} aria-live="polite">
              {feedback?.text ?? 'Your move.'}
            </p>

            <div className="review-stats">
              <span>Mistakes: {session.mistakes}</span>
              <span>Mode: {session.mode === 'due' ? 'Due review' : 'New'}</span>
            </div>

            {showSolution && (
              <p className="puzzle-solution" aria-label="Solution">
                <span className="puzzle-solution-label">Solution</span> {solutionLine}
              </p>
            )}

            {!session.completed && !session.failed && (
              <div className="puzzle-actions">
                <button type="button" className="review-secondary" onClick={resetCurrent}>Retry</button>
                <button type="button" className="review-secondary" onClick={revealSolution}>Reveal solution</button>
              </div>
            )}

            {(session.completed || session.failed) && (
              <div className="review-rating">
                <p className="review-rating-label">Rate this puzzle</p>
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
              <button type="button" className="review-secondary puzzle-skip" onClick={() => { clearTimer(); setSessionState(null); setShowSolution(false); setFeedback(null); }}>
                Back
              </button>
            )}
          </>
        )}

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
