import { useMemo, useState } from 'react'
import { loadStudies, loadVariations, saveStudies, saveVariations } from '../lib/studies'
import type { RepertoireSide, Study, Variation } from '../lib/studies'
import { parsePgnImport, type PgnImportResult } from '../lib/pgnImport'

type Props = {
  studies: Study[]
  onClose: () => void
  onImported: (study: Study) => void
}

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

function headerLine(headers: Record<string, string>): string {
  const parts = [headers.Event, headers.Date, headers.Site, headers.Result]
    .filter((value) => value && value !== '?')
  return parts.join(' · ')
}

export default function PgnImportDialog({ studies, onClose, onImported }: Props) {
  const [text, setText] = useState('')
  const [result, setResult] = useState<PgnImportResult | null>(null)
  const [destinationMode, setDestinationMode] = useState<'existing' | 'new'>(studies.length > 0 ? 'existing' : 'new')
  const [selectedStudyId, setSelectedStudyId] = useState<string>(studies[0]?.id ?? '')
  const [newStudyName, setNewStudyName] = useState('')
  const [newStudySide, setNewStudySide] = useState<RepertoireSide>('w')
  const [importing, setImporting] = useState(false)

  const studyOptions = useMemo(() => {
    const byId = new Map(studies.map((study) => [study.id, study]))
    return studies.map((study) => ({
      id: study.id,
      label: `${'\u00a0\u00a0'.repeat(depthOf(study, byId))}${study.name} (${study.side === 'b' ? 'Black' : 'White'})`,
    }))
  }, [studies])

  const validGames = useMemo(() => (result ? result.games.filter((game) => game.valid) : []), [result])
  const destinationStudy = studies.find((study) => study.id === selectedStudyId) ?? null
  const canImport =
    !importing &&
    validGames.length > 0 &&
    (destinationMode === 'new' ? newStudyName.trim().length > 0 : destinationStudy !== null)

  const handlePreview = () => {
    setResult(parsePgnImport(text))
  }

  const handleImport = async () => {
    if (!canImport) return
    setImporting(true)
    try {
      const now = new Date().toISOString()
      let study: Study
      if (destinationMode === 'new') {
        study = {
          id: crypto.randomUUID(),
          name: newStudyName.trim(),
          parentId: null,
          createdAt: now,
          side: newStudySide,
        }
        const currentStudies = await loadStudies()
        saveStudies([...currentStudies, study])
      } else {
        study = destinationStudy!
      }

      const nameCounts = new Map<string, number>()
      const newVariations: Variation[] = validGames.map((game) => {
        const seen = (nameCounts.get(game.name) ?? 0) + 1
        nameCounts.set(game.name, seen)
        return {
          id: crypto.randomUUID(),
          studyId: study.id,
          name: seen > 1 ? `${game.name} (${seen})` : game.name,
          startFen: game.startFen,
          createdAt: now,
          moves: game.moves,
        }
      })

      const allVariations = await loadVariations()
      saveVariations([...allVariations, ...newVariations])
      // Let the study workspace reload its variation list live (it otherwise
      // only reloads when the selected study changes).
      window.dispatchEvent(
        new CustomEvent('chess:pgn-imported', { detail: { variationId: newVariations[0]?.id ?? null } }),
      )
      onImported(study)
    } finally {
      setImporting(false)
    }
  }

  return (
    <div
      className="pgn-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="pgn-dialog panel" role="dialog" aria-modal="true" aria-label="Import PGN">
        <div className="panel-head">
          <div className="panel-title-wrap">
            <span className="panel-title">Import PGN</span>
          </div>
          <button type="button" className="panel-icon-btn" onClick={onClose} aria-label="Close import dialog">
            ×
          </button>
        </div>

        <div className="pgn-body scroll-area">
          <label className="pgn-label" htmlFor="pgn-import-text">
            Paste PGN (one or more games, e.g. copied from Lichess)
          </label>
          <textarea
            id="pgn-import-text"
            className="pgn-textarea"
            value={text}
            rows={9}
            spellCheck={false}
            placeholder={'[Event "FICGS..."]\n[Site "lichess.org"]\n[White "you"]\n[Black "opponent"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 ...'}
            onChange={(event) => {
              setText(event.target.value)
              if (result) setResult(null)
            }}
          />

          <div className="pgn-actions-row">
            <button type="button" className="review-secondary" onClick={handlePreview} disabled={!text.trim()}>
              Preview import
            </button>
            {result && (
              <span className="variation-sub-meta">
                {result.games.length} game{result.games.length === 1 ? '' : 's'} parsed · {validGames.length} valid
              </span>
            )}
          </div>

          {result && result.errors.length > 0 && (
            <div className="puzzle-error" role="alert">
              <span>{result.errors.join(' ')}</span>
            </div>
          )}

          {result && result.games.length > 0 && (
            <>
              <div className="pgn-destination">
                <span className="pgn-label">Destination study</span>
                <div className="engine-toggles pgn-destination-toggle" role="group" aria-label="Destination">
                  <button
                    type="button"
                    aria-pressed={destinationMode === 'existing'}
                    disabled={studies.length === 0}
                    onClick={() => setDestinationMode('existing')}
                  >
                    Existing study
                  </button>
                  <button
                    type="button"
                    aria-pressed={destinationMode === 'new'}
                    onClick={() => setDestinationMode('new')}
                  >
                    New study
                  </button>
                </div>

                {destinationMode === 'existing' ? (
                  <select
                    className="pgn-select"
                    value={selectedStudyId}
                    onChange={(event) => setSelectedStudyId(event.target.value)}
                    aria-label="Destination study"
                  >
                    {studyOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="pgn-new-study">
                    <input
                      className="pgn-input"
                      value={newStudyName}
                      placeholder={result.games[0]?.headers.Event || 'New study name'}
                      onChange={(event) => setNewStudyName(event.target.value)}
                      aria-label="New study name"
                    />
                    <select
                      className="pgn-select pgn-side-select"
                      value={newStudySide}
                      onChange={(event) => setNewStudySide(event.target.value as RepertoireSide)}
                      aria-label="Repertoire side for the new study"
                    >
                      <option value="w">White</option>
                      <option value="b">Black</option>
                    </select>
                  </div>
                )}
              </div>

              <div className="pgn-games">
                {result.games.map((game) => (
                  <div key={game.index} className={`pgn-game-card${game.valid ? '' : ' is-invalid'}`}>
                    <div className="pgn-game-head">
                      <span className="pgn-game-name">{game.name}</span>
                      <span className={`difficulty-badge ${game.valid ? 'is-easy' : 'is-difficult'}`}>
                        {game.valid ? 'Valid' : 'Invalid'}
                      </span>
                    </div>
                    <p className="pgn-game-meta">
                      {headerLine(game.headers)}
                      {game.result && game.result !== '*' ? ` · Result ${game.result}` : ''}
                    </p>
                    <p className="pgn-game-stats">
                      {game.moveCount} moves · {game.variationCount} variation point{game.variationCount === 1 ? '' : 's'}
                    </p>
                    {game.errors.map((error, i) => (
                      <p key={i} className="pgn-game-error">
                        {error}
                      </p>
                    ))}
                    {game.valid && (
                      <details className="pgn-game-preview">
                        <summary>Preview move tree</summary>
                        <pre>{game.previewLines.join('\n')}</pre>
                      </details>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="pgn-footer">
          <span className="pgn-footer-note">
            Imported games are added as new variations. Existing studies and variations are never modified.
          </span>
          <div className="pgn-footer-actions">
            <button type="button" className="review-secondary" onClick={onClose} disabled={importing}>
              Cancel
            </button>
            <button type="button" className="review-primary" onClick={() => void handleImport()} disabled={!canImport}>
              {importing
                ? 'Importing…'
                : `Import ${validGames.length} game${validGames.length === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
