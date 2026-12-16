import { useEffect, useMemo, useRef, useState } from 'react'
import { Chess } from 'chess.js'
import type { Move, Square } from 'chess.js'
import Board, { type BoardOrientation, type BoardTheme } from './Board'
import { loadStudies, loadVariations, saveStudies, saveVariations } from '../lib/studies'
import type { MoveNode, RepertoireSide, Study, Variation } from '../lib/studies'
import { assessDifficulty, computeBaseline, emptyPerformanceStats, type VariationPerformanceStats } from '../lib/review'
import { loadReviewStats } from '../lib/reviewStore'
import { analyzePosition, formatEngineScore, stopEngineAnalysis, type AnalysisResult } from '../lib/engine'
import EvalBar from './EvalBar'

const ENGINE_PREFS_KEY = 'chess-repertoire:engine-visibility:v1'

function loadEnginePrefs(): { evalBar: boolean; topMoves: boolean } {
  try {
    const raw = localStorage.getItem(ENGINE_PREFS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { evalBar?: unknown; topMoves?: unknown }
      return { evalBar: parsed.evalBar !== false, topMoves: parsed.topMoves !== false }
    }
  } catch {
    // ignore corrupt/unavailable storage
  }
  return { evalBar: true, topMoves: true }
}

function sanForUciMove(fen: string, uci: string): Move | null {
  try {
    const game = new Chess(fen)
    return game.move({
      from: uci.slice(0, 2) as Square,
      to: uci.slice(2, 4) as Square,
      promotion: (uci[4] as Move['promotion']) ?? undefined,
    })
  } catch {
    return null
  }
}

type Tree = { children: Map<string | null, MoveNode[]> }

function buildTree(moves: MoveNode[]): Tree {
  const children = new Map<string | null, MoveNode[]>()
  for (const move of moves) {
    const siblings = children.get(move.parentId) ?? []
    siblings.push(move)
    children.set(move.parentId, siblings)
  }
  return { children }
}

function chainFrom(start: MoveNode, children: Map<string | null, MoveNode[]>): MoveNode[] {
  const chain = [start]
  let cursor = start
  for (;;) {
    const next = children.get(cursor.id)?.[0]
    if (!next) break
    chain.push(next)
    cursor = next
  }
  return chain
}

type MoveTokenProps = {
  node: MoveNode
  currentNodeId: string | null
  onSelect: (id: string) => void
  onDelete: (node: MoveNode) => void
}

