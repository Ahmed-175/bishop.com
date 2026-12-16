# PROJECT CONTEXT

## Vision

A fast, offline-first desktop application for building, maintaining, and reviewing a personal chess repertoire. The app should make it effortless to study your own lines and reinforce them through structured review.

## Scope

Current scope is limited to two product areas:

1. **Repertoire** — organize and manage opening lines you play.
2. **Review** — study and reinforce repertoire lines over time.

Everything else (analysis engines, online play, accounts, cloud sync, etc.) is out of scope for now.

## Technology Stack

- **Runtime:** Electron (main + preload + renderer processes)
- **UI:** React 19 + TypeScript
- **Build tooling:** Vite (renderer), `tsc` (main/preload)
- **Chess rules:** `chess.js`
- **Pieces:** cburnett SVG set (GPLv2+), see `src/assets/pieces/README.md`
- **Puzzle source:** local Lichess puzzle CSV (`assets/lichess_db_puzzle.csv`), imported into SQLite
- **PGN parsing:** `@mliebelt/pgn-parser` (full PGN AST: headers, nested variations, comments, NAGs)
- **Persistence:** JSON files in Electron `userData` for studies/variations; SQLite (`review.db`) for repertoire review + puzzle scheduling/data; accessed via IPC
- **Package manager:** npm

No PGN, engine, or cloud-sync dependencies are installed.

## Architecture

```
electron/
  main.ts        Electron main process: window lifecycle, navigation/window security
  preload.ts     Sandboxed preload: exposes a minimal `window.desktop` API via contextBridge

src/
  main.tsx       React entry point
  App.tsx        Shell: top bar, Repertoire/Review navigation, workspace
  components/
    Board.tsx    Chessboard: rendering, drag-and-drop, click-to-move; optional controlled FEN
    StudiesPanel.tsx  Hierarchical Studies tree: create, rename, delete, expand/collapse
    StudyWorkspace.tsx  Variations panel, move navigation, branching move tree
    ReviewWorkspace.tsx  Repertoire review session against saved variation lines
    PuzzlesWorkspace.tsx Puzzle training/review session (adaptive difficulty + FSRS)
    EvalBar.tsx Stockfish evaluation bar
    PgnImportDialog.tsx Paste-PGN import dialog (preview, destination study, validation errors)
  lib/
    studies.ts   Study/variation models, validation, persistence adapters
    review.ts    Repertoire review selection/step logic
    reviewStore.ts Review card/log persistence bridge
    puzzles.ts   Puzzle model/parsing/solution-preparation helpers
    puzzleStore.ts Puzzle status/next/save IPC bridge
    pgnImport.ts PGN text -> validated MoveNode trees (preview + conversion)
    engine.ts Stockfish client lib (types/format helpers for the main-process engine)
    sound.ts     Web Audio move/capture sounds (no audio assets)
  assets/pieces/ cburnett SVG pieces (wK..bP) + attribution
  styles.css     Global monochrome theme, board themes, Studies/Variations styling
  types.d.ts     Renderer types for the `window.desktop` bridge
  vite-env.d.ts  Vite client types

index.html       Renderer HTML shell with a Content-Security-Policy
vite.config.mts  Renderer build/dev-server config
tsconfig.json    Renderer TypeScript config (no emit; Vite bundles)
tsconfig.electron.json  Main/preload TypeScript config (CommonJS output to dist-electron/)
scripts/dev.mjs  Compiles main/preload, starts Vite, then launches Electron
```

Process model and security posture:

- The renderer runs with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`.
- `preload.ts` is the only bridge to the renderer; it exposes a small read-only `window.desktop` object plus Studies/Variations/Review/Puzzles IPC. New capabilities must be added explicitly (IPC + contextBridge).
- In-app navigation is blocked; external `https://` links open in the system browser.
- A strict CSP is declared in `index.html`.
- TypeScript is compiled to CommonJS for Electron because the package is not ESM (`"type"` is unset). Keep this in mind if adding ESM-only tooling.

Build outputs: `dist/` (renderer) and `dist-electron/` (main + preload).

