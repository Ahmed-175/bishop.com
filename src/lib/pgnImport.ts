import { Chess } from 'chess.js'
import { parseGames } from '@mliebelt/pgn-parser'
import type { MoveNode } from './studies'

export type PgnImportGame = {
  index: number
  headers: Record<string, string>
  name: string
  result: string
  startFen: string
  moves: MoveNode[]
  moveCount: number
  variationCount: number
  previewLines: string[]
  errors: string[]
  valid: boolean
}

export type PgnImportResult = {
  games: PgnImportGame[]
  errors: string[]
}

type PgnMoveLike = {
  notation?: { notation?: string } | null
  variations?: PgnMoveLike[][] | null
  nag?: string[] | null
  commentAfter?: string | null
  commentBefore?: string | null
  commentDiag?: { comment?: string } | null
}

type ParsedGameLike = {
  tags?: Record<string, unknown>
  gameComment?: { comment?: string } | string | null
  moves?: PgnMoveLike[]
}

type LocalNode = {
  data: Omit<MoveNode, 'id' | 'parentId'>
  main: LocalNode | null
  variations: LocalNode[]
}

const PREVIEW_LINE_LIMIT = 150

function cloneChess(chess: Chess): Chess {
  return new Chess(chess.fen())
}

function normalizeHeaders(tags: Record<string, unknown> | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!tags) return headers
  for (const [key, value] of Object.entries(tags)) {
    if (key === 'messages') continue
    if (typeof value === 'string') headers[key] = value
    else if (value && typeof value === 'object' && 'value' in value) headers[key] = String((value as { value: unknown }).value ?? '')
    else if (value != null) headers[key] = String(value)
  }
  return headers
}

function buildChain(moves: PgnMoveLike[], chessAtParent: Chess, context: string): LocalNode[] {
  const chess = cloneChess(chessAtParent)
  const chain: LocalNode[] = []

  for (const parsedMove of moves) {
    const rawSan = parsedMove.notation?.notation?.trim() ?? ''
    if (!rawSan) {
      throw new Error(`Empty move notation in ${context}.`)
    }
    const cleanSan = rawSan.replace(/[!?]+$/, '')
    const chessBeforeMove = cloneChess(chess)
    let played
    try {
      played = chess.move(cleanSan)
    } catch {
      throw new Error(`Illegal move "${rawSan}" in ${context} (position: ${chess.fen()}).`)
    }

    const comment =
      parsedMove.commentAfter ?? parsedMove.commentBefore ?? parsedMove.commentDiag?.comment ?? undefined
    const nags = (parsedMove.nag ?? [])
      .map((n) => Number.parseInt(String(n).replace('$', ''), 10))
      .filter((n) => Number.isFinite(n))

    const node: LocalNode = {
      data: {
        san: played.san,
        from: played.from,
        to: played.to,
        promotion: played.promotion,
        fen: played.after,
        moveNumber: Number(played.before.split(' ')[5]) || 1,
        turn: played.color,
        ...(comment ? { comment } : {}),
        ...(nags.length > 0 ? { nags } : {}),
      },
      main: null,
      variations: [],
    }

    // Variations attached to this parsed move are alternative lines from the
    // same parent position (before this move was played). Each variation is
    // a chain linked by main pointers, so only its first node is a new root.
    for (const variationLine of parsedMove.variations ?? []) {
      const variationChain = buildChain(variationLine, chessBeforeMove, `variation of ${played.san}`)
      if (variationChain.length > 0) node.variations.push(variationChain[0])
    }

    chain.push(node)
  }

  for (let i = 0; i < chain.length - 1; i += 1) {
    chain[i].main = chain[i + 1]
  }
  return chain
}

function flattenChain(chain: LocalNode[]): MoveNode[] {
  const nodes: MoveNode[] = []
  const emit = (node: LocalNode, parentId: string | null): void => {
    const id = crypto.randomUUID()
    nodes.push({ id, parentId, ...node.data })
    if (node.main) emit(node.main, id)
    for (const variation of node.variations) emit(variation, parentId)
  }
  if (chain.length > 0) emit(chain[0], null)
  return nodes
}

