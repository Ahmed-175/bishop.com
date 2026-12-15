import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import path from 'node:path'

const devServerUrl = process.env.VITE_DEV_SERVER_URL
const isDev = Boolean(devServerUrl)

const studiesPath = () => path.join(app.getPath('userData'), 'studies.json')
const variationsPath = () => path.join(app.getPath('userData'), 'variations.json')
const reviewDbPath = () => path.join(app.getPath('userData'), 'review.db')
const puzzlesCsvPath = () => {
  const fromCwd = path.join(process.cwd(), 'assets', 'lichess_db_puzzle.csv')
  if (existsSync(fromCwd)) return fromCwd
  // Packaged/dev fallback: alongside app resources.
  return path.join(app.getAppPath(), 'assets', 'lichess_db_puzzle.csv')
}

type ReviewCardRow = {
  variationId: string
  studyId: string
  due: string
  state: number
  stability: number
  difficulty: number
  reps: number
  lapses: number
  learningSteps: number
  lastReview: string | null
  scheduledDays: number
  elapsedDays: number
}

type ReviewLogRow = {
  variationId: string
  studyId: string
  rating: number
  state: number
  due: string
  stability: number
  difficulty: number
  elapsedDays: number
  lastElapsedDays: number
  scheduledDays: number
  learningSteps: number
  review: string
}

type PuzzleRow = {
  id: string
  fen: string
  moves: string
  rating: number
  ratingDeviation: number
  popularity: number
  themes: string
  gameUrl: string
}

type PuzzleCardRow = {
  puzzleId: string
  due: string
  state: number
  stability: number
  difficulty: number
  reps: number
  lapses: number
  learningSteps: number
  lastReview: string | null
  scheduledDays: number
  elapsedDays: number
}

type PuzzleAttemptRow = {
  puzzleId: string
  rating: number
  state: number
  due: string
  stability: number
  difficulty: number
  elapsedDays: number
  lastElapsedDays: number
  scheduledDays: number
  learningSteps: number
  review: string
  result: 'solved' | 'failed'
  solvedFirstTry: number
  mistakes: number
  elapsedMs: number
  revealed: number
  mode: 'new' | 'due'
  userLevelBefore: number
  userLevelAfter: number
}

type PuzzleStateRow = {
  userLevel: number
  levelDeviation: number
  totalAttempts: number
  totalSolved: number
  totalFailed: number
  streak: number
  lastPuzzleId: string | null
  updatedAt: string
}

let reviewDb: DatabaseSync | null = null
let puzzlesImportPromise: Promise<{ imported: boolean; total: number }> | null = null

const PUZZLE_RATING_MIN = 400
const PUZZLE_RATING_MAX = 3200
const PUZZLE_DEFAULT_LEVEL = 1200
const PUZZLE_MIN_LEVEL = 600
const PUZZLE_MAX_LEVEL = 2800

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function parseCsvLine(line: string): string[] {
  // Lichess puzzle CSV is simple (no quoted commas in observed schema). Keep parser lightweight.
  return line.split(',')
}

function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