## Studies Model

- `Study = { id, name, parentId, createdAt, side? }`; `parentId` is `null` for roots, and nesting is unlimited.
- `side` is the repertoire/player color for that Study: `'w'` (White, default) or `'b'` (Black). Existing studies without `side` are normalized to White on load for backward compatibility.
- The side is editable per Study in the Repertoire workspace and is persisted with the Study.
- Studies are stored flat and assembled into a tree at render time; deleting a Study removes its whole subtree.
- Persistence is written to `studies.json` in Electron `userData` through the `studies:load` / `studies:save` IPC handlers. Browser-only runs fall back to localStorage.
- The model is intentionally minimal so studies can later carry positions, variations, and training data without restructuring the hierarchy.

## Variations Model

- A Study holds any number of variations; each is an independent branching move tree.
- `Variation = { id, studyId, name, startFen, createdAt, moves }`, where `moves` is a flat list of `MoveNode`s.
- `MoveNode = { id, parentId, san, from, to, promotion?, fen, moveNumber, turn }`; `parentId` links each move to the position it was played from, and `fen` is the resulting position.
- The tree is assembled at render time; moves can branch from any node (including the start position), with unlimited depth. Deleting a move removes its whole continuation subtree.
- Playing a legal move on the board appends it under the currently selected node; replaying an existing move navigates instead of duplicating it.
- Move navigation uses Start/Prev/Next/End controls plus Left/Right arrows (Home/End also work) while a variation is selected. Next follows the first child; End follows the main continuation to a leaf.
- The move list shows a fixed move-number column, readable SAN, depth-based indentation, and a strong accent bar/background for the current move.
- Variations and moves are stored in `variations.json` in Electron `userData` through `variations:load` / `variations:save`; browser-only runs fall back to localStorage.
- Not included yet: spaced repetition scheduling and PGN interchange.

## Review Workflow

