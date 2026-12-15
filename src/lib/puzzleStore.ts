import type { PuzzleAttemptLog, PuzzleCardState, PuzzleNext, PuzzleStatus } from './puzzles'

export async function loadPuzzleStatus(): Promise<PuzzleStatus | null> {
  if (!window.desktop?.puzzles) return null
  try {
    return (await window.desktop.puzzles.status()) as PuzzleStatus
  } catch (error) {
    console.error('Failed to load puzzle status', error)
    return null
  }
}

export async function loadNextPuzzle(payload: { mode: 'new' | 'due'; excludeIds?: string[] }): Promise<PuzzleNext | null> {
  if (!window.desktop?.puzzles) return null
  try {
    return (await window.desktop.puzzles.next(payload)) as PuzzleNext
  } catch (error) {
    console.error('Failed to load next puzzle', error)
    return null
  }
}

export async function savePuzzleAttempt(card: PuzzleCardState, attempt: PuzzleAttemptLog): Promise<{ userLevel: number } | null> {
  if (!window.desktop?.puzzles) return null
  try {
    return (await window.desktop.puzzles.saveAttempt({ card, attempt })) as { userLevel: number }
  } catch (error) {
    console.error('Failed to save puzzle attempt', error)
    throw error
  }
}