function ensurePuzzleState(db: DatabaseSync): void {
  const row = db.prepare('SELECT COUNT(*) AS count FROM puzzle_state').get() as { count: number }
  if (row.count > 0) return
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO puzzle_state (id, user_level, level_deviation, total_attempts, total_solved, total_failed, streak, last_puzzle_id, updated_at)
     VALUES (1, ?, 250, 0, 0, 0, 0, NULL, ?)`,
  ).run(PUZZLE_DEFAULT_LEVEL, now)
}

function tableHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some((r) => r.name === column)
}

function ensurePuzzleSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS puzzles (
      id TEXT PRIMARY KEY,
      fen TEXT NOT NULL,
      moves TEXT NOT NULL,
      rating INTEGER NOT NULL,
      rating_deviation INTEGER NOT NULL,
      popularity INTEGER NOT NULL,
      themes TEXT NOT NULL,
      game_url TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_puzzles_rating ON puzzles(rating);
    CREATE INDEX IF NOT EXISTS idx_puzzles_popularity ON puzzles(popularity);
    CREATE TABLE IF NOT EXISTS puzzle_cards (
      puzzle_id TEXT PRIMARY KEY,
      due TEXT NOT NULL,
      state INTEGER NOT NULL,
      stability REAL NOT NULL,
      difficulty REAL NOT NULL,
      reps INTEGER NOT NULL,
      lapses INTEGER NOT NULL,
      learning_steps INTEGER NOT NULL,
      last_review TEXT,
      scheduled_days REAL NOT NULL,
      elapsed_days REAL NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_puzzle_cards_due ON puzzle_cards(due);
    CREATE TABLE IF NOT EXISTS puzzle_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      puzzle_id TEXT NOT NULL,
      rating INTEGER NOT NULL,
      state INTEGER NOT NULL,
      due TEXT NOT NULL,
      stability REAL NOT NULL,
      difficulty REAL NOT NULL,
      elapsed_days REAL NOT NULL,
      last_elapsed_days REAL NOT NULL,
      scheduled_days REAL NOT NULL,
      learning_steps INTEGER NOT NULL,
      review TEXT NOT NULL,
      result TEXT NOT NULL,
      solved_first_try INTEGER NOT NULL,
      mistakes INTEGER NOT NULL,
      elapsed_ms INTEGER NOT NULL,
      revealed INTEGER NOT NULL,
      mode TEXT NOT NULL,
      user_level_before INTEGER NOT NULL,
      user_level_after INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_puzzle_attempts_puzzle ON puzzle_attempts(puzzle_id, review);
    CREATE INDEX IF NOT EXISTS idx_puzzle_attempts_review ON puzzle_attempts(review);
    CREATE TABLE IF NOT EXISTS puzzle_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      user_level INTEGER NOT NULL,
      level_deviation INTEGER NOT NULL,
      total_attempts INTEGER NOT NULL,
      total_solved INTEGER NOT NULL,
      total_failed INTEGER NOT NULL,
      streak INTEGER NOT NULL,
      last_puzzle_id TEXT,
      updated_at TEXT NOT NULL
    );
  `)
  ensurePuzzleState(db)
}

