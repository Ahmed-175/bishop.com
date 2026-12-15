import { applyAttemptToStats, emptyPerformanceStats, type AttemptResultInput, type ReviewCardState, type ReviewLogEntry, type VariationPerformanceStats } from './review'

const CARDS_KEY = 'chess-repertoire:review-cards:v1'
const LOGS_KEY = 'chess-repertoire:review-logs:v1'
const STATS_KEY = 'chess-repertoire:review-stats:v1'

function isCard(value: unknown): value is ReviewCardState {
  if (!value || typeof value !== 'object') return false
  const card = value as Record<string, unknown>
  return (
    typeof card.variationId === 'string' &&
    typeof card.studyId === 'string' &&
    typeof card.due === 'string' &&
    typeof card.state === 'number' &&
    typeof card.stability === 'number' &&
    typeof card.difficulty === 'number' &&
    typeof card.reps === 'number' &&
    typeof card.lapses === 'number' &&
    typeof card.learningSteps === 'number' &&
    (card.lastReview === null || typeof card.lastReview === 'string') &&
    typeof card.scheduledDays === 'number' &&
    typeof card.elapsedDays === 'number'
  )
}

function parseCards(raw: unknown): ReviewCardState[] {
  if (Array.isArray(raw)) return raw.filter(isCard)
  if (!raw || typeof raw !== 'object') return []
  const data = raw as { cards?: unknown }
  return Array.isArray(data.cards) ? data.cards.filter(isCard) : []
}

export async function loadReviewCards(): Promise<ReviewCardState[]> {
  if (window.desktop?.review) {
    try {
      return parseCards(await window.desktop.review.loadCards())
    } catch {
      return []
    }
  }
  try {
    return parseCards(JSON.parse(localStorage.getItem(CARDS_KEY) ?? 'null'))
  } catch {
    return []
  }
}

export async function saveReviewResult(card: ReviewCardState, log: ReviewLogEntry, attempt?: AttemptResultInput): Promise<void> {
  if (window.desktop?.review) {
    await window.desktop.review.saveReview({ card, log, attempt })
    return
  }
  // Browser fallback (dev only): mirror the SQLite shape in localStorage.
  const cards = parseCards(JSON.parse(localStorage.getItem(CARDS_KEY) ?? 'null'))
  const nextCards = [...cards.filter((item) => item.variationId !== card.variationId), card]
  localStorage.setItem(CARDS_KEY, JSON.stringify(nextCards))
  const logsRaw = JSON.parse(localStorage.getItem(LOGS_KEY) ?? '[]')
  const logs = Array.isArray(logsRaw) ? logsRaw : []
  logs.push(log)
  localStorage.setItem(LOGS_KEY, JSON.stringify(logs))
  if (attempt) {
    const statsRaw = JSON.parse(localStorage.getItem(STATS_KEY) ?? '[]')
    const existingStats = Array.isArray(statsRaw) ? (statsRaw.filter(isStats) as VariationPerformanceStats[]) : []
    const prev = existingStats.find((s) => s.variationId === attempt.variationId) ?? emptyPerformanceStats(attempt.variationId, attempt.studyId)
    const updated = applyAttemptToStats(prev, attempt)
    localStorage.setItem(STATS_KEY, JSON.stringify([...existingStats.filter((s) => s.variationId !== attempt.variationId), updated]))
  }
}


function isStats(value: unknown): value is VariationPerformanceStats {
  if (!value || typeof value !== 'object') return false
  const s = value as Record<string, unknown>
  return typeof s.variationId === 'string' && typeof s.studyId === 'string' && typeof s.attempts === 'number'
}

export async function loadReviewStats(): Promise<VariationPerformanceStats[]> {
  if (window.desktop?.review?.loadStats) {
    try {
      const raw = await window.desktop.review.loadStats()
      return Array.isArray(raw) ? (raw.filter(isStats) as VariationPerformanceStats[]) : []
    } catch {
      return []
    }
  }
  try {
    const raw = JSON.parse(localStorage.getItem(STATS_KEY) ?? '[]')
    return Array.isArray(raw) ? (raw.filter(isStats) as VariationPerformanceStats[]) : []
  } catch {
    return []
  }
}
