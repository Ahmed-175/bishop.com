import { useState } from 'react'
import type { BoardTheme } from './components/Board'
import PuzzlesWorkspace from './components/PuzzlesWorkspace'
import ReviewWorkspace from './components/ReviewWorkspace'
import StudiesPanel from './components/StudiesPanel'
import StudyWorkspace from './components/StudyWorkspace'
import type { Study } from './lib/studies'

const NAV = [
  { id: 'Repertoire', label: 'Repertoire' },
  { id: 'Review', label: 'Review' },
  { id: 'Puzzles', label: 'Puzzles' },
] as const

type NavId = (typeof NAV)[number]['id']

function NavIcon({ id }: { id: NavId }) {
  if (id === 'Repertoire') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M3 2.5h4.2c1 0 1.8.8 1.8 1.8V13c-.6-.5-1.3-.8-2.1-.8H3V2.5Zm10 0H8.8c-1 0-1.8.8-1.8 1.8V13c.6-.5 1.3-.8 2.1-.8H13V2.5Z"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (id === 'Review') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
        <path d="M8 5v3.2l2.2 1.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.2 3.2a1.6 1.6 0 1 1 3.2 0v.8h2.2c.5 0 .9.4.9.9v2.2h-.8a1.6 1.6 0 1 0 0 3.2h.8v2.2c0 .5-.4.9-.9.9H3.4c-.5 0-.9-.4-.9-.9V4.9c0-.5.4-.9.9-.9h2.8v-.8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export default function App() {
  const [view, setView] = useState<NavId>('Repertoire')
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
          <span>Chess Repertoire</span>
        </div>

        <nav className="nav" aria-label="Primary">
          {NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setView(item.id)}
              aria-current={view === item.id ? 'page' : undefined}
            >
              <NavIcon id={item.id} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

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
              Blue
            </button>
          </div>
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