async function importPuzzlesIfNeeded(db: DatabaseSync): Promise<{ imported: boolean; total: number }> {
  ensurePuzzleSchema(db)
  const csvPath = puzzlesCsvPath()
  if (!existsSync(csvPath)) {
    const total = (db.prepare('SELECT COUNT(*) AS count FROM puzzles').get() as { count: number }).count
    return { imported: false, total }
  }

  const stat = statSync(csvPath)
  const fingerprint = `${stat.size}:${Math.floor(stat.mtimeMs)}`
  const existingFingerprint = getMeta(db, 'puzzles_csv_fingerprint')
  const existingCount = (db.prepare('SELECT COUNT(*) AS count FROM puzzles').get() as { count: number }).count
  if (existingFingerprint === fingerprint && existingCount > 0) {
    return { imported: false, total: existingCount }
  }

  // Import from CSV (streamed). Preserve CSV file; only populate SQLite.
  const insert = db.prepare(
    `INSERT INTO puzzles (id, fen, moves, rating, rating_deviation, popularity, themes, game_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       fen = excluded.fen,
       moves = excluded.moves,
       rating = excluded.rating,
       rating_deviation = excluded.rating_deviation,
       popularity = excluded.popularity,
       themes = excluded.themes,
       game_url = excluded.game_url`
  )

  db.exec('BEGIN')
  let total = 0
  let header = true
  try {
    const stream = createReadStream(csvPath, { encoding: 'utf8' })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    let batch = 0
    for await (const line of rl) {
      if (header) {
        header = false
        continue
      }
      if (!line) continue
      const cols = parseCsvLine(line)
      // PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags
      const id = cols[0]?.trim()
      const fen = cols[1]?.trim()
      const moves = cols[2]?.trim()
      if (!id || !fen || !moves) continue
      const rating = Number(cols[3] || 0)
      if (!Number.isFinite(rating)) continue
      const ratingDeviation = Number(cols[4] || 0)
      const popularity = Number(cols[5] || 0)
      const themes = (cols[7] || '').trim()
      const gameUrl = (cols[8] || '').trim()
      insert.run(
        id,
        fen,
        moves,
        clamp(Math.round(rating), PUZZLE_RATING_MIN, PUZZLE_RATING_MAX),
        Number.isFinite(ratingDeviation) ? Math.max(0, Math.round(ratingDeviation)) : 0,
        Number.isFinite(popularity) ? Math.max(0, Math.round(popularity)) : 0,
        themes,
        gameUrl,
      )
      total += 1
      batch += 1
      if (batch >= 5000) {
        batch = 0
        // Yield to event loop occasionally during very large imports.
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    setMeta(db, 'puzzles_csv_fingerprint', fingerprint)
    setMeta(db, 'puzzles_imported_at', new Date().toISOString())
    setMeta(db, 'puzzles_count', String(total))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return { imported: true, total }
}

function ensurePuzzlesReady(db: DatabaseSync): Promise<{ imported: boolean; total: number }> {
  if (!puzzlesImportPromise) {
    puzzlesImportPromise = importPuzzlesIfNeeded(db).catch((error) => {
      puzzlesImportPromise = null
      throw error
    })
  }
  return puzzlesImportPromise
}

function getReviewDb(): DatabaseSync {
  if (reviewDb) return reviewDb
  mkdirSync(app.getPath('userData'), { recursive: true })
  const db = new DatabaseSync(reviewDbPath())
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS review_cards (
      variation_id TEXT PRIMARY KEY,
      study_id TEXT NOT NULL,
      due TEXT NOT NULL,
      state INTEGER NOT NULL,
      stability REAL NOT NULL,
      difficulty REAL NOT NULL,
      reps INTEGER NOT NULL,
      lapses INTEGER NOT NULL,
      learning_steps INTEGER NOT NULL,
      last_review TEXT,
      scheduled_days REAL NOT NULL,
      elapsed_days REAL NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_review_cards_due ON review_cards(due);
    CREATE TABLE IF NOT EXISTS review_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      variation_id TEXT NOT NULL,
      study_id TEXT NOT NULL,
      rating INTEGER NOT NULL,
      state INTEGER NOT NULL,
      due TEXT NOT NULL,
      stability REAL NOT NULL,
      difficulty REAL NOT NULL,
      elapsed_days REAL NOT NULL,
      last_elapsed_days REAL NOT NULL,
      scheduled_days REAL NOT NULL,
      learning_steps INTEGER NOT NULL,
      review TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_review_logs_variation ON review_logs(variation_id, review);
    CREATE TABLE IF NOT EXISTS review_variation_stats (
      variation_id TEXT PRIMARY KEY,
      study_id TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      successes INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      total_move_time_ms INTEGER NOT NULL DEFAULT 0,
      timed_move_count INTEGER NOT NULL DEFAULT 0,
      incorrect_attempts INTEGER NOT NULL DEFAULT 0,
      total_solving_time_ms INTEGER NOT NULL DEFAULT 0,
      last_review TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS review_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      variation_id TEXT NOT NULL,
      study_id TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      total_solving_time_ms INTEGER NOT NULL,
      avg_move_time_ms INTEGER NOT NULL,
      timed_move_count INTEGER NOT NULL,
      incorrect_attempts INTEGER NOT NULL,
      expected_moves INTEGER NOT NULL,
      completed INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      rating INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_review_attempts_variation ON review_attempts(variation_id, reviewed_at);
  `)
  ensurePuzzleSchema(db)
  reviewDb = db
  return db
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function getPuzzleState(db: DatabaseSync): PuzzleStateRow {
  ensurePuzzleState(db)
  const row = db
    .prepare(
      `SELECT user_level AS userLevel, level_deviation AS levelDeviation, total_attempts AS totalAttempts,
              total_solved AS totalSolved, total_failed AS totalFailed, streak, last_puzzle_id AS lastPuzzleId, updated_at AS updatedAt
       FROM puzzle_state WHERE id = 1`,
    )
    .get() as unknown as PuzzleStateRow | undefined
  if (!row) {
    return {
      userLevel: PUZZLE_DEFAULT_LEVEL,
      levelDeviation: 250,
      totalAttempts: 0,
      totalSolved: 0,
      totalFailed: 0,
      streak: 0,
      lastPuzzleId: null,
      updatedAt: new Date().toISOString(),
    }
  }
  return row
}

function getPuzzleCounts(db: DatabaseSync, userLevel: number): { total: number; due: number; fresh: number } {
  const now = new Date().toISOString()
  const window = 250
  const minR = clamp(userLevel - window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
  const maxR = clamp(userLevel + window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
  const total = (db.prepare('SELECT COUNT(*) AS count FROM puzzles').get() as { count: number }).count
  const due = (
    db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM puzzle_cards c
         JOIN puzzles p ON p.id = c.puzzle_id
         WHERE c.due <= ? AND p.rating BETWEEN ? AND ?`,
      )
      .get(now, minR, maxR) as { count: number }
  ).count
  const fresh = (
    db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM puzzles p
         LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id
         WHERE c.puzzle_id IS NULL AND p.rating BETWEEN ? AND ?`,
      )
      .get(minR, maxR) as { count: number }
  ).count
  return { total, due, fresh }
}

function pickPuzzle(db: DatabaseSync, mode: 'new' | 'due', userLevel: number, excludeIds: string[] = []): PuzzleRow | null {
  const now = new Date().toISOString()
  const exclude = new Set(excludeIds.filter(Boolean))
  const windows = [200, 350, 600, 1200]
  for (const window of windows) {
    const minR = clamp(userLevel - window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
    const maxR = clamp(userLevel + window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
    const rows = (
      mode === 'due'
        ? db
            .prepare(
              `SELECT p.id, p.fen, p.moves, p.rating, p.rating_deviation AS ratingDeviation, p.popularity, p.themes, p.game_url AS gameUrl,
                      c.due as due
               FROM puzzle_cards c
               JOIN puzzles p ON p.id = c.puzzle_id
               WHERE c.due <= ? AND p.rating BETWEEN ? AND ?
               ORDER BY c.due ASC, ABS(p.rating - ?) ASC, p.popularity DESC
               LIMIT 200`,
            )
            .all(now, minR, maxR, userLevel)
        : db
            .prepare(
              `SELECT p.id, p.fen, p.moves, p.rating, p.rating_deviation AS ratingDeviation, p.popularity, p.themes, p.game_url AS gameUrl
               FROM puzzles p
               LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id
               WHERE c.puzzle_id IS NULL AND p.rating BETWEEN ? AND ?
               ORDER BY ABS(p.rating - ?) ASC, p.popularity DESC
               LIMIT 200`,
            )
            .all(minR, maxR, userLevel)
    ) as unknown as PuzzleRow[]
    const filtered = rows.filter((row) => !exclude.has(row.id))
    const pool = filtered.length > 0 ? filtered : rows
    if (pool.length > 0) {
      // Random among the closest tier.
      const top = pool.slice(0, Math.min(pool.length, 40))
      return top[Math.floor(Math.random() * top.length)] ?? top[0]
    }
    if (mode === 'due') {
      // If no due in window, allow any due.
      const anyDue = db
        .prepare(
          `SELECT p.id, p.fen, p.moves, p.rating, p.rating_deviation AS ratingDeviation, p.popularity, p.themes, p.game_url AS gameUrl
           FROM puzzle_cards c JOIN puzzles p ON p.id = c.puzzle_id
           WHERE c.due <= ?
           ORDER BY c.due ASC, ABS(p.rating - ?) ASC
           LIMIT 200`,
        )
        .all(now, userLevel) as unknown as PuzzleRow[]
      const filteredDue = anyDue.filter((row) => !exclude.has(row.id))
      const poolDue = filteredDue.length > 0 ? filteredDue : anyDue
      if (poolDue.length > 0) {
        const top = poolDue.slice(0, Math.min(poolDue.length, 40))
        return top[Math.floor(Math.random() * top.length)] ?? top[0]
      }
      // no due at all
      return null
    }
  }
  // Fallback: any unseen puzzle closest to level.
  const any = db
    .prepare(
      `SELECT p.id, p.fen, p.moves, p.rating, p.rating_deviation AS ratingDeviation, p.popularity, p.themes, p.game_url AS gameUrl
       FROM puzzles p LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id
       WHERE c.puzzle_id IS NULL
       ORDER BY ABS(p.rating - ?) ASC, p.popularity DESC
       LIMIT 200`,
    )
    .all(userLevel) as unknown as PuzzleRow[]
  const filtered = any.filter((row) => !exclude.has(row.id))
  const pool = filtered.length > 0 ? filtered : any
  if (pool.length === 0) return null
  const top = pool.slice(0, Math.min(pool.length, 40))
  return top[Math.floor(Math.random() * top.length)] ?? top[0]
}

function adjustUserLevel(current: number, puzzleRating: number, result: 'solved' | 'failed', solvedFirstTry: boolean): number {
  const delta = puzzleRating - current
  const base = result === 'solved' ? 10 : -12
  const performance = clamp(delta / 40, -10, 10)
  let change = base + performance
  if (result === 'solved' && !solvedFirstTry) change -= 4
  if (result === 'solved' && delta < -250) change -= 4
  if (result === 'failed' && delta > 250) change += 4
  change = clamp(Math.round(change), -35, 35)
  // Keep adjustments gradual.
  if (change > 18) change = 18
  if (change < -18) change = -18
  return clamp(current + change, PUZZLE_MIN_LEVEL, PUZZLE_MAX_LEVEL)
}

function registerIpc(): void {
  ipcMain.handle('studies:load', async () => readJsonFile(studiesPath()))

  ipcMain.handle('studies:save', async (_event, payload: unknown) => {
    mkdirSync(path.dirname(studiesPath()), { recursive: true })
    writeFileSync(studiesPath(), JSON.stringify(payload, null, 2), 'utf8')
  })

  ipcMain.handle('variations:load', async () => readJsonFile(variationsPath()))

  ipcMain.handle('variations:save', async (_event, payload: unknown) => {
    mkdirSync(path.dirname(variationsPath()), { recursive: true })
    writeFileSync(variationsPath(), JSON.stringify(payload, null, 2), 'utf8')
  })

  ipcMain.handle('review:loadCards', async () => {
    const db = getReviewDb()
    const rows = db
      .prepare(
        `
      SELECT
        variation_id AS variationId,
        study_id AS studyId,
        due,
        state,
        stability,
        difficulty,
        reps,
        lapses,
        learning_steps AS learningSteps,
        last_review AS lastReview,
        scheduled_days AS scheduledDays,
        elapsed_days AS elapsedDays
      FROM review_cards
    `,
      )
      .all() as unknown as ReviewCardRow[]
    return rows
  })

  ipcMain.handle('review:loadStats', async () => {
    const db = getReviewDb()
    const rows = db.prepare(`
      SELECT
        variation_id AS variationId,
        study_id AS studyId,
        attempts,
        successes,
        failures,
        total_move_time_ms AS totalMoveTimeMs,
        timed_move_count AS timedMoveCount,
        incorrect_attempts AS incorrectAttempts,
        total_solving_time_ms AS totalSolvingTimeMs,
        last_review AS lastReview
      FROM review_variation_stats
    `).all()
    return rows
  })

  ipcMain.handle('review:saveReview', async (_event, payload: unknown) => {
    const data = payload as { card?: ReviewCardRow; log?: ReviewLogRow; attempt?: {
      variationId: string; studyId: string; reviewedAt: string; totalSolvingTimeMs: number; avgMoveTimeMs: number;
      timedMoveCount: number; incorrectAttempts: number; expectedMoves: number; completed: boolean; failed: boolean; rating: number;
    } } | null
    if (!data?.card || !data?.log) return
    const { card, log, attempt } = data
    const db = getReviewDb()
    const now = new Date().toISOString()
    db.exec('BEGIN')
    try {
      db.prepare(
        `
        INSERT INTO review_cards (
          variation_id, study_id, due, state, stability, difficulty, reps, lapses,
          learning_steps, last_review, scheduled_days, elapsed_days, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(variation_id) DO UPDATE SET
          study_id = excluded.study_id,
          due = excluded.due,
          state = excluded.state,
          stability = excluded.stability,
          difficulty = excluded.difficulty,
          reps = excluded.reps,
          lapses = excluded.lapses,
          learning_steps = excluded.learning_steps,
          last_review = excluded.last_review,
          scheduled_days = excluded.scheduled_days,
          elapsed_days = excluded.elapsed_days,
          updated_at = excluded.updated_at
      `,
      ).run(
        card.variationId,
        card.studyId,
        card.due,
        card.state,
        card.stability,
        card.difficulty,
        card.reps,
        card.lapses,
        card.learningSteps,
        card.lastReview,
        card.scheduledDays,
        card.elapsedDays,
        now,
      )
      db.prepare(
        `
        INSERT INTO review_logs (
          variation_id, study_id, rating, state, due, stability, difficulty,
          elapsed_days, last_elapsed_days, scheduled_days, learning_steps, review, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        log.variationId,
        log.studyId,
        log.rating,
        log.state,
        log.due,
        log.stability,
        log.difficulty,
        log.elapsedDays,
        log.lastElapsedDays,
        log.scheduledDays,
        log.learningSteps,
        log.review,
        now,
      )

      if (attempt && attempt.variationId) {
        db.prepare(`
          INSERT INTO review_attempts (
            variation_id, study_id, reviewed_at, total_solving_time_ms, avg_move_time_ms, timed_move_count,
            incorrect_attempts, expected_moves, completed, failed, rating
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          attempt.variationId,
          attempt.studyId,
          attempt.reviewedAt,
          Math.max(0, Math.round(attempt.totalSolvingTimeMs)),
          Math.max(0, Math.round(attempt.avgMoveTimeMs)),
          Math.max(0, Math.round(attempt.timedMoveCount)),
          Math.max(0, Math.round(attempt.incorrectAttempts)),
          Math.max(0, Math.round(attempt.expectedMoves)),
          attempt.completed ? 1 : 0,
          attempt.failed ? 1 : 0,
          Math.round(attempt.rating),
        )
        db.prepare(`
          INSERT INTO review_variation_stats (
            variation_id, study_id, attempts, successes, failures, total_move_time_ms, timed_move_count,
            incorrect_attempts, total_solving_time_ms, last_review, updated_at
          ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(variation_id) DO UPDATE SET
            study_id = excluded.study_id,
            attempts = review_variation_stats.attempts + 1,
            successes = review_variation_stats.successes + excluded.successes,
            failures = review_variation_stats.failures + excluded.failures,
            total_move_time_ms = review_variation_stats.total_move_time_ms + excluded.total_move_time_ms,
            timed_move_count = review_variation_stats.timed_move_count + excluded.timed_move_count,
            incorrect_attempts = review_variation_stats.incorrect_attempts + excluded.incorrect_attempts,
            total_solving_time_ms = review_variation_stats.total_solving_time_ms + excluded.total_solving_time_ms,
            last_review = excluded.last_review,
            updated_at = excluded.updated_at
        `).run(
          attempt.variationId,
          attempt.studyId,
          attempt.completed ? 1 : 0,
          attempt.failed ? 1 : 0,
          Math.max(0, Math.round(attempt.totalSolvingTimeMs)),
          Math.max(0, Math.round(attempt.timedMoveCount)),
          Math.max(0, Math.round(attempt.incorrectAttempts)),
          Math.max(0, Math.round(attempt.totalSolvingTimeMs)),
          attempt.reviewedAt,
          now,
        )
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })

  ipcMain.handle('puzzles:status', async () => {
    const db = getReviewDb()
    const csvPath = puzzlesCsvPath()
    const csvExists = existsSync(csvPath)
    const csvSize = csvExists ? statSync(csvPath).size : 0
    const imported = await ensurePuzzlesReady(db).catch((error) => {
      console.error('Puzzle import failed', error)
      return { imported: false, total: 0 }
    })
    const state = getPuzzleState(db)
    const counts = getPuzzleCounts(db, state.userLevel)
    return {
      ready: true,
      csvPath,
      csvExists,
      csvSize,
      imported: imported.imported,
      puzzleCount: counts.total,
      dueCount: counts.due,
      freshCount: counts.fresh,
      userLevel: state.userLevel,
      stats: {
        totalAttempts: state.totalAttempts,
        totalSolved: state.totalSolved,
        totalFailed: state.totalFailed,
        streak: state.streak,
      },
    }
  })

  ipcMain.handle('puzzles:next', async (_event, payload: unknown) => {
    const data = (payload ?? {}) as { mode?: 'new' | 'due'; excludeIds?: string[] }
    const mode = data.mode === 'due' ? 'due' : 'new'
    const excludeIds = Array.isArray(data.excludeIds) ? data.excludeIds.filter((v): v is string => typeof v === 'string').slice(-50) : []
    const db = getReviewDb()
    await ensurePuzzlesReady(db)
    const state = getPuzzleState(db)
    const puzzle = pickPuzzle(db, mode, state.userLevel, excludeIds)
    const counts = getPuzzleCounts(db, state.userLevel)
    if (!puzzle) {
      return { puzzle: null, card: null, mode, userLevel: state.userLevel, dueCount: counts.due, freshCount: counts.fresh, puzzleCount: counts.total }
    }
    const card = db.prepare(
      `SELECT puzzle_id AS puzzleId, due, state, stability, difficulty, reps, lapses, learning_steps AS learningSteps,
              last_review AS lastReview, scheduled_days AS scheduledDays, elapsed_days AS elapsedDays
       FROM puzzle_cards WHERE puzzle_id = ?`
    ).get(puzzle.id) as unknown as PuzzleCardRow | undefined
    setMeta(db, 'puzzles_last_served_id', puzzle.id)
    return { puzzle, card: card ?? null, mode, userLevel: state.userLevel, dueCount: counts.due, freshCount: counts.fresh, puzzleCount: counts.total }
  })

  ipcMain.handle('puzzles:saveAttempt', async (_event, payload: unknown) => {
    const data = payload as { card?: PuzzleCardRow; attempt?: PuzzleAttemptRow } | null
    if (!data?.card || !data?.attempt) return
    const { card, attempt } = data
    const db = getReviewDb()
    const now = new Date().toISOString()
    db.exec('BEGIN')
    try {
      const state = getPuzzleState(db)
      const nextLevel = adjustUserLevel(state.userLevel, attempt.rating, attempt.result, attempt.solvedFirstTry === 1)
      db.prepare(
        `INSERT INTO puzzle_cards (
          puzzle_id, due, state, stability, difficulty, reps, lapses, learning_steps, last_review, scheduled_days, elapsed_days, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(puzzle_id) DO UPDATE SET
          due = excluded.due,
          state = excluded.state,
          stability = excluded.stability,
          difficulty = excluded.difficulty,
          reps = excluded.reps,
          lapses = excluded.lapses,
          learning_steps = excluded.learning_steps,
          last_review = excluded.last_review,
          scheduled_days = excluded.scheduled_days,
          elapsed_days = excluded.elapsed_days,
          updated_at = excluded.updated_at`,
      ).run(
        card.puzzleId,
        card.due,
        card.state,
        card.stability,
        card.difficulty,
        card.reps,
        card.lapses,
        card.learningSteps,
        card.lastReview,
        card.scheduledDays,
        card.elapsedDays,
        now,
      )
      db.prepare(
        `INSERT INTO puzzle_attempts (
          puzzle_id, rating, state, due, stability, difficulty, elapsed_days, last_elapsed_days, scheduled_days, learning_steps, review,
          result, solved_first_try, mistakes, elapsed_ms, revealed, mode, user_level_before, user_level_after, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        attempt.puzzleId,
        attempt.rating,
        attempt.state,
        attempt.due,
        attempt.stability,
        attempt.difficulty,
        attempt.elapsedDays,
        attempt.lastElapsedDays,
        attempt.scheduledDays,
        attempt.learningSteps,
        attempt.review,
        attempt.result,
        attempt.solvedFirstTry,
        attempt.mistakes,
        attempt.elapsedMs,
        attempt.revealed,
        attempt.mode,
        state.userLevel,
        nextLevel,
        now,
      )
      db.prepare(
        `UPDATE puzzle_state
         SET user_level = ?,
             total_attempts = total_attempts + 1,
             total_solved = total_solved + ?,
             total_failed = total_failed + ?,
             streak = ?,
             last_puzzle_id = ?,
             updated_at = ?
         WHERE id = 1`,
      ).run(
        nextLevel,
        attempt.result === 'solved' ? 1 : 0,
        attempt.result === 'failed' ? 1 : 0,
        attempt.result === 'solved' ? state.streak + 1 : 0,
        attempt.puzzleId,
        now,
      )
      db.exec('COMMIT')
      return { userLevel: nextLevel }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Security hardening: the renderer is untrusted and has no Node access.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: isDev,
    },
  })

  window.once('ready-to-show', () => {
    window.show()
  })

  // Open external links in the user's browser, never in the app.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // Block in-app navigation away from the bundled renderer.
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault()
    }
  })

  if (devServerUrl) {
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  window.webContents.on('did-finish-load', () => {
    console.log('[main] renderer loaded')
  })
}

app.whenReady().then(() => {
  registerIpc()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  try {
    reviewDb?.close()
  } catch {
    // ignore
  }
  reviewDb = null
})
