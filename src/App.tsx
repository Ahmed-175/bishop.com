import { useState } from 'react'
import type { BoardTheme } from './components/Board'
import PuzzlesWorkspace from './components/PuzzlesWorkspace'
import ReviewWorkspace from './components/ReviewWorkspace'
import StudiesPanel from './components/StudiesPanel'
import StudyWorkspace from './components/StudyWorkspace'
import type { Study } from './lib/studies'

const NAV = ['Repertoire', 'Review', 'Puzzles'] as const

export default function App() {
  const [view, setView] = useState<(typeof NAV)[number]>('Repertoire')
  const [study, setStudy] = useState<Study | null>(null)
  const [theme, setTheme] = useState<BoardTheme>('classic')

  const handleStudyChange = (updated: Study | null) => {
    setStudy(updated)
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Chess <em>Repertoire</em>
        </div>

        <div className="topbar-right">
          <div className="theme-switch" role="group" aria-label="Board theme">
            <button
              type="button"
              aria-pressed={theme === 'classic'}
              onClick={() => setTheme('classic')}
            >
              Classic
            </button>
            <button type="button" aria-pressed={theme === 'blue'} onClick={() => setTheme('blue')}>
              Light blue
            </button>
          </div>

          <nav className="nav" aria-label="Primary">
            {NAV.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setView(item)}
                aria-current={view === item ? 'page' : undefined}
              >
                {item}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className={`workspace${view === 'Review' || view === 'Puzzles' ? ' is-review' : ''}`}>
        {view === 'Review' ? (
          <ReviewWorkspace theme={theme} />
        ) : view === 'Puzzles' ? (
          <PuzzlesWorkspace theme={theme} />
        ) : (
          <>
            <StudiesPanel onSelectStudy={setStudy} syncedStudy={study} />
            <StudyWorkspace study={study} theme={theme} onStudyChange={handleStudyChange} />
          </>
        )}
      </main>
    </div>
  )
}
