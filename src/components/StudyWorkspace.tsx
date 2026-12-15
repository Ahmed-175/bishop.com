import { useEffect, useMemo, useState } from 'react'
import { Chess } from 'chess.js'
import type { Move, Square } from 'chess.js'
import Board, { type BoardTheme } from './Board'
import { loadStudies, loadVariations, saveStudies, saveVariations } from '../lib/studies'
import type { MoveNode, RepertoireSide, Study, Variation } from '../lib/studies'
import { assessDifficulty, computeBaseline, emptyPerformanceStats, type VariationPerformanceStats } from '../lib/review'
import { loadReviewStats } from '../lib/reviewStore'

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

type MoveGroup = { id: string; number: string; nodes: MoveNode[] }

function groupMoves(chain: MoveNode[]): MoveGroup[] {
  const groups: MoveGroup[] = []
  for (const node of chain) {
    const last = groups[groups.length - 1]
    if (
      node.turn === 'b' &&
      last &&
      last.nodes.length === 1 &&
      last.nodes[0].turn === 'w' &&
      last.nodes[0].moveNumber === node.moveNumber
    ) {
      last.nodes.push(node)
      continue
    }
    groups.push({
      id: node.id,
      number: `${node.moveNumber}.`,
      nodes: [node],
    })
  }
  return groups
}

type MoveGroupProps = {
  group: MoveGroup
  currentNodeId: string | null
  onSelect: (id: string) => void
  onDelete: (node: MoveNode) => void
}

function MoveGroupView({ group, currentNodeId, onSelect, onDelete }: MoveGroupProps) {
  return (
    <span className="move-group">
      <span className="move-number">{group.number}</span>
      {group.nodes.map((node) => (
        <span
          key={node.id}
          className={`move-token-wrap${currentNodeId === node.id ? ' is-active' : ''}`}
        >
          <button
            type="button"
            role="treeitem"
            aria-selected={currentNodeId === node.id}
            aria-label={`${node.moveNumber}${node.turn === 'w' ? '.' : '...'} ${node.san}`}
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
      ))}
    </span>
  )
}

type NotationProps = {
  start: MoveNode | null
  children: Map<string | null, MoveNode[]>
  currentNodeId: string | null
  onSelect: (id: string) => void
  onDelete: (node: MoveNode) => void
  collapsed: Set<string>
  onToggle: (id: string) => void
}

type BranchEntry = { node: MoveNode; anchor: MoveNode | null }

