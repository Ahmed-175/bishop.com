import { useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { Chess } from 'chess.js'
import type { Color, Move, PieceSymbol, Square } from 'chess.js'
import { playCapture, playMove } from '../lib/sound'

import bB from '../assets/pieces/bB.svg'
import bK from '../assets/pieces/bK.svg'
import bN from '../assets/pieces/bN.svg'
import bP from '../assets/pieces/bP.svg'
import bQ from '../assets/pieces/bQ.svg'
import bR from '../assets/pieces/bR.svg'
import wB from '../assets/pieces/wB.svg'
import wK from '../assets/pieces/wK.svg'
import wN from '../assets/pieces/wN.svg'
import wP from '../assets/pieces/wP.svg'
import wQ from '../assets/pieces/wQ.svg'
import wR from '../assets/pieces/wR.svg'

const PIECE_IMAGES: Record<string, string> = { bB, bK, bN, bP, bQ, bR, wB, wK, wN, wP, wQ, wR }

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const

type PieceEntry = { id: number; color: Color; type: PieceSymbol; square: Square }
export type Arrow = { from: Square; to: Square }

function arrowKey(arrow: Arrow): string {
  return `${arrow.from}-${arrow.to}`
}

let nextPieceId = 0

function initialPieces(game: Chess): PieceEntry[] {
  const entries: PieceEntry[] = []
  game.board().forEach((row, rank) => {
    row.forEach((piece, file) => {
      if (piece) {
        entries.push({
          id: nextPieceId++,
          color: piece.color,
          type: piece.type,
          square: `${FILES[file]}${8 - rank}` as Square,
        })
      }
    })
  })
  return entries
}

function toCoords(square: Square): { file: number; rank: number } {
  return { file: FILES.indexOf(square[0] as (typeof FILES)[number]), rank: 8 - Number(square[1]) }
}

// Keep stable piece identities so React can animate pieces across squares.
function applyMove(entries: PieceEntry[], move: Move): PieceEntry[] {
  const capturedSquare: Square | null = move.flags.includes('e')
    ? (`${move.to[0]}${move.from[1]}` as Square)
    : move.flags.includes('c')
      ? move.to
      : null

  let next = entries.filter((piece) => piece.square !== capturedSquare)

  if (move.flags.includes('k') || move.flags.includes('q')) {
    const rank = move.to[1]
    const rookFrom = (move.flags.includes('k') ? `h${rank}` : `a${rank}`) as Square
    const rookTo = (move.flags.includes('k') ? `f${rank}` : `d${rank}`) as Square
    next = next.map((piece) => (piece.square === rookFrom ? { ...piece, square: rookTo } : piece))
  }

  return next.map((piece) =>
    piece.square === move.from
      ? { ...piece, square: move.to, type: move.promotion ?? piece.type }
      : piece,
  )
}

export type BoardTheme = 'classic' | 'blue'
export type BoardOrientation = 'white' | 'black'

type BoardProps = {
  fen?: string
  lastMove?: { from: Square; to: Square } | null
  /** Return `false` to reject the move and snap the board back. */
  onMove?: (move: Move) => boolean | void
  theme?: BoardTheme
  orientation?: BoardOrientation
  topLabel?: string
  topSub?: string
  bottomLabel?: string
  bottomSub?: string
  onFlip?: () => void
}

export default function Board({
  fen,
  lastMove,
  onMove,
  theme = 'classic',
  orientation = 'white',
  topLabel,
  topSub,
  bottomLabel,
  bottomSub,
  onFlip,
}: BoardProps) {
  const gameRef = useRef<Chess | null>(null)
  if (!gameRef.current) gameRef.current = fen ? new Chess(fen) : new Chess()
  const game = gameRef.current
  const [pieces, setPieces] = useState<PieceEntry[]>(() => initialPieces(game))
  const [selected, setSelected] = useState<Square | null>(null)
  const [internalLastMove, setInternalLastMove] = useState<{ from: Square; to: Square } | null>(null)
  const [dragging, setDragging] = useState<{ from: Square; dx: number; dy: number } | null>(null)
  const [arrows, setArrows] = useState<Arrow[]>([])
  const [arrowDraft, setArrowDraft] = useState<Arrow | null>(null)

  const boardRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ from: Square; x: number; y: number; moved: boolean } | null>(null)
  const arrowRef = useRef<{ from: Square; to: Square | null } | null>(null)

  useEffect(() => {
    if (!fen) {
      setArrows([])
      setArrowDraft(null)
      arrowRef.current = null
      return
    }
    if (game.fen() === fen) return
    game.load(fen)
    setPieces(initialPieces(game))
    setSelected(null)
    setDragging(null)
    setInternalLastMove(null)
    setArrows([])
    setArrowDraft(null)
    arrowRef.current = null
  }, [fen, game])

  const squareAt = (clientX: number, clientY: number): Square | null => {
    const rect = boardRef.current?.getBoundingClientRect()
    if (!rect) return null
    const size = rect.width / 8
    const file = Math.floor((clientX - rect.left) / size)
    const rank = Math.floor((clientY - rect.top) / size)
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null
    const boardFile = orientation === 'white' ? file : 7 - file
    const boardRank = orientation === 'white' ? rank : 7 - rank
    return `${FILES[boardFile]}${8 - boardRank}` as Square
  }

  const displayCoords = (square: Square): { file: number; rank: number } => {
    const { file, rank } = toCoords(square)
    return orientation === 'white'
      ? { file, rank }
      : { file: 7 - file, rank: 7 - rank }
  }

  const toggleArrow = (arrow: Arrow) => {
    if (arrow.from === arrow.to) return
    setArrows((current) => {
      const key = arrowKey(arrow)
      const exists = current.some((item) => arrowKey(item) === key)
      if (exists) return current.filter((item) => arrowKey(item) !== key)
      return [...current, arrow]
    })
  }

  const attemptMove = (from: Square, to: Square): boolean => {
    if (from === to) return false
    const piece = game.get(from)
    const isPromotion = piece?.type === 'p' && (to[1] === '8' || to[1] === '1')
    try {
      const move = game.move({ from, to, promotion: isPromotion ? 'q' : undefined })
      if (move.flags.includes('c') || move.flags.includes('e')) {
        playCapture()
      } else {
        playMove()
      }
      setPieces((current) => applyMove(current, move))
      setInternalLastMove({ from: move.from, to: move.to })
      setSelected(null)
      setDragging(null)
      const accepted = onMove?.(move)
      if (accepted === false) {
        game.undo()
        setPieces(initialPieces(game))
        setInternalLastMove(null)
        return false
      }
      // Position changed (accepted move) — clear annotations for the new position.
      setArrows([])
      setArrowDraft(null)
      return true
    } catch {
      return false
    }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Right-click starts an arrow annotation (or toggles an existing one on release).
    if (event.button === 2) {
      const square = squareAt(event.clientX, event.clientY)
      if (!square) return
      arrowRef.current = { from: square, to: square }
      setArrowDraft({ from: square, to: square })
      boardRef.current?.setPointerCapture(event.pointerId)
      event.preventDefault()
      return
    }

    if (event.button !== 0) return
    // Left click clears any transient arrow draft and does not clear committed arrows.
    arrowRef.current = null
    setArrowDraft(null)

    const square = squareAt(event.clientX, event.clientY)
    if (!square) return
    const piece = game.get(square)

    if (piece && piece.color === game.turn()) {
      setSelected(square)
      dragRef.current = { from: square, x: event.clientX, y: event.clientY, moved: false }
      setDragging({ from: square, dx: 0, dy: 0 })
      boardRef.current?.setPointerCapture(event.pointerId)
      event.preventDefault()
    } else if (selected) {
      attemptMove(selected, square)
    } else {
      setSelected(null)
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const arrow = arrowRef.current
    if (arrow) {
      const square = squareAt(event.clientX, event.clientY)
      if (square && square !== arrow.to) {
        arrowRef.current = { ...arrow, to: square }
        setArrowDraft({ from: arrow.from, to: square })
      }
      return
    }

    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true
    if (drag.moved) setDragging({ from: drag.from, dx, dy })
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const arrow = arrowRef.current
    if (arrow) {
      arrowRef.current = null
      setArrowDraft(null)
      if (event.button === 2 || event.type === 'pointercancel') {
        const target = squareAt(event.clientX, event.clientY) ?? arrow.to ?? arrow.from
        if (target !== arrow.from) toggleArrow({ from: arrow.from, to: target })
      }
      return
    }

    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    setDragging(null)
    if (!drag.moved) return
    const square = squareAt(event.clientX, event.clientY)
    if (square && square !== drag.from) attemptMove(drag.from, square)
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
  }

  const legalTargets = new Map<Square, boolean>()
  if (selected) {
    for (const move of game.moves({ square: selected, verbose: true })) {
      legalTargets.set(move.to, Boolean(move.captured))
    }
  }

  const turn = game.turn()
  const status = game.isCheckmate()
    ? 'Checkmate'
    : game.isDraw()
      ? 'Draw'
      : `${turn === 'w' ? 'White' : 'Black'} to move${game.isCheck() ? ' · Check' : ''}`
  const shownLastMove = lastMove !== undefined ? lastMove : internalLastMove
  const rankLabels = orientation === 'white' ? [8, 7, 6, 5, 4, 3, 2, 1] : [1, 2, 3, 4, 5, 6, 7, 8]
  const fileLabels = orientation === 'white' ? FILES : ([...FILES].reverse() as readonly string[])

  const renderArrows = [...arrows]
  if (arrowDraft && arrowDraft.from !== arrowDraft.to) {
    const key = arrowKey(arrowDraft)
    if (!renderArrows.some((item) => arrowKey(item) === key)) renderArrows.push(arrowDraft)
  }

  const arrowPoints = (arrow: Arrow) => {
    const from = displayCoords(arrow.from)
    const to = displayCoords(arrow.to)
    const x1 = (from.file + 0.5) * 12.5
    const y1 = (from.rank + 0.5) * 12.5
    const x2 = (to.file + 0.5) * 12.5
    const y2 = (to.rank + 0.5) * 12.5
    const dx = x2 - x1
    const dy = y2 - y1
    const len = Math.hypot(dx, dy) || 1
    const ux = dx / len
    const uy = dy / len
    const head = 4.2
    const tailInset = 2.2
    const tipX = x2 - ux * 1.2
    const tipY = y2 - uy * 1.2
    const baseX = tipX - ux * head
    const baseY = tipY - uy * head
    const leftX = baseX - uy * (head * 0.52)
    const leftY = baseY + ux * (head * 0.52)
    const rightX = baseX + uy * (head * 0.52)
    const rightY = baseY - ux * (head * 0.52)
    return {
      x1: x1 + ux * tailInset,
      y1: y1 + uy * tailInset,
      x2: baseX,
      y2: baseY,
      points: `${tipX},${tipY} ${leftX},${leftY} ${rightX},${rightY}`,
    }
  }

  const topSideIsBlack = orientation === 'white'
  const resolvedTopLabel = topLabel ?? (topSideIsBlack ? 'Black' : 'White')
  const resolvedBottomLabel = bottomLabel ?? status

  return (
    <div className="board-shell">
      <div className="board-strip">
        <div className="board-strip-left">
          <span className="board-avatar" aria-hidden="true">
            <span className={`board-avatar-dot${topSideIsBlack ? ' is-black' : ''}`} />
          </span>
          <span className="board-strip-title">{resolvedTopLabel}</span>
          {topSub && <span className="board-strip-sub">{topSub}</span>}
        </div>
        <div className="board-strip-right">
          {onFlip && (
            <button
              type="button"
              className="board-flip-btn"
              onClick={onFlip}
              title="Flip board"
              aria-label="Flip board"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M5 3v9M5 3L3 5M5 3l2 2M11 13V4M11 13l-2-2M11 13l2-2"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
      </div>

      <div
        className="board"
        ref={boardRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={onContextMenu}
        role="grid"
        aria-label="Chessboard"
        data-theme={theme}
        data-dragging={dragging ? 'true' : undefined}
        data-arrowing={arrowDraft ? 'true' : undefined}
      >
        <div className="squares">
          {Array.from({ length: 64 }, (_, index) => {
            const file = index % 8
            const rank = Math.floor(index / 8)
            const square = `${fileLabels[file]}${rankLabels[rank]}` as Square
            const isLight = (file + rank) % 2 === 0
            const isLast = shownLastMove !== null && (shownLastMove.from === square || shownLastMove.to === square)
            const target = legalTargets.get(square)
            const classes = ['square', isLight ? 'sq-light' : 'sq-dark']
            if (isLast) classes.push('is-last')
            if (selected === square) classes.push('is-selected')
            if (target !== undefined) classes.push('is-target')
            if (target) classes.push('is-capture')

            return (
              <div key={square} className={classes.join(' ')}>
                {file === 0 && <span className="coord coord-rank">{rankLabels[rank]}</span>}
                {rank === 7 && <span className="coord coord-file">{fileLabels[file]}</span>}
              </div>
            )
          })}
        </div>

        <svg className="arrows-layer" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {renderArrows.map((arrow) => {
            const pts = arrowPoints(arrow)
            const key = arrowKey(arrow)
            return (
              <g key={key} className="board-arrow">
                <line
                  x1={pts.x1}
                  y1={pts.y1}
                  x2={pts.x2}
                  y2={pts.y2}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                />
                <polygon points={pts.points} />
              </g>
            )
          })}
        </svg>

        <div className="pieces">
          {pieces.map((piece) => {
            const { file, rank } = displayCoords(piece.square)
            const isDragged = dragging?.from === piece.square
            const offset = isDragged ? ` translate(${dragging.dx}px, ${dragging.dy}px)` : ''
            return (
              <div
                key={piece.id}
                className={`piece${piece.color === 'b' ? ' is-black' : ''}${isDragged ? ' is-dragging' : ''}`}
                style={{
                  transform: `translate(${file * 100}%, ${rank * 100}%)${offset}${isDragged ? ' scale(1.06)' : ''}`,
                }}
              >
                <img
                  src={PIECE_IMAGES[`${piece.color}${piece.type.toUpperCase()}`]}
                  alt=""
                  draggable={false}
                />
              </div>
            )
          })}
        </div>
      </div>

      <div className="board-strip">
        <div className="board-strip-left">
          <span className="board-avatar" aria-hidden="true">
            <span className={`board-avatar-dot${topSideIsBlack ? '' : ' is-black'}`} />
          </span>
          <span className="board-strip-title">{resolvedBottomLabel}</span>
          {bottomSub && <span className="board-strip-sub">{bottomSub}</span>}
        </div>
        <div className="board-strip-right">
          <span>{status} · Right-drag arrows</span>
        </div>
      </div>
    </div>
  )
}