- Review can cover one Study or the entire repertoire (including nested descendant Studies).
- Each session randomly selects one eligible variation (a variation with at least one move for the Study's repertoire side). Selection prioritizes due FSRS cards, then new variations; when alternatives exist it avoids repeating the most recently reviewed variation. The selected variation stays fixed for the whole session.
- A random target line path is chosen inside that variation so opponent auto-play is consistent through branches. The user may still play any other valid repertoire move at a branching point; the session then continues from that chosen branch.
- Review respects each Study's repertoire side. Only the player's-side moves are prompted/graded; opponent moves are auto-played (including leading opponent moves, e.g. Black repertoires) with a short delay (~450ms). The user is never asked to play an opponent move.
- Sessions always start from the variation's initial/start position (initial chess position by default) and auto-replay preceding/opponent moves as needed before the first user move.
- Moves are validated by origin, destination, and promotion against saved repertoire moves; wrong legal moves are rejected, the board is restored, and the expected SAN (or alternatives) is shown.
- When the line is completed, the user rates recall as Again / Hard / Good / Easy. FSRS (ts-fsrs) schedules the next due date and persists card state + review log in local SQLite (`review.db` in Electron userData). Due reviews remain available after restart.

- Review timing is automatic: only the user's thinking time is counted (timer starts when a user move is expected and stops on submission/rating). Opponent auto-moves and app delays are excluded. Per attempt the app stores total solving time, avg move time, timed-move count, incorrect attempts, and result.
- Personal difficulty is computed transparently per variation (not an FSRS replacement): `Easy` / `Moderate` / `Difficult`, or `Provisional` until enough data exists (>=3 attempts and >=4 timed moves). Scoring compares avg thinking time, error rate, mistakes, and historical success rate against the user's baseline and recalculates over time. Review selection gives mild priority to difficult/frequently forgotten variations while keeping FSRS due scheduling intact.

## Board Implementation

- `Board.tsx` renders a position from an optional `fen` prop; `lastMove` and `onMove` are controlled by the parent. Displays the legal-move/selection state locally.
- `orientation` (`white` | `black`) flips the board and coordinate labels for repertoire perspective.
- `onMove` may return `false` to reject a move; the board then undoes it and restores the controlled position (used by Review).
- Board state uses one `Chess` instance plus a piece list with stable IDs so React can animate moves via CSS transforms (~190 ms).
- Interaction is handled with pointer events on the board element: drag-and-drop and click-to-move share one selection model (left button).
- Right-click drag draws arrow annotations (`from` -> `to`). Multiple arrows are supported; drawing the same arrow again toggles/removes it. Arrows are stored in local board state, remain visible while the position is unchanged, and are cleared when the position changes (navigation or an accepted move).
- Last move and selected squares are highlighted with the single accent color (`#c9a15c`); legal targets show neutral dots, captures show rings.
- Sounds are synthesized with Web Audio: a short wood knock for moves, a deeper double knock for captures.
- Two board themes: Classic (default, white/chess.com green) and Light blue (white/soft blue). The rest of the UI remains black and white.
- Promotion currently auto-promotes to a queen.

## Commands

- `npm run dev` — start Vite and launch Electron in development.
- `npm run build` — type-check/compile main + preload, then build the renderer.
- `npm start` — build and run the production bundle.

## Implementation Status

Done:

- Project initialized with npm; secure Electron main process and sandboxed preload.
- React + TypeScript renderer wired to Vite; development and production startup verified.
- Monochrome black/white visual foundation: pure black background, grayscale surfaces, single brass accent.
- Board UI: 8×8 grid, cburnett SVG pieces, coordinates, turn/status line.
- Full legal move validation via chess.js, including castling, en passant, and promotion (auto-queen).
- Drag-and-drop and click-to-move with animated piece movement.
- Last-move highlighting, selection, legal-move dots and capture rings.
- Right-click drag arrow annotations (multiple arrows, toggle/remove by redrawing same arrow, cleared on position changes).
- Move/capture sounds.
- Minimal navigation shell with functional Repertoire, Review, and Puzzles views.
- Studies tree: create roots and nested studies (unlimited depth), rename, cascade delete, expand/collapse.
- Per-study repertoire side (White/Black), persisted with the Study and defaulting to White for new/existing studies.
- Study persistence through an Electron-managed JSON file, verified across application restarts.
- Variations: create, rename, delete, select, and play moves on the board to build a branching move tree.
- Move tree: Start/Prev/Next/End toolbar and keyboard navigation, with controlled board updates.
- Readable move notation: larger type, aligned move numbers, depth indentation, and a prominent current-move state.
- Move-tree navigation by clicking any node; alternative moves create siblings under the same parent position.
- Per-move delete removes the continuation subtree; active-line highlighting follows the selected node.
- Variation/move persistence through Electron IPC, verified across application restarts.
- Review sessions by Study or entire repertoire (including descendant Studies), one randomly selected variation per session.
- Review respects repertoire side (board orientation + only player moves prompted/graded). Opponent moves (including leading moves) auto-play with a short delay; multiple valid user branches are accepted.
- FSRS spaced repetition (ts-fsrs): per-variation review cards/logs (due, stability, difficulty, reps/lapses, review history) stored locally in SQLite (
eview.db) via Electron IPC; Again/Hard/Good/Easy rating schedules next due date; due variations prioritized.
- Correct/incorrect feedback, automatic board restore after wrong moves, and session rating/summary.
- Board themes: Classic (default) and Light blue, switchable from the top bar.
- Increased interface typography and spacing across navigation, panels, controls, labels, dialogs/confirm flows, and review; significantly larger move notation.
- Puzzles section: local CSV->SQLite import, adaptive Lichess-rating difficulty, New/Due puzzle modes, solution validation with auto-played opponent setup/response moves, retry/reveal, and independent FSRS scheduling/history in SQLite.

## Puzzle Workflow

- Puzzles are sourced from the local Lichess CSV at `assets/lichess_db_puzzle.csv` (original file preserved; never modified). The one-time import streams the CSV line-by-line in a worker thread (never in the renderer, never whole-file in RAM; peak RSS during tests ~85–100 MB) and inserts in 5,000-row transactions with prepared statements (malformed/short rows are skipped; `INSERT OR IGNORE` on the id PK makes resumes duplicate-free). It builds rating/popularity indexes, a `puzzle_categories` summary (counts per discovered theme/opening tag via in-stream aggregation, 1,672 categories on the full dataset), and an FTS5 index over themes/opening tags (`tokenize='unicode61'`; the previous `tokenchars` directive failed to parse and silently disabled FTS). Import progress (`puzzles_backfill_done_rows`, `puzzles_count`) is persisted so an interrupted import/backfill resumes instead of restarting; full-import re-runs were verified to add zero duplicates and an interrupted 300k-row slice recovered to exactly 300,000 rows. Dataset on disk: 6,217,718 puzzles, count = distinct ids. On the full dataset, FTS topic queries take 0.01–0.04s and exact-rating picks ~0.1s vs. multi-second instr scans and >4 min ABS-ordered scans previously.
- Crash hardening (Dec 2026): `puzzles:status`/`puzzles:next` never await the import and never throw — they kick the single-flight background worker, return immediately with meta-cached counts, and surface `error`/`importError` strings the UI renders with a Retry button. The renderer loads status once and polls only while importing. Puzzle picking uses exact-rating equality probes (rating index) instead of `ORDER BY ABS(rating-?)` range scans, which took >4 min on the real DB and froze the main process. Counts during import use `app_meta` totals + the small due-cards table, never full-table scans per poll.
- Stored puzzle data includes id, FEN, moves (UCI), rating, rating deviation, popularity, themes, opening tags, move count, and game URL. Scheduling/history is separate from repertoire review (`puzzle_cards`, `puzzle_attempts`, `puzzle_state`, plus `puzzle_topic_stats` per-topic attempt/solved/time/mistake aggregates).
- Each session loads a puzzle by FEN. The first move in the Lichess solution sequence is the opponent's setup move, auto-played before solving; remaining moves alternate user solution / opponent response. Wrong moves give feedback and retries; reveal records the attempt as failed.
- FSRS (ts-fsrs) schedules each puzzle independently of repertoire review. After completion/failure the user rates Again/Hard/Good/Easy; attempts, mistakes, elapsed time, result, user level, and per-topic stats are persisted in SQLite. Due mode respects FSRS due dates (topic filters optional).
- Smart Training: categories are discovered from the actual dataset (`puzzle_categories`: phase/motif/mate/endgame/length/opening, human-readable labels + counts, rating buckets excluded from chips). Quick training = pick a smart-pick topic (weakest/neglected topics from `puzzle_topic_stats`, with reasons) or one chip; Custom = combine up to 6 topic chips with Easier/My level/Harder (±200 around the adaptive level, ±250 rating window widened only if empty — topic filters are never dropped). Matching counts come from FTS when available, else the category count / capped scan. Selection randomizes within the top pool, prefers popular puzzles, and excludes recently served ids. Focused sessions of 10/20/30 end with a summary (solved, accuracy, avg time, strongest/weakest topics). Difficulty stays adaptive: the user level moves gradually (max ±18) from results including first-try success — no assumed rating.

## Stockfish Analysis (Repertoire)

- Engine: local `assets/engines/stockfish/stockfish-windows-x86-64-universal.exe` (Stockfish 19; no download). The universal build runs as a wrapper + child engine process.
- `electron/engine.ts` is a single-instance UCI manager in the main process: lazy spawn on first analysis, `MultiPV 5`, 1 thread, 64 MB hash, `go depth 14` (~0.8s from startpos). Scores are converted to White's perspective in the main process. Superseding a search sends `stop` and waits for its `bestmove` acknowledgement before starting the next search (no stale bestmoves leak into new results); 30s timeout returns partial results. `dispose()` tree-kills the process family on quit (wrapper-only kills orphan the child). Renderer talks only via `engine:analyze`/`engine:stop` IPC (`src/lib/engine.ts`); the web preview has no engine and degrades gracefully.
- UI (`StudyWorkspace`): vertical eval bar beside the board (Lichess logistic win-% fill, White-anchored to White's board edge, labels like `+1.24`/`M3`, smooth 350ms transitions) and an Engine · Top moves panel (rank, SAN, evaluation). Clicking a candidate previews that move on the board — preview is renderer-only state, board moves are rejected while previewing, and the Study/move tree is never modified. Analysis always targets the saved node position and re-runs (250ms debounce, sequence-guarded) on navigation.
- Visibility: independent **Eval bar** / **Top moves** toggles persisted in localStorage (`chess-repertoire:engine-visibility:v1`); analysis is skipped entirely when both are hidden.

## Daily Reminders (background service)

- The Electron main process is a tray-resident background service: closing the window hides it to the system tray (only tray **Exit** — or app quit — terminates it). A single-instance lock focuses the existing instance instead of duplicating the scheduler. Tray menu: Open Application, Pause/Resume Reminders (checkbox), Start with Windows (checkbox), Exit; double-click opens the app.
- Windows startup: on first run (default on, persisted) the app registers itself in `HKCU\...\Run` via `app.setLoginItemSettings` with `--background`, so it launches silently in the tray at login and initializes the reminder scheduler immediately. Dev runs register the electron binary + app path; packaged runs register the app exe. The Reminders view toggles this.
- Scheduler (main process, 60s tick + startup check + `powerMonitor` resume): at configurable morning (09:00) and evening (19:00) slots it sends ONE combined native Windows notification when the daily goal (<10 rated puzzles today, counted from `puzzle_attempts`) is incomplete and/or repertoire reviews are due (`review_cards`). Progress is checked before sending; slots whose goals are already complete are logged as skipped. Multiple pending slots merge into a single notification.
- Missed reminders: state is persisted in SQLite (`reminder_settings`, `reminder_log` with `UNIQUE(day, kind)` dedupe). After startup/wake, today's passed-but-unsent slots fire once as a catch-up; previous days' slots are never sent (day key is always today, local time). No duplicates across restarts (log + unique constraint).
- Reminders view (`src/components/RemindersWorkspace.tsx`, IPC `reminders:get/set` via preload): enable/pause, start-with-Windows toggle, morning/evening times, today's puzzle progress, due-review count, login-item status, and recent reminder history. Notification clicks open the app window.

## Visual Design

- Dark charcoal UI (not pure black) with warm neutral surfaces, soft ivory text, muted sage accents, and a restrained warm accent for focus/annotations.
- Calm "study room" layout: spacious top bar, board as the visual centerpiece, quieter library/variations panels, and a distraction-reduced Review mode (no study library panel).
- Consistent component system (typography, spacing, radii, focus states, buttons/inputs/selects) with larger readable notation and controls; minimal borders/shadows and no dashboard/gamification clutter.
- Board themes keep their identity (Classic/Light blue) while harmonizing with the darker shell; arrow annotations use the warm accent.

- PGN import is implemented (see below); PGN export is not.

## PGN Import

- **Import PGN** (Studies panel footer) opens a dialog: paste one or more games (Lichess-compatible), preview, pick destination (existing study or new study with side), confirm. Games are appended as new variations — existing studies/variations are never overwritten. The first imported variation is activated in the workspace.
- Parsing uses `@mliebelt/pgn-parser`; conversion (`src/lib/pgnImport.ts`) validates every move with chess.js against the starting FEN (header `FEN` honoured), preserves exact branching/nesting (main child first), and stores comments/NAGs on `MoveNode.comment`/`nags` (comments also show as move-token tooltips). Invalid games are reported per-game and skipped; valid games in the same paste still import. Preview shows headers, move/variation counts, errors, and a rendered tree per game.
- Round-trip validated: deeply nested (3-level) variations serialize back to PGN and reparse to identical root-to-leaf paths and node counts.

Not started (intentionally):
- Moving studies between parents; moving variations between studies.
- Promotion picker, manual board-flip toggle (independent of repertoire side), settings.
- Review history UI / analytics.
- Packaging/distribution.