function MoveToken({ node, currentNodeId, onSelect, onDelete }: MoveTokenProps) {
  const isActive = currentNodeId === node.id
  return (
    <span className={`move-token-wrap${isActive ? ' is-active' : ''}`}>
      <button
        type="button"
        role="treeitem"
        aria-selected={isActive}
        aria-label={`${node.moveNumber}${node.turn === 'w' ? '.' : '...'} ${node.san}`}
        title={node.comment}
        className="move-token"
        onClick={() => onSelect(node.id)}
      >
        {node.san}
      </button>
      <button
        type="button"
        className="move-delete"
        title="Delete move and continuations"
        aria-label={`Delete ${node.san} and continuations`}
        onClick={(event) => {
          event.stopPropagation()
          onDelete(node)
        }}
      >
        ×
      </button>
    </span>
  )
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      {open ? (
        <path d="M2.5 4.5L6 8l3.5-3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M4.5 2.5L8 6l-3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  )
}

type BranchBlockProps = {
  entries: MoveNode[]
  childrenMap: Map<string | null, MoveNode[]>
  currentNodeId: string | null
  onSelect: (id: string) => void
  onDelete: (node: MoveNode) => void
  collapsed: Set<string>
  onToggle: (id: string) => void
}

type BranchSegment =
  | { kind: 'moves'; nodes: MoveNode[] }
  | { kind: 'branches'; entries: MoveNode[] }

function splitBranchChain(start: MoveNode, childrenMap: Map<string | null, MoveNode[]>): BranchSegment[] {
  const chain = chainFrom(start, childrenMap)
  const segments: BranchSegment[] = []
  let buffer: MoveNode[] = []

  for (let i = 0; i < chain.length; i++) {
    const node = chain[i]
    buffer.push(node)
    if (i > 0) {
      const parent = chain[i - 1]
      const siblings = childrenMap.get(parent.id) ?? []
      if (siblings.length > 1) {
        segments.push({ kind: 'moves', nodes: buffer })
        segments.push({ kind: 'branches', entries: siblings.slice(1) })
        buffer = []
      }
    }
  }
  if (buffer.length > 0) {
    segments.push({ kind: 'moves', nodes: buffer })
  }
  return segments
}

function BranchGroup({
  entries,
  childrenMap,
  currentNodeId,
  onSelect,
  onDelete,
  collapsed,
  onToggle,
}: BranchBlockProps) {
  if (entries.length === 0) return null

  return (
    <div className="branch-group">
      {entries.map((start) => {
        const isCollapsed = collapsed.has(start.id)
        const segments = splitBranchChain(start, childrenMap)
        const hasSubBranches = segments.some((s) => s.kind === 'branches')
        const totalMoves = segments.reduce((sum, s) => sum + (s.kind === 'moves' ? s.nodes.length : 0), 0)
        const canCollapse = totalMoves > 3 || hasSubBranches

        return (
          <div key={start.id} className="branch-item">
            <div className="branch-row">
              {canCollapse && (
                <button
                  type="button"
                  className="branch-toggle"
                  aria-expanded={!isCollapsed}
                  aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} branch starting ${start.san}`}
                  onClick={() => onToggle(start.id)}
                >
                  <Chevron open={!isCollapsed} />
                </button>
              )}

              {isCollapsed ? (
                <div className="branch-flow">
                  <span className="branch-num">
                    {start.moveNumber}
                    {start.turn === 'w' ? '.' : '...'}
                  </span>
                  <MoveToken
                    node={start}
                    currentNodeId={currentNodeId}
                    onSelect={onSelect}
                    onDelete={onDelete}
                  />
                  <span className="branch-more">…</span>
                </div>
              ) : (
                <div className="branch-segments" style={{ flex: 1, minWidth: 0 }}>
                  {segments.map((seg, idx) => {
                    if (seg.kind === 'branches') {
                      return (
                        <BranchGroup
                          key={`sub-${start.id}-${idx}`}
                          entries={seg.entries}
                          childrenMap={childrenMap}
                          currentNodeId={currentNodeId}
                          onSelect={onSelect}
                          onDelete={onDelete}
                          collapsed={collapsed}
                          onToggle={onToggle}
                        />
                      )
                    }
                    return (
                      <div key={`moves-${start.id}-${idx}`} className="branch-flow">
                        {seg.nodes.map((node, nodeIdx) => {
                          const needsNum = nodeIdx === 0 || node.turn === 'w'
                          return (
                            <span key={node.id} style={{ display: 'inline-flex', alignItems: 'baseline', gap: 2 }}>
                              {needsNum && (
                                <span className="branch-num">
                                  {node.moveNumber}
                                  {node.turn === 'w' ? '.' : '...'}
                                </span>
                              )}
                              <MoveToken
                                node={node}
                                currentNodeId={currentNodeId}
                                onSelect={onSelect}
                                onDelete={onDelete}
                              />
                            </span>
                          )
                        })}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

type MainLineRowItem =
  | {
      kind: 'pair'
      key: string
      moveNumber: number
      white: MoveNode | null
      black: MoveNode | null
      showBlackEllipsis?: boolean
    }
  | {
      kind: 'branch'
      key: string
      entries: MoveNode[]
    }

function buildMainLineRows(childrenMap: Map<string | null, MoveNode[]>): MainLineRowItem[] {
  const roots = childrenMap.get(null) ?? []
  if (roots.length === 0) return []

  const items: MainLineRowItem[] = []
  let cursor: MoveNode | undefined = roots[0]

  while (cursor) {
    if (cursor.turn === 'w') {
      const wNode: MoveNode = cursor
      const wAlts = (childrenMap.get(wNode.parentId) ?? []).slice(1)
      const nextMain: MoveNode | undefined = childrenMap.get(wNode.id)?.[0]
      const bNode = nextMain && nextMain.turn === 'b' ? nextMain : null
      const bAlts = bNode ? (childrenMap.get(bNode.parentId) ?? []).slice(1) : []

      if (wAlts.length > 0) {
        items.push({
          kind: 'pair',
          key: `w-${wNode.id}`,
          moveNumber: wNode.moveNumber,
          white: wNode,
          black: null,
          showBlackEllipsis: Boolean(bNode),
        })
        items.push({
          kind: 'branch',
          key: `br-w-${wNode.id}`,
          entries: wAlts,
        })
        if (bNode) {
          items.push({
            kind: 'pair',
            key: `b-${bNode.id}`,
            moveNumber: bNode.moveNumber,
            white: null,
            black: bNode,
          })
          if (bAlts.length > 0) {
            items.push({
              kind: 'branch',
              key: `br-b-${bNode.id}`,
              entries: bAlts,
            })
          }
          cursor = childrenMap.get(bNode.id)?.[0]
        } else {
          cursor = nextMain
        }
      } else {
        items.push({
          kind: 'pair',
          key: `p-${wNode.id}`,
          moveNumber: wNode.moveNumber,
          white: wNode,
          black: bNode,
        })
        if (bNode) {
          if (bAlts.length > 0) {
            items.push({
              kind: 'branch',
              key: `br-b-${bNode.id}`,
              entries: bAlts,
            })
          }
          cursor = childrenMap.get(bNode.id)?.[0]
        } else {
          cursor = nextMain
        }
      }
    } else {
      const bNode: MoveNode = cursor
      const bAlts = (childrenMap.get(bNode.parentId) ?? []).slice(1)
      items.push({
        kind: 'pair',
        key: `b-${bNode.id}`,
        moveNumber: bNode.moveNumber,
        white: null,
        black: bNode,
      })
      if (bAlts.length > 0) {
        items.push({
          kind: 'branch',
          key: `br-b-${bNode.id}`,
          entries: bAlts,
        })
      }
      cursor = childrenMap.get(bNode.id)?.[0]
    }
  }

  return items
}

type StudyWorkspaceProps = {
  study: Study | null
  theme: BoardTheme
  onStudyChange?: (study: Study | null) => void
}

export default function StudyWorkspace({ study, theme, onStudyChange }: StudyWorkspaceProps) {
  const [allVariations, setAllVariations] = useState<Variation[]>([])
  const [perfStats, setPerfStats] = useState<VariationPerformanceStats[]>([])
  const [loaded, setLoaded] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [currentNodeId, setCurrentNodeId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [manualFlip, setManualFlip] = useState(false)
  const [pendingDeleteVariation, setPendingDeleteVariation] = useState<Variation | null>(null)
  const [pendingDeleteNode, setPendingDeleteNode] = useState<MoveNode | null>(null)
  const [enginePrefs, setEnginePrefs] = useState(loadEnginePrefs)
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [preview, setPreview] = useState<{ fen: string; san: string; uci: string; from: Square; to: Square } | null>(null)

  const moveListRef = useRef<HTMLDivElement>(null)
  const analysisSeqRef = useRef(0)

  useEffect(() => {
    try {
      localStorage.setItem(ENGINE_PREFS_KEY, JSON.stringify(enginePrefs))
    } catch {
      // ignore unavailable storage
    }
  }, [enginePrefs])

  // Stop any in-flight engine work when leaving the workspace.
  useEffect(() => {
    return () => {
      void stopEngineAnalysis()
    }
  }, [])

  // PGN import appends variations to storage from the dialog; reload live and
  // activate the first imported variation when it belongs to this study.
  useEffect(() => {
    const onPgnImported = (event: Event) => {
      const variationId = (event as CustomEvent<{ variationId?: string | null }>).detail?.variationId
      void loadVariations().then((list) => {
        setAllVariations(list)
        if (variationId) {
          const target = list.find((v) => v.id === variationId)
          if (target && (!study || target.studyId === study.id)) {
            setActiveId(target.id)
            setCurrentNodeId(null)
          }
        }
      })
    }
    window.addEventListener('chess:pgn-imported', onPgnImported)
    return () => window.removeEventListener('chess:pgn-imported', onPgnImported)
  }, [study?.id])

  useEffect(() => {
    let cancelled = false
    setLoaded(false)
    setActiveId(null)
    setCurrentNodeId(null)
    setEditingId(null)
    setCollapsed(new Set())
    setManualFlip(false)
    setPendingDeleteVariation(null)
    setPendingDeleteNode(null)
    void Promise.all([loadVariations(), loadReviewStats()]).then(([list, stats]) => {
      if (cancelled) return
      setAllVariations(list)
      setPerfStats(stats)
      if (study) {
        const first = list.find((v) => v.studyId === study.id)
        if (first) setActiveId(first.id)
      }
      setLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [study?.id])

  const variations = useMemo(
    () => (study ? allVariations.filter((variation) => variation.studyId === study.id) : []),
    [allVariations, study],
  )

  const baseline = useMemo(() => computeBaseline(perfStats), [perfStats])
  const statsByVariationId = useMemo(() => new Map(perfStats.map((s) => [s.variationId, s])), [perfStats])

  const side: RepertoireSide = study?.side ?? 'w'
  const baseOrientation: BoardOrientation = side === 'b' ? 'black' : 'white'
  const orientation: BoardOrientation = manualFlip
    ? baseOrientation === 'white'
      ? 'black'
      : 'white'
    : baseOrientation

  const changeSide = async (nextSide: RepertoireSide) => {
    if (!study || nextSide === side) return
    setManualFlip(false)
    const nextStudy: Study = { ...study, side: nextSide }
    onStudyChange?.(nextStudy)
    try {
      const studies = await loadStudies()
      const updated = studies.map((item) => (item.id === study.id ? { ...item, side: nextSide } : item))
      if (!studies.some((item) => item.id === study.id)) updated.push(nextStudy)
      saveStudies(updated)
    } catch (error) {
      console.error('Failed to save study side', error)
    }
  }

  const active = variations.find((variation) => variation.id === activeId) ?? null
  const currentNode = active?.moves.find((node) => node.id === currentNodeId) ?? null
  const tree = useMemo(
    () => (active ? buildTree(active.moves) : { children: new Map<string | null, MoveNode[]>() }),
    [active],
  )
  const mainRows = useMemo(() => buildMainLineRows(tree.children), [tree])
  const nextNode = tree.children.get(currentNodeId)?.[0] ?? null

  useEffect(() => {
    if (!currentNodeId || !moveListRef.current) return
    const activeEl = moveListRef.current.querySelector('.move-token-wrap.is-active')
    if (activeEl instanceof HTMLElement) {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [currentNodeId])

  const toggleVariation = (id: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const persist = (next: Variation[]) => {
    setAllVariations(next)
    saveVariations(next)
  }

  const addVariation = () => {
    if (!study) return
    const variation: Variation = {
      id: crypto.randomUUID(),
      studyId: study.id,
      name: 'New variation',
      startFen: new Chess().fen(),
      createdAt: new Date().toISOString(),
      moves: [],
    }
    persist([...allVariations, variation])
    setPendingDeleteVariation(null)
    setPendingDeleteNode(null)
    setActiveId(variation.id)
    setCurrentNodeId(null)
    setEditingId(variation.id)
    setDraft(variation.name)
  }

  const startRename = (variation: Variation) => {
    setPendingDeleteVariation(null)
    setEditingId(variation.id)
    setDraft(variation.name)
  }

  const finishRename = () => {
    if (!editingId) return
    const id = editingId
    const name = draft.trim()
    setEditingId(null)
    setDraft('')
    if (!name) return
    const current = allVariations.find((variation) => variation.id === id)
    if (!current || current.name === name) return
    persist(allVariations.map((variation) => (variation.id === id ? { ...variation, name } : variation)))
  }

  const confirmRemoveVariation = (variation: Variation) => {
    const remaining = allVariations.filter((item) => item.id !== variation.id)
    persist(remaining)
    setPendingDeleteVariation(null)
    if (activeId === variation.id) {
      const nextActive = remaining.find((v) => v.studyId === study?.id) ?? null
      setActiveId(nextActive?.id ?? null)
      setCurrentNodeId(null)
    }
    if (editingId === variation.id) setEditingId(null)
  }

  const selectVariation = (variation: Variation) => {
    setPendingDeleteNode(null)
    setActiveId(variation.id)
    setCurrentNodeId(null)
    setEditingId(null)
  }

  const handleMove = (move: Move) => {
    if (!active) return
    const parentId = currentNode?.id ?? null
    const existing = active.moves.find(
      (node) =>
        node.parentId === parentId &&
        node.from === move.from &&
        node.to === move.to &&
        (node.promotion ?? null) === (move.promotion ?? null),
    )
    if (existing) {
      setCurrentNodeId(existing.id)
      return
    }

    const node: MoveNode = {
      id: crypto.randomUUID(),
      parentId,
      san: move.san,
      from: move.from,
      to: move.to,
      promotion: move.promotion,
      fen: move.after,
      moveNumber: Number(move.before.split(' ')[5]) || 1,
      turn: move.color,
    }
    persist(
      allVariations.map((variation) =>
        variation.id === active.id ? { ...variation, moves: [...variation.moves, node] } : variation,
      ),
    )
    setCurrentNodeId(node.id)
  }

  const requestRemoveNode = (node: MoveNode) => {
    if (!active) return
    const hasChildren = active.moves.some((m) => m.parentId === node.id)
    if (!hasChildren) {
      confirmRemoveNode(node)
      return
    }
    setPendingDeleteNode(node)
  }

  const confirmRemoveNode = (node: MoveNode) => {
    if (!active) return
    const doomed = new Set([node.id])
    let added = true
    while (added) {
      added = false
      for (const candidate of active.moves) {
        if (candidate.parentId && doomed.has(candidate.parentId) && !doomed.has(candidate.id)) {
          doomed.add(candidate.id)
          added = true
        }
      }
    }
    persist(
      allVariations.map((variation) =>
        variation.id === active.id
          ? { ...variation, moves: variation.moves.filter((item) => !doomed.has(item.id)) }
          : variation,
      ),
    )
    setPendingDeleteNode(null)
    if (currentNodeId && doomed.has(currentNodeId)) setCurrentNodeId(node.parentId)
  }

  const goStart = () => setCurrentNodeId(null)

  const goPrev = () => {
    if (!active) return
    setCurrentNodeId((id) => (id ? active.moves.find((node) => node.id === id)?.parentId ?? null : null))
  }

  const goNext = () => {
    if (!active) return
    setCurrentNodeId((id) => tree.children.get(id)?.[0]?.id ?? id)
  }

  const goEnd = () => {
    if (!active) return
    setCurrentNodeId((id) => {
      let current = id
      let child = tree.children.get(current)?.[0]
      while (child) {
        current = child.id
        child = tree.children.get(current)?.[0]
      }
      return current
    })
  }

  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.closest('input, textarea, select') || target.isContentEditable)
      ) {
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const { key } = event
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
      event.preventDefault()
      if (key === 'ArrowLeft') goPrev()
      else if (key === 'ArrowRight') goNext()
      else if (key === 'Home') goStart()
      else goEnd()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, tree])

  const boardFen = active ? (currentNode?.fen ?? active.startFen) : undefined
  const boardLastMove =
    active && currentNode
      ? { from: currentNode.from as Square, to: currentNode.to as Square }
      : active
        ? null
        : undefined

  // Engine analysis always targets the saved position (never a preview), so
  // previewing a candidate can never modify the study or its move tree.
  const analysisFen = boardFen ?? new Chess().fen()
  const engineEnabled = enginePrefs.evalBar || enginePrefs.topMoves

  // Navigating the tree (or switching studies/variations) exits preview mode.
  useEffect(() => {
    setPreview(null)
  }, [currentNodeId, activeId])

  useEffect(() => {
    if (!engineEnabled) {
      analysisSeqRef.current += 1
      setAnalysis(null)
      setAnalyzing(false)
      return
    }
    const seq = ++analysisSeqRef.current
    setAnalyzing(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        const result = await analyzePosition(analysisFen)
        if (analysisSeqRef.current !== seq) return // superseded by a newer position
        setAnalyzing(false)
        if (result && !result.stale) setAnalysis(result)
      })()
    }, 250)
    return () => {
      window.clearTimeout(timer)
      analysisSeqRef.current += 1
    }
  }, [analysisFen, engineEnabled])

  const previewCandidate = (uci: string) => {
    if (preview?.uci === uci) {
      setPreview(null)
      return
    }
    const move = sanForUciMove(analysisFen, uci)
    if (!move) return
    const game = new Chess(analysisFen)
    let fenAfter = analysisFen
    try {
      const played = game.move({ from: move.from, to: move.to, promotion: move.promotion })
      fenAfter = played.after
    } catch {
      return
    }
    setPreview({ fen: fenAfter, san: move.san, uci, from: move.from as Square, to: move.to as Square })
  }

  const bestScore = analysis && !analysis.stale ? analysis.candidates[0]?.score ?? null : null

  const activeStats = active
    ? statsByVariationId.get(active.id) ?? emptyPerformanceStats(active.id, active.studyId)
    : null
  const activeDiff = activeStats ? assessDifficulty(activeStats, baseline) : null
  const activeAvgSec =
    activeStats && activeStats.timedMoveCount > 0
      ? (activeStats.totalMoveTimeMs / activeStats.timedMoveCount / 1000).toFixed(1)
      : null
  const activeErrPct =
    activeStats && activeStats.timedMoveCount + activeStats.incorrectAttempts > 0
      ? Math.round((activeStats.incorrectAttempts / (activeStats.timedMoveCount + activeStats.incorrectAttempts)) * 100)
      : null

  let rowStripe = 0

  return (
    <>
      <div className="board-area">
        <div className="board-with-eval">
          {enginePrefs.evalBar && <EvalBar score={bestScore} analyzing={analyzing} orientation={orientation} />}
          <Board
            fen={preview ? preview.fen : boardFen}
            lastMove={preview ? { from: preview.from, to: preview.to } : boardLastMove}
            onMove={preview ? () => false : active ? handleMove : undefined}
            theme={theme}
            orientation={orientation}
            topLabel={orientation === 'white' ? 'Opponent (Black)' : 'Opponent (White)'}
            topSub={study ? study.name : 'Select or create a study'}
            bottomLabel={orientation === 'white' ? 'You (White)' : 'You (Black)'}
            bottomSub={preview ? `Engine preview: ${preview.san}` : active ? active.name : 'Play moves to record'}
            onFlip={() => setManualFlip((prev) => !prev)}
          />
        </div>
      </div>

      <aside className="panel variations" aria-label="Variations and Move List">
        <div className="panel-head">
          <div className="panel-title-wrap">
            <span className="panel-title">{study ? study.name : 'Repertoire'}</span>
          </div>

          {study && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div className="side-switch" role="group" aria-label="Repertoire side">
                <button
                  type="button"
                  aria-pressed={side === 'w'}
                  onClick={() => void changeSide('w')}
                  title="Practice as White"
                >
                  White
                </button>
                <button
                  type="button"
                  aria-pressed={side === 'b'}
                  onClick={() => void changeSide('b')}
                  title="Practice as Black"
                >
                  Black
                </button>
              </div>
              <button
                type="button"
                className="panel-icon-btn"
                onClick={addVariation}
                title="New variation"
                aria-label="New variation"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}
        </div>

        {study && (
          <div className="engine-toggles" role="group" aria-label="Engine visibility">
            <button
              type="button"
              aria-pressed={enginePrefs.evalBar}
              onClick={() => setEnginePrefs((prev) => ({ ...prev, evalBar: !prev.evalBar }))}
            >
              Eval bar
            </button>
            <button
              type="button"
              aria-pressed={enginePrefs.topMoves}
              onClick={() => setEnginePrefs((prev) => ({ ...prev, topMoves: !prev.topMoves }))}
            >
              Top moves
            </button>
          </div>
        )}

        {pendingDeleteVariation && (
          <div className="confirm-bar" role="alert">
            <span>Delete variation “{pendingDeleteVariation.name}”?</span>
            <div className="confirm-bar-actions">
              <button type="button" className="confirm-btn" onClick={() => setPendingDeleteVariation(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="confirm-btn is-danger"
                onClick={() => confirmRemoveVariation(pendingDeleteVariation)}
              >
                Delete
              </button>
            </div>
          </div>
        )}

        {!study ? (
          <p className="panel-empty">Select a study from the left panel to view or create variations.</p>
        ) : !loaded ? null : variations.length === 0 ? (
          <div style={{ padding: '20px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p className="panel-empty" style={{ margin: 0 }}>
              No variations in this study yet. Create one to start adding moves from the board.
            </p>
            <button type="button" className="review-primary" onClick={addVariation}>
              Create variation
            </button>
          </div>
        ) : (
          <>
            <div className="variation-selector scroll-area" role="listbox" aria-label="Study variations">
              {variations.map((variation) => {
                const stats = statsByVariationId.get(variation.id) ?? emptyPerformanceStats(variation.id, variation.studyId)
                const diff = assessDifficulty(stats, baseline)
                return (
                  <div
                    key={variation.id}
                    className={`variation-item${activeId === variation.id ? ' is-active' : ''}`}
                    role="option"
                    aria-selected={activeId === variation.id}
                    onClick={() => selectVariation(variation)}
                    onDoubleClick={() => startRename(variation)}
                  >
                    <div className="variation-item-main">
                      {editingId === variation.id ? (
                        <input
                          className="inline-input"
                          value={draft}
                          autoFocus
                          onChange={(event) => setDraft(event.target.value)}
                          onClick={(event) => event.stopPropagation()}
                          onBlur={finishRename}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') finishRename()
                            if (event.key === 'Escape') {
                              setEditingId(null)
                              setDraft('')
                            }
                          }}
                        />
                      ) : (
                        <span className="variation-name" title={variation.name}>
                          {variation.name}
                        </span>
                      )}

                      {stats.attempts > 0 && (
                        <span className={`difficulty-badge is-${diff.label}`}>
                          {diff.label}
                        </span>
                      )}
                      <span className="variation-sub-meta">
                        {variation.moves.length} move{variation.moves.length === 1 ? '' : 's'}
                      </span>
                    </div>

                    <span className="row-actions">
                      <button
                        type="button"
                        title="Rename"
                        aria-label={`Rename ${variation.name}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          startRename(variation)
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="is-danger"
                        title="Delete"
                        aria-label={`Delete ${variation.name}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          setPendingDeleteVariation(variation)
                        }}
                      >
                        ×
                      </button>
                    </span>
                  </div>
                )
              })}
            </div>

            {active && activeStats && activeDiff && (
              <div className="move-pane">
                <div className="move-pane-meta">
                  <span
                    className={`difficulty-badge is-${activeDiff.label}`}
                    title={activeDiff.reasons.join(' · ')}
                  >
                    {activeDiff.label === 'provisional' ? 'Provisional' : activeDiff.label}
                  </span>
                  <div className="move-pane-stats">
                    <span>{activeStats.attempts} review{activeStats.attempts === 1 ? '' : 's'}</span>
                    {activeAvgSec && <span>{activeAvgSec}s/move</span>}
                    {activeErrPct !== null && <span>{activeErrPct}% errors</span>}
                  </div>
                </div>

                {enginePrefs.topMoves && (
                  <div className="engine-panel" aria-label="Engine top moves">
                    <div className="engine-panel-head">
                      <span className="engine-panel-title">Engine · Top moves</span>
                      <span className="engine-panel-meta">
                        {analyzing
                          ? 'Analyzing…'
                          : analysis && !analysis.stale
                            ? `${analysis.engineName} · depth ${analysis.depth}`
                            : ''}
                      </span>
                    </div>

                    {analysis && !analysis.stale && analysis.error ? (
                      <p className="engine-panel-note">Engine unavailable — {analysis.error}</p>
                    ) : analysis && !analysis.stale && analysis.candidates.length > 0 ? (
                      <ol className="engine-candidates">
                        {analysis.candidates.map((candidate) => {
                          const move = sanForUciMove(analysisFen, candidate.uci)
                          const isPreviewed = preview?.uci === candidate.uci
                          return (
                            <li key={candidate.rank}>
                              <button
                                type="button"
                                aria-pressed={isPreviewed}
                                title={`Preview ${candidate.uci} on the board`}
                                onClick={() => previewCandidate(candidate.uci)}
                              >
                                <span className="engine-rank">{candidate.rank}.</span>
                                <span className="engine-san">{move?.san ?? candidate.uci}</span>
                                <span className="engine-score">{formatEngineScore(candidate.score)}</span>
                              </button>
                            </li>
                          )
                        })}
                      </ol>
                    ) : (
                      <p className="engine-panel-note">{analyzing ? 'Calculating…' : 'No candidate moves.'}</p>
                    )}

                    {preview && (
                      <button type="button" className="review-secondary engine-back" onClick={() => setPreview(null)}>
                        Back to position
                      </button>
                    )}
                  </div>
                )}

                {pendingDeleteNode && (
                  <div className="confirm-bar" role="alert">
                    <span>Delete {pendingDeleteNode.san} and continuations?</span>
                    <div className="confirm-bar-actions">
                      <button type="button" className="confirm-btn" onClick={() => setPendingDeleteNode(null)}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="confirm-btn is-danger"
                        onClick={() => confirmRemoveNode(pendingDeleteNode)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                )}

                <div className="move-list-scroll scroll-area" ref={moveListRef} role="tree" aria-label={`Moves of ${active.name}`}>
                  {tree.children.size === 0 ? (
                    <p className="move-empty">Play moves directly on the board to build the main line and side variations.</p>
                  ) : (
                    mainRows.map((item) => {
                      if (item.kind === 'branch') {
                        return (
                          <BranchGroup
                            key={item.key}
                            entries={item.entries}
                            childrenMap={tree.children}
                            currentNodeId={currentNodeId}
                            onSelect={setCurrentNodeId}
                            onDelete={requestRemoveNode}
                            collapsed={collapsed}
                            onToggle={toggleVariation}
                          />
                        )
                      }
                      const isAlt = rowStripe++ % 2 === 1
                      return (
                        <div key={item.key} className={`move-table-row${isAlt ? ' is-alt' : ''}`}>
                          <span className="move-table-num">{item.moveNumber}.</span>
                          <div className="move-table-cell">
                            {item.white ? (
                              <MoveToken
                                node={item.white}
                                currentNodeId={currentNodeId}
                                onSelect={setCurrentNodeId}
                                onDelete={requestRemoveNode}
                              />
                            ) : (
                              <span className="move-ellipsis">…</span>
                            )}
                          </div>
                          <div className="move-table-cell">
                            {item.black ? (
                              <MoveToken
                                node={item.black}
                                currentNodeId={currentNodeId}
                                onSelect={setCurrentNodeId}
                                onDelete={requestRemoveNode}
                              />
                            ) : item.showBlackEllipsis ? (
                              <span className="move-ellipsis" aria-hidden="true">…</span>
                            ) : null}
                          </div>
                        </div>
                      )
                    })
                  )}
                </div>

                <div className="transport-bar">
                  <div className="transport-status">
                    <button
                      type="button"
                      className={`transport-pos-btn${currentNodeId === null ? ' is-active' : ''}`}
                      onClick={goStart}
                    >
                      Start position
                    </button>
                    <span>
                      {currentNode
                        ? `${currentNode.moveNumber}${currentNode.turn === 'w' ? '.' : '...'} ${currentNode.san}`
                        : 'Initial'}
                    </span>
                  </div>

                  <div className="transport-grid" role="group" aria-label="Move navigation">
                    <button
                      type="button"
                      className="transport-btn"
                      onClick={goStart}
                      disabled={currentNodeId === null}
                      title="Start (Home)"
                      aria-label="Go to start"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M3.5 3.5v9M12.5 3.5L6.5 8l6 4.5v-9Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className="transport-btn"
                      onClick={goPrev}
                      disabled={currentNodeId === null}
                      title="Previous move (Left arrow)"
                      aria-label="Previous move"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M10.5 3.5L5 8l5.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className="transport-btn"
                      onClick={goNext}
                      disabled={!nextNode}
                      title="Next move (Right arrow)"
                      aria-label="Next move"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M5.5 3.5L11 8l-5.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className="transport-btn"
                      onClick={goEnd}
                      disabled={!nextNode}
                      title="End of line (End)"
                      aria-label="Go to end"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M12.5 3.5v9M3.5 3.5L9.5 8l-6 4.5v-9Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </aside>
    </>
  )
}
