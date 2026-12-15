import { useEffect, useMemo, useRef, useState } from 'react'
import { Chess } from 'chess.js'
import type { Move, Square } from 'chess.js'
import { createEmptyCard, fsrs, Rating, type Card, type Grade } from 'ts-fsrs'
import Board, { type BoardTheme } from './Board'
import { loadStudies, loadVariations } from '../lib/studies'
import type { MoveNode, RepertoireSide, Study, Variation } from '../lib/studies'
import {
  applyAttemptToStats,
  assessDifficulty,
  buildChildrenIndex,
  computeBaseline,
  eligibleVariationsForScope,
  emptyPerformanceStats,
  matchingUserMove,
  nextStep,
  nodeOnPath,
  pickRandomLinePath,
  pickVariationForSession,
  randomPick,
  type AttemptResultInput,
  type DifficultyAssessment,
  type MoveTimingEntry,
  type RatingName,
  type ReviewCardState,
  type ReviewLogEntry,
  type VariationPerformanceStats,
} from '../lib/review'
import { loadReviewCards, loadReviewStats, saveReviewResult } from '../lib/reviewStore'

const START_FEN = new Chess().fen()
const OPPONENT_DELAY_MS = 450

type Feedback = { kind: 'info' | 'correct' | 'wrong'; text: string }

type Session = {
  variation: Variation & { side: RepertoireSide }
  children: Map<string | null, MoveNode[]>
  /** The concrete line chosen for this session (keeps opponent auto-play consistent). */
  targetPath: MoveNode[]
  cursorId: string | null
  lastMove: MoveNode | null
  awaitingUser: boolean
  completed: boolean
  mistakes: number
  currentMoveMistakes: number
  correct: number
  totalUserMoves: number
  doneUserMoves: number
  /** Timing: measured strictly via monotonic clock while waiting for user moves. */
  startedAt: number
  finishedAt: number | null
  moveStartedPerf: number | null
  totalMoveTimeMs: number
  timedMoveCount: number
  moveTimes: MoveTimingEntry[]
}

function countUserMoves(nodes: MoveNode[], side: RepertoireSide): number {
  return nodes.filter((node) => node.turn === side).length
}

