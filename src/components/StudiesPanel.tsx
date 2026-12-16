import { useEffect, useMemo, useState } from 'react'
import { loadStudies, saveStudies } from '../lib/studies'
import type { Study } from '../lib/studies'
import PgnImportDialog from './PgnImportDialog'

type TreeNode = Study & { children: TreeNode[] }
type Row = { study: Study; depth: number; hasChildren: boolean }

function buildRows(studies: Study[], expanded: Set<string>): Row[] {
  const nodes = new Map<string, TreeNode>()
  for (const study of studies) nodes.set(study.id, { ...study, children: [] })

  const roots: TreeNode[] = []
  for (const study of studies) {
    const node = nodes.get(study.id)!
    const parent = study.parentId ? nodes.get(study.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }

  const rows: Row[] = []
  const walk = (list: TreeNode[], depth: number) => {
    for (const node of list) {
      rows.push({ study: node, depth, hasChildren: node.children.length > 0 })
      if (node.children.length > 0 && expanded.has(node.id)) walk(node.children, depth + 1)
    }
  }
  walk(roots, 0)
  return rows
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      {open ? (
        <path d="M2.5 4.5L6 8l3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M4.5 2.5L8 6l-3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  )
}

type StudiesPanelProps = {
  onSelectStudy?: (study: Study | null) => void
  /** When the parent updates the selected study (e.g. side change), keep selection in sync. */
  syncedStudy?: Study | null
}

export default function StudiesPanel({ onSelectStudy, syncedStudy }: StudiesPanelProps) {
  const [studies, setStudies] = useState<Study[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loaded, setLoaded] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [pendingDelete, setPendingDelete] = useState<Study | null>(null)
  const [showPgnImport, setShowPgnImport] = useState(false)

  useEffect(() => {
    let cancelled = false
    void loadStudies().then((list) => {
      if (cancelled) return
      setStudies(list)
      setExpanded(new Set(list.map((study) => study.id)))
      setLoaded(true)
      if (list.length > 0 && !selectedId) {
        setSelectedId(list[0].id)
        onSelectStudy?.(list[0])
      }
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Keep local list/selection in sync when parent mutates the active study (e.g. side change).
  useEffect(() => {
    if (!syncedStudy) return
    setStudies((prev) => {
      const idx = prev.findIndex((s) => s.id === syncedStudy.id)
      if (idx === -1) return prev
      const current = prev[idx]
      if (
        current.name === syncedStudy.name &&
        current.parentId === syncedStudy.parentId &&
        current.side === syncedStudy.side
      ) {
        return prev
      }
      const next = [...prev]
      next[idx] = { ...current, ...syncedStudy }
      return next
    })
  }, [syncedStudy])

  const rows = useMemo(() => buildRows(studies, expanded), [studies, expanded])

  const commit = (next: Study[]) => {
    setStudies(next)
    saveStudies(next)
  }

  const add = (parentId: string | null) => {
    const parent = parentId ? studies.find((s) => s.id === parentId) : undefined
    const study: Study = {
      id: crypto.randomUUID(),
      name: 'New study',
      parentId,
      createdAt: new Date().toISOString(),
      side: parent?.side ?? 'w',
    }
    commit([...studies, study])
    if (parentId) {
      setExpanded((prev) => new Set(prev).add(parentId))
    }
    setPendingDelete(null)
    setSelectedId(study.id)
    setEditingId(study.id)
    setDraft(study.name)
    onSelectStudy?.(study)
  }

  const startRename = (study: Study) => {
    setPendingDelete(null)
    setSelectedId(study.id)
    setEditingId(study.id)
    setDraft(study.name)
    onSelectStudy?.(study)
  }

  const finishRename = () => {
    if (!editingId) return
    const id = editingId
    const name = draft.trim()
    setEditingId(null)
    setDraft('')
    if (!name) return
    const current = studies.find((s) => s.id === id)
    if (!current || current.name === name) return
    const next = studies.map((s) => (s.id === id ? { ...s, name } : s))
    commit(next)
    onSelectStudy?.(next.find((s) => s.id === id) ?? null)
  }

  const confirmRemove = (study: Study) => {
    const doomed = new Set([study.id])
    let added = true
    while (added) {
      added = false
      for (const candidate of studies) {
        if (candidate.parentId && doomed.has(candidate.parentId) && !doomed.has(candidate.id)) {
          doomed.add(candidate.id)
          added = true
        }
      }
    }
    const remaining = studies.filter((s) => !doomed.has(s.id))
    commit(remaining)
    setPendingDelete(null)
    if (editingId && doomed.has(editingId)) setEditingId(null)
    if (selectedId && doomed.has(selectedId)) {
      const fallback = remaining[0] ?? null
      setSelectedId(fallback?.id ?? null)
      onSelectStudy?.(fallback)
    }
    setExpanded((prev) => new Set([...prev].filter((id) => !doomed.has(id))))
  }

  const toggle = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <>
    <aside className="panel studies" aria-label="Studies">
      <div className="panel-head">
        <div className="panel-title-wrap">
          <span className="panel-title">Studies</span>
        </div>
        <button
          type="button"
          className="panel-icon-btn"
          onClick={() => add(null)}
          title="New study"
          aria-label="New study"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {pendingDelete && (
        <div className="confirm-bar" role="alert">
          <span>Delete “{pendingDelete.name}”?</span>
          <div className="confirm-bar-actions">
            <button type="button" className="confirm-btn" onClick={() => setPendingDelete(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="confirm-btn is-danger"
              onClick={() => confirmRemove(pendingDelete)}
            >
              Delete
            </button>
          </div>
        </div>
      )}

      <div className="study-tree scroll-area" role="tree">
        {loaded &&
          (rows.length === 0 ? (
            <p className="panel-empty">No studies yet. Create one to organize your repertoire.</p>
          ) : (
            rows.map(({ study, depth, hasChildren }) => {
              const isOpen = expanded.has(study.id)
              return (
                <div
                  key={study.id}
                  className={`study-row${selectedId === study.id ? ' is-active' : ''}`}
                  style={{ paddingLeft: 6 + depth * 14 }}
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-expanded={hasChildren ? isOpen : undefined}
                  aria-selected={selectedId === study.id}
                  onClick={() => {
                    setSelectedId(study.id)
                    onSelectStudy?.(study)
                  }}
                  onDoubleClick={() => startRename(study)}
                >
                  {hasChildren ? (
                    <button
                      type="button"
                      className="study-toggle"
                      onClick={(event) => {
                        event.stopPropagation()
                        toggle(study.id)
                      }}
                      aria-label={isOpen ? 'Collapse study' : 'Expand study'}
                    >
                      <Chevron open={isOpen} />
                    </button>
                  ) : (
                    <span className="study-spacer" />
                  )}

                  <span
                    className={`study-side-pip${study.side === 'b' ? ' is-black' : ''}`}
                    title={study.side === 'b' ? 'Black repertoire' : 'White repertoire'}
                  />

                  {editingId === study.id ? (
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
                    <span className="study-name" title={study.name}>
                      {study.name}
                    </span>
                  )}

                  <span className="row-actions">
                    <button
                      type="button"
                      title="Add sub-study"
                      aria-label={`Add sub-study to ${study.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        add(study.id)
                      }}
                    >
                      +
                    </button>
                    <button
                      type="button"
                      title="Rename"
                      aria-label={`Rename ${study.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        startRename(study)
                      }}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="is-danger"
                      title="Delete"
                      aria-label={`Delete ${study.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        setPendingDelete(study)
                      }}
                    >
                      ×
                    </button>
                  </span>
                </div>
              )
            })
          ))}
      </div>

      <button type="button" className="study-new" onClick={() => setShowPgnImport(true)}>
        <span className="study-new-plus" aria-hidden="true">↓</span>
        <span>Import PGN</span>
      </button>

      <button type="button" className="study-new" onClick={() => add(null)}>
        <span className="study-new-plus" aria-hidden="true">+</span>
        <span>New study</span>
      </button>
    </aside>
    {showPgnImport && (
      <PgnImportDialog
        studies={studies}
        onClose={() => setShowPgnImport(false)}
        onImported={(study) => {
          setShowPgnImport(false)
          void loadStudies().then((list) => {
            setStudies(list)
            setExpanded(new Set(list.map((item) => item.id)))
            setSelectedId(study.id)
            onSelectStudy?.(study)
          })
        }}
      />
    )}
    </>
  )
}
