export type RepertoireSide = 'w' | 'b'

export type Study = {
  id: string
  name: string
  parentId: string | null
  createdAt: string
  /** Which side the player is studying. Defaults to 'w' for existing studies. */
  side?: RepertoireSide
}

export type Variation = {
  id: string
  studyId: string
  name: string
  startFen: string
  createdAt: string
  moves: MoveNode[]
}

// A move node stores the position after the move, linked to its parent.
// `moves` is flat; parentId defines the branching tree.
export type MoveNode = {
  id: string
  parentId: string | null
  san: string
  from: string
  to: string
  promotion?: string
  fen: string
  moveNumber: number
  turn: 'w' | 'b'
  /** Optional PGN comment attached to this move (imported). */
  comment?: string
  /** Optional PGN NAG codes attached to this move (imported), e.g. [1] for $1. */
  nags?: number[]
}

type StoredVariations = {
  version: 1
  variations: Variation[]
}

const VARIATIONS_KEY = 'chess-repertoire:variations:v1'

function isMoveNode(value: unknown): value is MoveNode {
  if (!value || typeof value !== 'object') return false
  const node = value as Record<string, unknown>
  return (
    typeof node.id === 'string' &&
    (node.parentId === null || typeof node.parentId === 'string') &&
    typeof node.san === 'string' &&
    typeof node.from === 'string' &&
    typeof node.to === 'string' &&
    (node.promotion === undefined || typeof node.promotion === 'string') &&
    typeof node.fen === 'string' &&
    typeof node.moveNumber === 'number' &&
    (node.turn === 'w' || node.turn === 'b') &&
    (node.comment === undefined || typeof node.comment === 'string') &&
    (node.nags === undefined || (Array.isArray(node.nags) && node.nags.every((n) => typeof n === 'number')))
  )
}

function isVariation(value: unknown): value is Variation {
  if (!value || typeof value !== 'object') return false
  const variation = value as Record<string, unknown>
  return (
    typeof variation.id === 'string' &&
    typeof variation.studyId === 'string' &&
    typeof variation.name === 'string' &&
    typeof variation.startFen === 'string' &&
    typeof variation.createdAt === 'string' &&
    Array.isArray(variation.moves) &&
    variation.moves.every(isMoveNode)
  )
}

function parseVariations(raw: unknown): Variation[] {
  if (!raw || typeof raw !== 'object') return []
  const data = raw as Partial<StoredVariations>
  if (data.version !== 1 || !Array.isArray(data.variations)) return []
  return data.variations.filter(isVariation)
}

export async function loadVariations(): Promise<Variation[]> {
  if (window.desktop?.variations) {
    try {
      return parseVariations(await window.desktop.variations.load())
    } catch {
      return []
    }
  }
  try {
    return parseVariations(JSON.parse(localStorage.getItem(VARIATIONS_KEY) ?? 'null'))
  } catch {
    return []
  }
}

export function saveVariations(variations: Variation[]): void {
  const payload: StoredVariations = { version: 1, variations }
  if (window.desktop?.variations) {
    void window.desktop.variations.save(payload).catch(console.error)
    return
  }
  localStorage.setItem(VARIATIONS_KEY, JSON.stringify(payload))
}


type StoredStudies = {
  version: 1
  studies: Study[]
}

const STORAGE_KEY = 'chess-repertoire:studies:v1'

function isStudy(value: unknown): value is Study {
  if (!value || typeof value !== 'object') return false
  const study = value as Record<string, unknown>
  return (
    typeof study.id === 'string' &&
    typeof study.name === 'string' &&
    (study.parentId === null || typeof study.parentId === 'string') &&
    typeof study.createdAt === 'string' &&
    (study.side === undefined || study.side === 'w' || study.side === 'b')
  )
}

function normalizeStudy(study: Study): Study {
  return { ...study, side: study.side ?? 'w' }
}

function parse(raw: unknown): Study[] {
  if (!raw || typeof raw !== 'object') return []
  const data = raw as Partial<StoredStudies>
  if (data.version !== 1 || !Array.isArray(data.studies)) return []
  return data.studies.filter(isStudy).map(normalizeStudy)
}

export async function loadStudies(): Promise<Study[]> {
  if (window.desktop?.studies) {
    try {
      return parse(await window.desktop.studies.load())
    } catch {
      return []
    }
  }
  try {
    return parse(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'))
  } catch {
    return []
  }
}

export function saveStudies(studies: Study[]): void {
  const payload: StoredStudies = { version: 1, studies }
  if (window.desktop?.studies) {
    void window.desktop.studies.save(payload).catch(console.error)
    return
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
}