function cardFromState(state: ReviewCardState): Card {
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

function stateFromCard(variationId: string, studyId: string, card: Card): ReviewCardState {
  return {
    variationId,
    studyId,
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
  variationId: string,
  studyId: string,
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
): ReviewLogEntry {
  return {
    variationId,
    studyId,
    rating: log.rating as number,
    state: log.state as number,
    due: log.due.toISOString(),
    stability: log.stability,
    difficulty: log.difficulty,
    elapsedDays: log.elapsed_days,
    lastElapsedDays: log.last_elapsed_days,
    scheduledDays: log.scheduled_days,
    learningSteps: log.learning_steps,
    review: log.review.toISOString(),
  }
}

const RATING_TO_GRADE: Record<RatingName, Grade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
}

type StudyOption = { id: string; label: string }

function depthOf(study: Study, byId: Map<string, Study>): number {
  let depth = 0
  let parentId = study.parentId
  while (parentId && depth < 20) {
    const parent = byId.get(parentId)
    if (!parent) break
    depth += 1
    parentId = parent.parentId
  }
  return depth
}

type ReviewWorkspaceProps = {
  theme: BoardTheme
}

export default function ReviewWorkspace({ theme }: ReviewWorkspaceProps) {
  const [studies, setStudies] = useState<Study[]>([])
  const [variations, setVariations] = useState<Variation[]>([])
  const [cards, setCards] = useState<ReviewCardState[]>([])
  const [perfStats, setPerfStats] = useState<VariationPerformanceStats[]>([])
  const [loaded, setLoaded] = useState(false)
  const [scope, setScope] = useState<'all' | string>('all')
  const [session, setSession] = useState<Session | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [savingRating, setSavingRating] = useState(false)
  const [recentVariationIds, setRecentVariationIds] = useState<string[]>([])
  const [, setTimerTick] = useState(0)
  const timerRef = useRef<number | null>(null)
  const sessionRef = useRef<Session | null>(null)

  const scheduler = useMemo(() => fsrs(), [])

  useEffect(() => {
    sessionRef.current = session
  }, [session])

  // Refresh live clock display strictly while waiting for user input.
  useEffect(() => {
    if (!session || session.completed || !session.awaitingUser || session.moveStartedPerf === null) {
      return
    }
    const id = window.setInterval(() => setTimerTick((t) => t + 1), 150)
    return () => window.clearInterval(id)
  }, [session?.completed, session?.awaitingUser, session?.moveStartedPerf])

  useEffect(() => {
    let cancelled = false
    void Promise.all([loadStudies(), loadVariations(), loadReviewCards(), loadReviewStats()]).then(
      ([studyList, variationList, cardList, statsList]) => {
        if (cancelled) return
        setStudies(studyList)
        setVariations(variationList)
        setCards(cardList)
        setPerfStats(statsList)
        setLoaded(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const studyOptions = useMemo<StudyOption[]>(() => {
    const byId = new Map(studies.map((study) => [study.id, study]))
    return studies.map((study) => ({
      id: study.id,
      label: `${'\u00a0\u00a0'.repeat(depthOf(study, byId))}${study.name}`,
    }))
  }, [studies])

  const cardsByVariationId = useMemo(() => {
    return new Map(cards.map((card) => [card.variationId, card]))
  }, [cards])

  const statsByVariationId = useMemo(() => {
    return new Map(perfStats.map((s) => [s.variationId, s]))
  }, [perfStats])

  const baseline = useMemo(() => computeBaseline(perfStats), [perfStats])

  const difficultyByVariationId = useMemo(() => {
    const map = new Map<string, DifficultyAssessment>()
    for (const v of variations) {
      const stats = statsByVariationId.get(v.id) ?? emptyPerformanceStats(v.id, v.studyId)
      map.set(v.id, assessDifficulty(stats, baseline))
    }
    return map
  }, [variations, statsByVariationId, baseline])

  const eligible = useMemo(
    () => eligibleVariationsForScope(variations, studies, scope),
    [variations, studies, scope],
  )

  const scopedCounts = useMemo(() => {
    const now = Date.now()
    let due = 0
    let fresh = 0
    for (const variation of eligible) {
      const card = cardsByVariationId.get(variation.id)
      if (!card) fresh += 1
      else if (Date.parse(card.due) <= now) due += 1
    }
    return { total: eligible.length, due, fresh }
  }, [eligible, cardsByVariationId])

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

  const pickOpponentNode = (current: Session, options: MoveNode[]): MoveNode | null => {
    const onPath = nodeOnPath(current.targetPath, current.cursorId)
    if (onPath && options.some((n) => n.id === onPath.id)) return onPath
    return randomPick(options)
  }

  const scheduleOpponentStep = (base: Session) => {
    clearTimer()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const current = sessionRef.current
      if (!current || current.completed) return
      if (current.variation.id !== base.variation.id || current.cursorId !== base.cursorId) return

      const step = nextStep(current.children, current.cursorId, current.variation.side)
      if (step.kind === 'opponent-auto' || step.kind === 'opponent-choices') {
        const options = step.kind === 'opponent-auto' ? [step.node] : step.options
        const node = pickOpponentNode(current, options)
        if (!node) {
          setSessionState({
            ...current,
            awaitingUser: false,
            completed: true,
            finishedAt: Date.now(),
            moveStartedPerf: null,
          })
          return
        }

        const after: Session = {
          ...current,
          cursorId: node.id,
          lastMove: node,
          awaitingUser: false,
          moveStartedPerf: null,
        }
        const nextAfter = nextStep(after.children, after.cursorId, after.variation.side)
        if (nextAfter.kind === 'user') {
          setSessionState({
            ...after,
            awaitingUser: true,
            currentMoveMistakes: 0,
            moveStartedPerf: performance.now(),
          })
          setFeedback({ kind: 'info', text: `Opponent played ${node.san}. Your move.` })
          return
        }
        if (nextAfter.kind === 'done') {
          setSessionState({
            ...after,
            awaitingUser: false,
            completed: true,
            finishedAt: Date.now(),
            moveStartedPerf: null,
          })
          setFeedback({ kind: 'correct', text: `Line complete (${node.san}). Rate your recall.` })
          return
        }
        setSessionState(after)
        scheduleOpponentStep(after)
        return
      }

      if (step.kind === 'user') {
        setSessionState({
          ...current,
          awaitingUser: true,
          currentMoveMistakes: 0,
          moveStartedPerf: performance.now(),
        })
        return
      }

      setSessionState({
        ...current,
        awaitingUser: false,
        completed: true,
        finishedAt: Date.now(),
        moveStartedPerf: null,
      })
      setFeedback({ kind: 'correct', text: 'Line complete. Rate your recall.' })
    }, OPPONENT_DELAY_MS)
  }

  const startSessionForVariation = (variation: Variation & { side: RepertoireSide }) => {
    clearTimer()
    const children = buildChildrenIndex(variation.moves)
    const targetPath = pickRandomLinePath(variation.moves, variation.side, null) ?? []
    const totalUserMoves = countUserMoves(targetPath.length > 0 ? targetPath : variation.moves, variation.side)
    const now = Date.now()
    const base: Session = {
      variation,
      children,
      targetPath,
      cursorId: null,
      lastMove: null,
      awaitingUser: false,
      completed: false,
      mistakes: 0,
      currentMoveMistakes: 0,
      correct: 0,
      totalUserMoves,
      doneUserMoves: 0,
      startedAt: now,
      finishedAt: null,
      moveStartedPerf: null,
      totalMoveTimeMs: 0,
      timedMoveCount: 0,
      moveTimes: [],
    }

    const step = nextStep(children, null, variation.side)
    if (step.kind === 'user') {
      const nextSession = { ...base, awaitingUser: true, moveStartedPerf: performance.now() }
      setSessionState(nextSession)
      setFeedback({
        kind: 'info',
        text: `Playing as ${variation.side === 'b' ? 'Black' : 'White'}. Your move.`,
      })
      return
    }

    if (step.kind === 'done') {
      const nextSession = { ...base, completed: true, finishedAt: now }
      setSessionState(nextSession)
      setFeedback({ kind: 'info', text: 'This variation has no moves to review.' })
      return
    }

    // Opponent starts — auto-play after initial position renders (not timed against user).
    setSessionState(base)
    const sideLabel = variation.side === 'b' ? 'Black' : 'White'
    setFeedback({ kind: 'info', text: `Playing as ${sideLabel}. Opponent is moving…` })
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      scheduleOpponentStep(base)
    }, OPPONENT_DELAY_MS)
  }

  const startSession = () => {
    if (eligible.length === 0) {
      setFeedback({ kind: 'info', text: 'No eligible variations in this selection.' })
      return
    }
    const now = Date.now()
    const pick = pickVariationForSession(eligible, cardsByVariationId, now, recentVariationIds, difficultyByVariationId)
    if (!pick.variation) {
      setFeedback({ kind: 'info', text: 'No eligible variations in this selection.' })
      return
    }
    setRecentVariationIds((prev) =>
      [...prev.filter((id) => id !== pick.variation!.id), pick.variation!.id].slice(-8),
    )
    setSavingRating(false)
    startSessionForVariation(pick.variation)
  }

  const endSession = () => {
    clearTimer()
    setSessionState(null)
    setSavingRating(false)
    setFeedback(null)
  }

  const handleMove = (move: Move): boolean => {
    const current = sessionRef.current
    if (!current || current.completed || !current.awaitingUser) return false
    if (timerRef.current !== null) return false

    const step = nextStep(current.children, current.cursorId, current.variation.side)
    if (step.kind !== 'user') return false

    const matched = matchingUserMove(step.options, move)
    if (!matched) {
      const expected = step.options.map((node) => node.san).join(' or ')
      setSessionState({
        ...current,
        mistakes: current.mistakes + 1,
        currentMoveMistakes: current.currentMoveMistakes + 1,
      })
      setFeedback({ kind: 'wrong', text: `Incorrect — expected ${expected}. Try again.` })
      return false
    }

    const moveTimeMs =
      current.moveStartedPerf !== null ? Math.max(0, Math.round(performance.now() - current.moveStartedPerf)) : 0

    let targetPath = current.targetPath
    let totalUserMoves = current.totalUserMoves
    const onPath = nodeOnPath(current.targetPath, current.cursorId)
    if (!onPath || onPath.id !== matched.id) {
      const branchPath = pickRandomLinePath(current.variation.moves, current.variation.side, matched.id)
      if (branchPath) {
        targetPath = branchPath
        totalUserMoves = countUserMoves(branchPath, current.variation.side)
      }
    }

    const timingEntry: MoveTimingEntry = {
      moveId: matched.id,
      moveNumber: matched.moveNumber,
      turn: matched.turn,
      san: matched.san,
      timeMs: moveTimeMs,
      mistakes: current.currentMoveMistakes,
    }

    const afterUser: Session = {
      ...current,
      targetPath,
      totalUserMoves,
      cursorId: matched.id,
      lastMove: matched,
      awaitingUser: false,
      correct: current.correct + 1,
      doneUserMoves: current.doneUserMoves + 1,
      currentMoveMistakes: 0,
      totalMoveTimeMs: current.totalMoveTimeMs + moveTimeMs,
      timedMoveCount: current.timedMoveCount + (current.moveStartedPerf !== null ? 1 : 0),
      moveStartedPerf: null,
      moveTimes: [...current.moveTimes, timingEntry],
    }

    const nextAfter = nextStep(afterUser.children, afterUser.cursorId, afterUser.variation.side)
    if (nextAfter.kind === 'done') {
      setSessionState({
        ...afterUser,
        completed: true,
        awaitingUser: false,
        finishedAt: Date.now(),
        moveStartedPerf: null,
      })
      setFeedback({ kind: 'correct', text: `Correct (${matched.san}). Line complete — rate your recall.` })
      return true
    }

    if (nextAfter.kind === 'user') {
      setSessionState({
        ...afterUser,
        awaitingUser: true,
        currentMoveMistakes: 0,
        moveStartedPerf: performance.now(),
      })
      setFeedback({ kind: 'correct', text: `Correct (${matched.san}). Your move.` })
      return true
    }

    setSessionState(afterUser)
    setFeedback({ kind: 'correct', text: `Correct (${matched.san}). Opponent is moving…` })
    scheduleOpponentStep(afterUser)
    return true
  }

  const handleRate = async (ratingName: RatingName) => {
    const current = sessionRef.current
    if (!current || !current.completed || savingRating) return
    setSavingRating(true)
    try {
      const now = new Date()
      const existing = cardsByVariationId.get(current.variation.id)
      const card = existing ? cardFromState(existing) : createEmptyCard(now)
      const scheduling = scheduler.repeat(card, now)
      const grade = RATING_TO_GRADE[ratingName]
      const result = scheduling[grade]
      const nextState = stateFromCard(
        current.variation.id,
        current.variation.studyId,
        result.card as Card,
      )
      const log = logFromFsrs(
        current.variation.id,
        current.variation.studyId,
        result.log as unknown as {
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
      )

      const totalSolvingTimeMs = Math.max(0, current.totalMoveTimeMs)
      const attempt: AttemptResultInput = {
        variationId: current.variation.id,
        studyId: current.variation.studyId,
        reviewedAt: now.toISOString(),
        totalSolvingTimeMs,
        avgMoveTimeMs: current.timedMoveCount > 0 ? Math.round(current.totalMoveTimeMs / current.timedMoveCount) : 0,
        timedMoveCount: current.timedMoveCount,
        incorrectAttempts: current.mistakes,
        expectedMoves: current.totalUserMoves,
        completed: true,
        failed: ratingName === 'again',
        rating: grade as number,
        moveTimes: current.moveTimes,
      }

      await saveReviewResult(nextState, log, attempt)
      setCards((prev) => {
        const rest = prev.filter((item) => item.variationId !== nextState.variationId)
        return [...rest, nextState]
      })
      setPerfStats((prev) => {
        const prevStats =
          prev.find((s) => s.variationId === attempt.variationId) ??
          emptyPerformanceStats(attempt.variationId, attempt.studyId)
        const nextStats = applyAttemptToStats(prevStats, attempt)
        return [...prev.filter((s) => s.variationId !== attempt.variationId), nextStats]
      })
      clearTimer()
      setSessionState(null)
      setFeedback({
        kind: 'info',
        text: `Saved (${ratingName}). Next due ${new Date(nextState.due).toLocaleDateString()}.`,
      })
    } catch (error) {
      console.error('Failed to save review', error)
      setFeedback({ kind: 'wrong', text: 'Failed to save review rating. Try again.' })
    } finally {
      setSavingRating(false)
    }
  }

  const boardFen = session ? (session.lastMove?.fen ?? session.variation.startFen) : START_FEN
  const boardLastMove = session?.lastMove
    ? { from: session.lastMove.from as Square, to: session.lastMove.to as Square }
    : null
  const boardOrientation = session?.variation.side === 'b' ? 'black' : 'white'

  const sessionTitle = session
    ? studies.find((study) => study.id === session.variation.studyId)?.name ?? 'Study'
    : null

  const liveCurrentMoveMs =
    session && !session.completed && session.awaitingUser && session.moveStartedPerf !== null
      ? Math.max(0, performance.now() - session.moveStartedPerf)
      : 0
  const liveTotalMs = session ? session.totalMoveTimeMs + liveCurrentMoveMs : 0
  const sessionAvgMs =
    session && session.timedMoveCount > 0
      ? session.totalMoveTimeMs / session.timedMoveCount
      : 0
  const sessionErrorRate =
    session && session.timedMoveCount + session.mistakes > 0
      ? Math.round((session.mistakes / (session.timedMoveCount + session.mistakes)) * 100)
      : 0

  return (
    <>
      <div className="board-area">
        <Board
          fen={boardFen}
          lastMove={boardLastMove}
          onMove={session && !session.completed && session.awaitingUser ? handleMove : undefined}
          theme={theme}
          orientation={boardOrientation}
          topLabel={boardOrientation === 'white' ? 'Opponent (Black)' : 'Opponent (White)'}
          topSub={session ? sessionTitle ?? undefined : 'Repertoire Review'}
          bottomLabel={boardOrientation === 'white' ? 'You (White)' : 'You (Black)'}
          bottomSub={session ? session.variation.name : 'Select a scope and start review'}
        />
      </div>

      <aside className="panel review" aria-label="Review session">
        <div className="panel-head">
          <div className="panel-title-wrap">
            <span className="panel-title">Repertoire Review</span>
          </div>
          {loaded && (
            <span className="variation-sub-meta">
              {scopedCounts.due} due · {scopedCounts.fresh} new
            </span>
          )}
        </div>

        <div className="review-scroll scroll-area">
          <label className="review-scope">
            <span className="review-scope-label">Study Scope</span>
            <select
              value={scope}
              onChange={(event) => setScope(event.target.value)}
              disabled={Boolean(session) && !session?.completed}
            >
              <option value="all">Entire repertoire</option>
              {studyOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          {!session && (
            <div className="review-body">
              <div className="review-summary-cards">
                <div className="stat-tile">
                  <span className="stat-tile-value">{loaded ? scopedCounts.due : '–'}</span>
                  <span className="stat-tile-label">Due now</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{loaded ? scopedCounts.fresh : '–'}</span>
                  <span className="stat-tile-label">New lines</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{loaded ? scopedCounts.total : '–'}</span>
                  <span className="stat-tile-label">Total lines</span>
                </div>
              </div>

              {!loaded ? (
                <p className="review-hint">Loading repertoire…</p>
              ) : studies.length === 0 ? (
                <p className="review-hint">Create a study and add variations in Repertoire first.</p>
              ) : eligible.length === 0 ? (
                <p className="review-hint">No variations with player moves in this selection.</p>
              ) : null}

              {feedback && <p className={`review-feedback is-${feedback.kind}`}>{feedback.text}</p>}

              <button
                type="button"
                className="review-primary"
                onClick={startSession}
                disabled={!loaded || eligible.length === 0}
              >
                {scopedCounts.due > 0 ? 'Review Due Variation' : 'Start Review'}
              </button>

              <p className="review-hint">
                FSRS prioritizes due lines and elevates your personally difficult or frequently forgotten variations. Timer pauses during opponent auto-moves.
              </p>
            </div>
          )}

          {session && (
            <div className="review-body">
              <div className="review-session-head">
                <div className="review-progress">
                  <span>{sessionTitle}</span>
                  <span>
                    {session.doneUserMoves} / {session.totalUserMoves} moves
                  </span>
                </div>
                <p className="review-line-name" title={session.variation.name}>
                  {session.variation.name}
                </p>
                <p className="review-side-note">
                  Playing as {session.variation.side === 'b' ? 'Black' : 'White'}
                </p>
              </div>

              <div className="review-progress-bar" aria-hidden="true">
                <div
                  className="review-progress-fill"
                  style={{
                    width: `${
                      session.totalUserMoves > 0
                        ? Math.min(100, Math.round((session.doneUserMoves / session.totalUserMoves) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>

              <p className={`review-feedback is-${feedback?.kind ?? 'info'}`} aria-live="polite">
                {feedback?.text ?? 'Your move.'}
              </p>

              <div className="review-stats-grid">
                <div className="stat-tile">
                  <span className="stat-tile-value">{(liveTotalMs / 1000).toFixed(1)}s</span>
                  <span className="stat-tile-label">
                    {session.awaitingUser && !session.completed ? 'Thinking time (active)' : 'Total solving time'}
                  </span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">
                    {session.timedMoveCount > 0 ? `${(sessionAvgMs / 1000).toFixed(1)}s` : '–'}
                  </span>
                  <span className="stat-tile-label">Avg per move</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{session.mistakes}</span>
                  <span className="stat-tile-label">Mistakes</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{sessionErrorRate}%</span>
                  <span className="stat-tile-label">Error rate</span>
                </div>
              </div>

              {session.completed && session.moveTimes.length > 0 && (
                <div className="move-times-box">
                  <span className="move-times-title">Move Thinking Times</span>
                  <div className="move-times-list">
                    {session.moveTimes.map((m) => (
                      <span
                        key={m.moveId}
                        className={`move-time-chip${m.mistakes > 0 ? ' has-mistake' : ''}`}
                      >
                        {m.moveNumber}
                        {m.turn === 'w' ? '.' : '...'} {m.san} · {(m.timeMs / 1000).toFixed(1)}s
                        {m.mistakes > 0 ? ` (${m.mistakes} err)` : ''}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {session.completed && (() => {
                const prevStats =
                  statsByVariationId.get(session.variation.id) ??
                  emptyPerformanceStats(session.variation.id, session.variation.studyId)
                const projected = applyAttemptToStats(prevStats, {
                  variationId: session.variation.id,
                  studyId: session.variation.studyId,
                  reviewedAt: new Date().toISOString(),
                  totalSolvingTimeMs: Math.max(0, session.totalMoveTimeMs),
                  avgMoveTimeMs:
                    session.timedMoveCount > 0
                      ? Math.round(session.totalMoveTimeMs / session.timedMoveCount)
                      : 0,
                  timedMoveCount: session.timedMoveCount,
                  incorrectAttempts: session.mistakes,
                  expectedMoves: session.totalUserMoves,
                  completed: true,
                  failed: false,
                  rating: 0,
                })
                const diff = assessDifficulty(projected, baseline)
                const histSuccess = Math.round(diff.successRate * 100)
                return (
                  <div className="review-difficulty-card">
                    <div className="review-difficulty-top">
                      <span className={`difficulty-badge is-${diff.label}`}>
                        {diff.label === 'provisional' ? 'Provisional' : diff.label}
                      </span>
                      <span className="variation-sub-meta">
                        {projected.attempts} attempt{projected.attempts === 1 ? '' : 's'} · {histSuccess}% recall
                      </span>
                    </div>
                    <span className="review-difficulty-note">
                      {diff.label === 'provisional'
                        ? 'Provisional until at least 3 attempts and 4 timed moves are recorded.'
                        : `Personal recall: ${diff.reasons.join(' · ')}.`}
                    </span>
                  </div>
                )
              })()}

              {session.completed && (
                <div className="review-rating">
                  <p className="review-rating-label">Rate Your Recall (FSRS)</p>
                  <div className="review-rating-buttons">
                    <button
                      type="button"
                      className="review-rate is-again"
                      disabled={savingRating}
                      onClick={() => void handleRate('again')}
                    >
                      Again
                    </button>
                    <button
                      type="button"
                      className="review-rate is-hard"
                      disabled={savingRating}
                      onClick={() => void handleRate('hard')}
                    >
                      Hard
                    </button>
                    <button
                      type="button"
                      className="review-rate is-good"
                      disabled={savingRating}
                      onClick={() => void handleRate('good')}
                    >
                      Good
                    </button>
                    <button
                      type="button"
                      className="review-rate is-easy"
                      disabled={savingRating}
                      onClick={() => void handleRate('easy')}
                    >
                      Easy
                    </button>
                  </div>
                </div>
              )}

              {!session.completed ? (
                <button type="button" className="review-secondary" onClick={endSession}>
                  End Session
                </button>
              ) : (
                <button
                  type="button"
                  className="review-secondary"
                  onClick={endSession}
                  disabled={savingRating}
                >
                  Skip Rating
                </button>
              )}
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