function countVariationPoints(nodes: MoveNode[]): number {
  const children = new Map<string | null, number>()
  for (const node of nodes) children.set(node.parentId, (children.get(node.parentId) ?? 0) + 1)
  let points = 0
  for (const count of children.values()) if (count > 1) points += 1
  return points
}

function formatPreviewNode(node: LocalNode): string {
  const { data } = node
  const num = `${data.moveNumber}${data.turn === 'w' ? '.' : '...'}`
  const nagText = data.nags && data.nags.length > 0 ? ` ${data.nags.map((n) => `$${n}`).join(' ')}` : ''
  const commentText = data.comment ? ` {${data.comment}}` : ''
  return `${num} ${data.san}${nagText}${commentText}`
}

function renderPreview(chain: LocalNode[]): string[] {
  const lines: string[] = []
  if (chain.length === 0) return lines

  const mainParts: string[] = []
  for (let node: LocalNode | null = chain[0]; node; node = node.main) {
    mainParts.push(formatPreviewNode(node))
  }
  lines.push(mainParts.join(' '))

  const walkVariations = (node: LocalNode, depth: number): void => {
    for (const variation of node.variations) {
      const parts: string[] = []
      const chainNodes: LocalNode[] = []
      for (let cur: LocalNode | null = variation; cur; cur = cur.main) {
        chainNodes.push(cur)
        parts.push(formatPreviewNode(cur))
      }
      lines.push(`${'  '.repeat(depth)}↳ ${parts.join(' ')}`)
      for (const chainNode of chainNodes) walkVariations(chainNode, depth + 1)
    }
  }

  for (let node: LocalNode | null = chain[0]; node; node = node.main) {
    walkVariations(node, 1)
  }

  if (lines.length > PREVIEW_LINE_LIMIT) {
    return [...lines.slice(0, PREVIEW_LINE_LIMIT), '…']
  }
  return lines
}

function suggestedName(headers: Record<string, string>, index: number): string {
  const white = headers.White?.trim()
  const black = headers.Black?.trim()
  if (white && black) return `${white} vs ${black}`.slice(0, 80)
  const event = headers.Event?.trim()
  if (event && event !== '?') return event.slice(0, 80)
  return `Imported game ${index + 1}`
}

function convertGame(game: ParsedGameLike, index: number): PgnImportGame {
  const headers = normalizeHeaders(game.tags)
  const errors: string[] = []

  let startChess = new Chess()
  const fenHeader = headers.FEN?.trim()
  if (fenHeader) {
    try {
      startChess = new Chess(fenHeader)
    } catch {
      errors.push(`Invalid FEN header "${fenHeader}" — using the starting position.`)
      startChess = new Chess()
    }
  }
  const startFen = startChess.fen()

  let moves: MoveNode[] = []
  let previewLines: string[] = []
  try {
    const chain = buildChain(game.moves ?? [], startChess, 'main line')
    const gameComment =
      typeof game.gameComment === 'string' ? game.gameComment : game.gameComment?.comment
    if (gameComment && chain.length > 0 && !chain[0].data.comment) {
      chain[0].data = { ...chain[0].data, comment: gameComment }
    }
    moves = flattenChain(chain)
    previewLines = renderPreview(chain)
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }

  return {
    index,
    headers,
    name: suggestedName(headers, index),
    result: headers.Result ?? '*',
    startFen,
    moves,
    moveCount: moves.length,
    variationCount: countVariationPoints(moves),
    previewLines,
    errors,
    valid: errors.length === 0 && moves.length > 0,
  }
}

/**
 * Parse pasted PGN text (one or many games, Lichess-compatible) into
 * validated move trees ready to become Variations. Invalid games are
 * reported in `errors` and marked invalid rather than aborting the import.
 */
export function parsePgnImport(text: string): PgnImportResult {
  const trimmed = text.trim()
  if (!trimmed) {
    return { games: [], errors: ['Paste PGN content first.'] }
  }

  let parsed: ParsedGameLike[]
  try {
    parsed = parseGames(text) as unknown as ParsedGameLike[]
  } catch (error) {
    return {
      games: [],
      errors: [`Could not parse PGN: ${error instanceof Error ? error.message : String(error)}`],
    }
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { games: [], errors: ['No games found in the pasted text.'] }
  }

  const games = parsed.map((game, index) => convertGame(game, index))
  return { games, errors: [] }
}