function moveLabel(node: MoveNode) {
  return `${node.moveNumber}. ${node.san}`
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

function collectBranches(start: MoveNode, children: Map<string | null, MoveNode[]>): BranchEntry[] {
  const entries: BranchEntry[] = []
  for (const node of chainFrom(start, children)) {
    const siblings = children.get(node.id) ?? []
    if (siblings.length <= 1) continue
    for (const branch of siblings.slice(1)) entries.push({ node: branch, anchor: siblings[0] })
  }
  return entries
}

function NotationLine({ start, children, currentNodeId, onSelect, onDelete }: NotationProps) {
  const chain = start ? chainFrom(start, children) : []
  return (
    <div className="notation-line">
      {groupMoves(chain).map((group) => (
        <MoveGroupView
          key={group.id}
          group={group}
          currentNodeId={currentNodeId}
          onSelect={onSelect}
          onDelete={onDelete}
        />
      ))}
    </div>
  )
}

function VariationTree({
  entries,
  children,
  currentNodeId,
  onSelect,
  onDelete,
  collapsed,
  onToggle,
}: Omit<NotationProps, 'start'> & { entries: BranchEntry[] }) {
  if (entries.length === 0) return null
  return (
    <div className="variation-tree">
      {entries.map(({ node, anchor }) => (
        <VariationLine
          key={node.id}
          start={node}
          anchor={anchor}
          children={children}
          currentNodeId={currentNodeId}
          onSelect={onSelect}
          onDelete={onDelete}
          collapsed={collapsed}
          onToggle={onToggle}
        />
      ))}
    </div>
  )
}

function VariationLine({
  start,
  anchor,
  children,
  currentNodeId,
  onSelect,
  onDelete,
  collapsed,
  onToggle,
}: Omit<NotationProps, 'start'> & {
  start: MoveNode
  anchor: MoveNode | null
}) {
  const isCollapsed = collapsed.has(start.id)
  const groups = groupMoves(chainFrom(start, children))
  const nested = collectBranches(start, children)

  return (
    <div className="variation">
      <div className="variation-head">
        <button
          type="button"
          className="variation-toggle"
          aria-expanded={!isCollapsed}
          aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} variation starting ${start.san}`}
          onClick={() => onToggle(start.id)}
        >
          {isCollapsed ? '>' : 'v'}
        </button>
        <span className="variation-anchor">
          {'->'} {anchor ? `instead of ${moveLabel(anchor)}` : 'alternative start'}
        </span>
        {isCollapsed && nested.length > 0 && (
          <span className="variation-count">{nested.length}</span>
        )}
      </div>
      {isCollapsed ? (
        <div className="variation-preview">
          <MoveGroupView
            group={groups[0]}
            currentNodeId={currentNodeId}
            onSelect={onSelect}
            onDelete={onDelete}
          />
          <span className="variation-more">…</span>
        </div>
      ) : (
        <div className="variation-body">
          <NotationLine
            start={start}
            children={children}
            currentNodeId={currentNodeId}
            onSelect={onSelect}
            onDelete={onDelete}
            collapsed={collapsed}
            onToggle={onToggle}
          />
          <VariationTree
            entries={nested}
            children={children}
            currentNodeId={currentNodeId}
            onSelect={onSelect}
            onDelete={onDelete}
            collapsed={collapsed}
            onToggle={onToggle}
          />
        </div>
      )}
    </div>
  )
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

  useEffect(() => {
    let cancelled = false
    setLoaded(false)
    setActiveId(null)
    setCurrentNodeId(null)
    setEditingId(null)
    setCollapsed(new Set())
    void Promise.all([loadVariations(), loadReviewStats()]).then(([list, stats]) => {
      if (cancelled) return
      setAllVariations(list)
      setPerfStats(stats)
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
  const orientation = side === 'b' ? 'black' : 'white'

  const changeSide = async (nextSide: RepertoireSide) => {
    if (!study || nextSide === side) return
    const nextStudy: Study = { ...study, side: nextSide }
    onStudyChange?.(nextStudy)
    try {
      const studies = await loadStudies()
      const updated = studies.map((item) => (item.id === study.id ? { ...item, side: nextSide } : item))
      // If the study wasn't found (edge case), still persist the updated list with it.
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
  const rootChildren = tree.children.get(null) ?? []
  const mainStart = rootChildren[0] ?? null
  const rootVariations = rootChildren.slice(1)
  const branchEntries: BranchEntry[] = mainStart
    ? [
        ...rootVariations.map((node) => ({ node, anchor: mainStart })),
        ...collectBranches(mainStart, tree.children),
      ]
    : []
  const nextNode = tree.children.get(currentNodeId)?.[0] ?? null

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
    setActiveId(variation.id)
    setCurrentNodeId(null)
    setEditingId(variation.id)
    setDraft(variation.name)
  }

  const startRename = (variation: Variation) => {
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

  const removeVariation = (variation: Variation) => {
    if (!window.confirm(`Delete "${variation.name}" and its moves?`)) return
    persist(allVariations.filter((item) => item.id !== variation.id))
    if (activeId === variation.id) {
      setActiveId(null)
      setCurrentNodeId(null)
    }
    if (editingId === variation.id) setEditingId(null)
  }

  const selectVariation = (variation: Variation) => {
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

  const removeNode = (node: MoveNode) => {
    if (!active) return
    if (!window.confirm(`Delete ${node.san} and all continuations?`)) return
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
      if (key === 'ArrowLeft') {
        setCurrentNodeId((id) => (id ? active.moves.find((node) => node.id === id)?.parentId ?? null : null))
      } else if (key === 'ArrowRight') {
        setCurrentNodeId((id) => tree.children.get(id)?.[0]?.id ?? id)
      } else if (key === 'Home') {
        setCurrentNodeId(null)
      } else {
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

  return (
    <>
      <div className="board-area">
        <Board
          fen={boardFen}
          lastMove={boardLastMove}
          onMove={active ? handleMove : undefined}
          theme={theme}
          orientation={orientation}
        />
      </div>

      <aside className="variations" aria-label="Variations">
        <div className="variations-head">
          <span className="studies-title">Variations</span>
          {study && (
            <button type="button" className="variations-add" onClick={addVariation} title="New variation">
              +
            </button>
          )}
        </div>

        {study && (
          <div className="repertoire-side" aria-label="Repertoire side">
            <span className="repertoire-side-label">Repertoire side</span>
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
          </div>
        )}

        {!study ? (
          <p className="panel-empty">Select a study to create variations.</p>
        ) : !loaded ? null : variations.length === 0 ? (
          <p className="panel-empty">No variations yet.</p>
        ) : (
          <div className="variation-list">
            {variations.map((variation) => (
              <div
                key={variation.id}
                className={`variation-item${activeId === variation.id ? ' is-active' : ''}`}
              >
                <div className="variation-row" onClick={() => selectVariation(variation)}>
                  {editingId === variation.id ? (
                    <input
                      className="study-input"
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

                  <span className="study-actions">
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
                      title="Delete"
                      aria-label={`Delete ${variation.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        removeVariation(variation)
                      }}
                    >
                      ×
                    </button>
                  </span>
                </div>

                {activeId === variation.id && (() => {
                  const stats = statsByVariationId.get(variation.id) ?? emptyPerformanceStats(variation.id, variation.studyId)
                  const diff = assessDifficulty(stats, baseline)
                  const avg = stats.timedMoveCount > 0 ? (stats.totalMoveTimeMs / stats.timedMoveCount / 1000).toFixed(1) : null
                  const err = stats.timedMoveCount + stats.incorrectAttempts > 0
                    ? Math.round((stats.incorrectAttempts / (stats.timedMoveCount + stats.incorrectAttempts)) * 100)
                    : null
                  return (
                  <div className="move-tree" role="tree" aria-label={`Moves of ${variation.name}`}>
                    <div className="variation-meta" aria-label="Variation performance">
                      <span className={`difficulty-badge is-${diff.label}`}>{diff.label === 'provisional' ? 'Provisional' : diff.label}</span>
                      <span className="variation-meta-stat">{stats.attempts} attempt{stats.attempts === 1 ? '' : 's'}</span>
                      {avg && <span className="variation-meta-stat">{avg}s avg</span>}
                      {err !== null && <span className="variation-meta-stat">{err}% errors</span>}
                    </div>
                    <div className="move-nav" role="group" aria-label="Move navigation">
                      <button
                        type="button"
                        className="move-nav-btn"
                        onClick={goStart}
                        disabled={currentNodeId === null}
                        title="Go to beginning (Home)"
                      >
                        Start
                      </button>
                      <button
                        type="button"
                        className="move-nav-btn"
                        onClick={goPrev}
                        disabled={currentNodeId === null}
                        title="Previous move (Left arrow)"
                        aria-label="Previous move"
                      >
                        Prev
                      </button>
                      <span className="move-nav-label">
                        {currentNode
                          ? `${currentNode.moveNumber}. ${currentNode.san}`
                          : 'Start position'}
                      </span>
                      <button
                        type="button"
                        className="move-nav-btn"
                        onClick={goNext}
                        disabled={!nextNode}
                        title="Next move (Right arrow)"
                        aria-label="Next move"
                      >
                        Next
                      </button>
                      <button
                        type="button"
                        className="move-nav-btn"
                        onClick={goEnd}
                        disabled={!nextNode}
                        title="Go to end of line (End)"
                      >
                        End
                      </button>
                    </div>

                    <div className="move-notation">
                      {tree.children.size === 0 ? (
                        <p className="move-empty">Play a move on the board to start.</p>
                      ) : (
                        <>
                          <div className="main-line">
                            <button
                              type="button"
                              role="treeitem"
                              aria-selected={currentNodeId === null}
                              className={`notation-start-token${currentNodeId === null ? ' is-active' : ''}`}
                              onClick={() => setCurrentNodeId(null)}
                            >
                              Start position
                            </button>
                            <NotationLine
                              start={mainStart}
                              children={tree.children}
                              currentNodeId={currentNodeId}
                              onSelect={setCurrentNodeId}
                              onDelete={removeNode}
                              collapsed={collapsed}
                              onToggle={toggleVariation}
                            />
                          </div>
                          {branchEntries.length > 0 && (
                            <>
                              <div className="variation-divider">
                                <span>Side variations</span>
                              </div>
                              <VariationTree
                                entries={branchEntries}
                                children={tree.children}
                                currentNodeId={currentNodeId}
                                onSelect={setCurrentNodeId}
                                onDelete={removeNode}
                                collapsed={collapsed}
                                onToggle={toggleVariation}
                              />
                            </>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  )
                })()}
              </div>
            ))}
          </div>
        )}
      </aside>
    </>
  )
}
