import { app, BrowserWindow, Menu, Notification, Tray, ipcMain, powerMonitor, shell } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { defaultStockfishCandidates, stockfishAnalyzer } from './engine'

const devServerUrl = process.env.VITE_DEV_SERVER_URL
const isDev = Boolean(devServerUrl)

// --- Background / tray mode -------------------------------------------------
// Started via the Windows login item with --background: create the window
// hidden and run only the tray + reminder scheduler.
let startHidden = process.argv.includes('--background') || process.argv.includes('--hidden')
let isQuitting = false
let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let reminderTimer: ReturnType<typeof setInterval> | null = null
let reminderTicking = false

const APP_USER_MODEL_ID = 'com.chessrepertoire.app'

// Single instance: a second launch (e.g. login item + manual open) focuses
// the existing tray app instead of creating a duplicate scheduler.
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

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
  openingTags: string
  moveCount: number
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
let puzzleWorker: Worker | null = null
let puzzleImportState: {
  importing: boolean
  phase: 'idle' | 'importing' | 'indexing' | 'ready' | 'error'
  importedRows: number
  bytesRead: number
  totalBytes: number
  error: string | null
} = {
  importing: false,
  phase: 'idle',
  importedRows: 0,
  bytesRead: 0,
  totalBytes: 0,
  error: null,
}

// In-memory caches so status polls never trigger expensive full-table scans
// of the 6.2M-row puzzles table on the main-process thread.
let puzzleCountsCache: { at: number; level: number; total: number; due: number; fresh: number } | null = null
let puzzleCategoriesCache: Array<{ key: string; kind: string; label: string; count: number }> | null = null
let puzzleFtsAvailableCache: boolean | null = null
let puzzleFtsAttemptedThisRun = false

const PUZZLE_RATING_MIN = 400
const PUZZLE_RATING_MAX = 3200
const PUZZLE_DEFAULT_LEVEL = 1200
const PUZZLE_MIN_LEVEL = 600
const PUZZLE_MAX_LEVEL = 2800

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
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
      game_url TEXT NOT NULL,
      opening_tags TEXT NOT NULL DEFAULT '',
      move_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS puzzle_categories (
      key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS puzzle_topic_stats (
      topic_key TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL DEFAULT 0,
      solved INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      total_time_ms INTEGER NOT NULL DEFAULT 0,
      total_mistakes INTEGER NOT NULL DEFAULT 0,
      last_practiced TEXT
    );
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
  // Safe non-destructive migrations for existing databases.
  if (!tableHasColumn(db, 'puzzles', 'opening_tags')) {
    db.exec("ALTER TABLE puzzles ADD COLUMN opening_tags TEXT NOT NULL DEFAULT ''")
  }
  if (!tableHasColumn(db, 'puzzles', 'move_count')) {
    db.exec('ALTER TABLE puzzles ADD COLUMN move_count INTEGER NOT NULL DEFAULT 0')
  }
  ensurePuzzleState(db)
}

function getCsvFingerprint(csvPath: string): { exists: boolean; size: number; fingerprint: string } {
  if (!existsSync(csvPath)) return { exists: false, size: 0, fingerprint: '' }
  const stat = statSync(csvPath)
  return { exists: true, size: stat.size, fingerprint: `${stat.size}:${Math.floor(stat.mtimeMs)}` }
}

function getCachedPuzzleCount(db: DatabaseSync): number {
  const metaVal = Number(getMeta(db, 'puzzles_count') ?? '')
  if (Number.isFinite(metaVal) && metaVal > 0) return metaVal
  const row = db.prepare('SELECT MAX(rowid) AS maxId FROM puzzles').get() as { maxId: number | null }
  return row?.maxId ?? 0
}

function ensurePuzzleImportStarted(db: DatabaseSync): void {
  if (puzzleWorker) return
  const csvPath = puzzlesCsvPath()
  const { exists, size, fingerprint } = getCsvFingerprint(csvPath)
  if (!exists) {
    puzzleImportState = { importing: false, phase: 'idle', importedRows: 0, bytesRead: 0, totalBytes: 0, error: null }
    return
  }

  const existingFingerprint = getMeta(db, 'puzzles_csv_fingerprint')
  const importComplete = getMeta(db, 'puzzles_import_complete') === '1'
  const categoriesReady = getMeta(db, 'puzzles_categories_ready') === '1'
  const ftsReady = getMeta(db, 'puzzles_fts_ready') === '1'
  const approxCount = getCachedPuzzleCount(db)

  // Already imported & categorized for this CSV — never touch the CSV again.
  // FTS is optional (LIKE fallback exists), so a failed/slow FTS build must
  // never make every app launch redo the whole backfill.
  if (existingFingerprint === fingerprint && importComplete && categoriesReady && approxCount > 0) {
    if (!ftsReady && !puzzleFtsAttemptedThisRun) {
      // One opportunistic FTS-only pass per run (reads from DB, not the CSV).
      puzzleFtsAttemptedThisRun = true
      startPuzzleWorker(db, csvPath, size, fingerprint, 'fts', 0)
      return
    }
    puzzleImportState = { importing: false, phase: 'ready', importedRows: approxCount, bytesRead: size, totalBytes: size, error: null }
    return
  }

  // Legacy DB already had this exact CSV imported before our schema upgrade: backfill opening tags/categories without re-importing puzzles.
  const mode: 'full' | 'backfill' =
    existingFingerprint === fingerprint && approxCount > 0 ? 'backfill' : 'full'
  const resumeRows = mode === 'backfill' ? Math.max(0, Number(getMeta(db, 'puzzles_backfill_done_rows') ?? '') || 0) : 0

  startPuzzleWorker(db, csvPath, size, fingerprint, mode, resumeRows)
}

function startPuzzleWorker(
  db: DatabaseSync,
  csvPath: string,
  size: number,
  fingerprint: string,
  mode: 'full' | 'backfill' | 'fts',
  resumeRows: number,
): void {
  if (puzzleWorker) return
  const workerPath = path.join(__dirname, 'puzzleWorker.js')
  if (!existsSync(workerPath)) {
    puzzleImportState = {
      importing: false,
      phase: 'error',
      importedRows: 0,
      bytesRead: 0,
      totalBytes: size,
      error: 'Puzzle importer worker missing from build.',
    }
    return
  }

  puzzleImportState = {
    importing: true,
    phase: mode === 'fts' ? 'indexing' : 'importing',
    importedRows: getCachedPuzzleCount(db),
    bytesRead: 0,
    totalBytes: size,
    error: null,
  }

  const worker = new Worker(workerPath, {
    workerData: {
      dbPath: reviewDbPath(),
      csvPath,
      fingerprint,
      mode,
      resumeRows,
    },
  })
  puzzleWorker = worker

  worker.on('message', (msg: { type: string; phase?: 'importing' | 'indexing'; importedRows?: number; bytesRead?: number; totalBytes?: number; totalCount?: number; message?: string }) => {
    if (msg.type === 'progress') {
      puzzleImportState = {
        importing: true,
        phase: msg.phase ?? 'importing',
        importedRows: msg.importedRows ?? 0,
        bytesRead: msg.bytesRead ?? 0,
        totalBytes: msg.totalBytes ?? size,
        error: null,
      }
    } else if (msg.type === 'done') {
      puzzleImportState = {
        importing: false,
        phase: 'ready',
        importedRows: msg.totalCount ?? msg.importedRows ?? 0,
        bytesRead: size,
        totalBytes: size,
        error: null,
      }
      puzzleWorker = null
    } else if (msg.type === 'error') {
      puzzleImportState = {
        ...puzzleImportState,
        importing: false,
        phase: 'error',
        error: msg.message ?? 'Failed to import puzzle database.',
      }
      puzzleWorker = null
    }
  })

  worker.on('error', (err) => {
    console.error('Puzzle worker error:', err)
    puzzleImportState = {
      ...puzzleImportState,
      importing: false,
      phase: 'error',
      error: err instanceof Error ? err.message : String(err),
    }
    puzzleWorker = null
  })

  worker.on('exit', (code) => {
    if (code !== 0 && puzzleWorker === worker) {
      puzzleImportState = {
        ...puzzleImportState,
        importing: false,
        phase: 'error',
        error: `Puzzle import worker exited with code ${code}.`,
      }
      puzzleWorker = null
    }
  })
}

function getReviewDb(): DatabaseSync {
  if (reviewDb) return reviewDb
  mkdirSync(app.getPath('userData'), { recursive: true })
  const db = new DatabaseSync(reviewDbPath())
  db.exec(`
    PRAGMA busy_timeout = 10000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -16000;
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
      rating INTEGER NOT NULL,
      move_times_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_review_attempts_variation ON review_attempts(variation_id, reviewed_at);
    CREATE TABLE IF NOT EXISTS reminder_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 1,
      startup INTEGER NOT NULL DEFAULT 1,
      paused INTEGER NOT NULL DEFAULT 0,
      morning_time TEXT NOT NULL DEFAULT '09:00',
      evening_time TEXT NOT NULL DEFAULT '19:00',
      daily_goal INTEGER NOT NULL DEFAULT 10,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reminder_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      UNIQUE(day, kind)
    );
  `)
  if (!tableHasColumn(db, 'review_attempts', 'move_times_json')) {
    db.exec('ALTER TABLE review_attempts ADD COLUMN move_times_json TEXT')
  }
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

function isPuzzleImportReady(db: DatabaseSync): boolean {
  return (
    getMeta(db, 'puzzles_import_complete') === '1' &&
    getMeta(db, 'puzzles_categories_ready') === '1' &&
    getCachedPuzzleCount(db) > 0
  )
}

function getPuzzleCounts(db: DatabaseSync, userLevel: number): { total: number; due: number; fresh: number } {
  const nowMs = Date.now()
  const cachedTotal = getCachedPuzzleCount(db)
  const total = cachedTotal > 0 ? cachedTotal : (db.prepare('SELECT COUNT(*) AS count FROM puzzles').get() as { count: number }).count

  // Serve cached counts while importing / within 60s: the fresh-count query
  // range-scans the puzzles table and must never run on every status poll.
  if (puzzleCountsCache && puzzleCountsCache.level === userLevel && nowMs - puzzleCountsCache.at < 60000) {
    return { total, due: puzzleCountsCache.due, fresh: puzzleCountsCache.fresh }
  }

  const now = new Date().toISOString()
  const window = 250
  const minR = clamp(userLevel - window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
  const maxR = clamp(userLevel + window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
  const ready = isPuzzleImportReady(db)
  const due = ready
    ? (
        db
          .prepare(
            `SELECT COUNT(*) AS count
             FROM puzzle_cards c
             JOIN puzzles p ON p.id = c.puzzle_id
             WHERE c.due <= ? AND p.rating BETWEEN ? AND ?`,
          )
          .get(now, minR, maxR) as { count: number }
      ).count
    : (db.prepare('SELECT COUNT(*) AS count FROM puzzle_cards WHERE due <= ?').get(now) as { count: number }).count
  const fresh = ready
    ? (
        db
          .prepare(
            `SELECT COUNT(*) AS count
             FROM puzzles p
             LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id
             WHERE c.puzzle_id IS NULL AND p.rating BETWEEN ? AND ?`,
          )
          .get(minR, maxR) as { count: number }
      ).count
    : puzzleCountsCache?.fresh ?? 0
  puzzleCountsCache = { at: nowMs, level: userLevel, total, due, fresh }
  return { total, due, fresh }
}

type PuzzleCategoryRow = { key: string; kind: string; label: string; count: number }

function getPuzzleCategories(db: DatabaseSync): PuzzleCategoryRow[] {
  if (puzzleCategoriesCache) return puzzleCategoriesCache
  if (!isPuzzleImportReady(db)) return []
  try {
    const rows = db
      .prepare('SELECT key, kind, label, count FROM puzzle_categories ORDER BY kind ASC, count DESC LIMIT 600')
      .all() as unknown as PuzzleCategoryRow[]
    puzzleCategoriesCache = rows
    return rows
  } catch {
    return []
  }
}

type PuzzleTopicStatRow = {
  topicKey: string
  attempts: number
  solved: number
  failed: number
  totalTimeMs: number
  totalMistakes: number
  lastPracticed: string | null
}

function getPuzzleTopicStats(db: DatabaseSync): PuzzleTopicStatRow[] {
  try {
    return db
      .prepare(
        `SELECT topic_key AS topicKey, attempts, solved, failed,
                total_time_ms AS totalTimeMs, total_mistakes AS totalMistakes, last_practiced AS lastPracticed
         FROM puzzle_topic_stats WHERE attempts > 0`,
      )
      .all() as unknown as PuzzleTopicStatRow[]
  } catch {
    return []
  }
}

function buildPuzzleRecommendations(
  db: DatabaseSync,
  categories: PuzzleCategoryRow[],
): Array<{ key: string; kind: string; label: string; count: number; reason: string }> {
  const stats = getPuzzleTopicStats(db)
  if (stats.length === 0) return []
  const byKey = new Map(categories.map((c) => [c.key, c]))
  const practiced = new Set(stats.map((s) => s.topicKey))
  const weak = stats
    .filter((s) => s.attempts >= 3 && s.failed / Math.max(1, s.attempts) >= 0.35)
    .sort((a, b) => b.failed / Math.max(1, b.attempts) - a.failed / Math.max(1, a.attempts) || b.attempts - a.attempts)
    .slice(0, 3)
    .map((s) => {
      const cat = byKey.get(s.topicKey)
      const failPct = Math.round((s.failed / Math.max(1, s.attempts)) * 100)
      return {
        key: s.topicKey,
        kind: cat?.kind ?? 'motif',
        label: cat?.label ?? s.topicKey,
        count: cat?.count ?? 0,
        reason: `${failPct}% failed · ${s.attempts} attempts`,
      }
    })
  const neglected = categories
    .filter((c) => ['phase', 'motif', 'mate', 'endgame'].includes(c.kind) && c.count >= 5000 && !practiced.has(c.key))
    .sort((a, b) => b.count - a.count)
    .slice(0, 2)
    .map((c) => ({ key: c.key, kind: c.kind, label: c.label, count: c.count, reason: 'Not practiced yet' }))
  return [...weak, ...neglected].slice(0, 4)
}

function puzzleFtsAvailable(db: DatabaseSync): boolean {
  if (puzzleFtsAvailableCache !== null) return puzzleFtsAvailableCache
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type IN ('table','view') AND name = 'puzzles_fts'")
      .get() as { count: number }
    puzzleFtsAvailableCache = row.count > 0 && getMeta(db, 'puzzles_fts_ready') === '1'
  } catch {
    puzzleFtsAvailableCache = false
  }
  return puzzleFtsAvailableCache
}

function sanitizeTags(tags: string[]): string[] {
  const out = new Set<string>()
  for (const tag of tags.slice(0, 6)) {
    const clean = String(tag).trim().replace(/\s+/g, '')
    if (clean && clean.length <= 80 && !clean.includes("'") && !clean.includes('"')) out.add(clean)
  }
  return [...out]
}

function buildFtsQuery(tags: string[]): string | null {
  const tokens = new Set<string>()
  for (const tag of tags) {
    for (const token of tag.split(/[^A-Za-z0-9_]+/)) {
      if (token.length >= 2) tokens.add(token)
    }
  }
  if (tokens.size === 0) return null
  return [...tokens].map((t) => `"${t}"`).join(' AND ')
}

type PuzzleFilterOptions = {
  mode: 'new' | 'due'
  tags: string[]
  ratingCenter: number
  ratingWindow: number
  excludeIds: string[]
}

function filteredPuzzleQuery(db: DatabaseSync, opts: PuzzleFilterOptions, minR: number, maxR: number, limit: number): PuzzleRow[] {
  const selectCols = `p.id, p.fen, p.moves, p.rating, p.rating_deviation AS ratingDeviation, p.popularity, p.themes, p.game_url AS gameUrl, p.opening_tags AS openingTags, p.move_count AS moveCount`
  const now = new Date().toISOString()
  const modeWhere = opts.mode === 'due' ? 'c.due <= ?' : 'c.puzzle_id IS NULL'
  const modeJoin = opts.mode === 'due' ? 'JOIN puzzle_cards c ON c.puzzle_id = p.id' : 'LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id'

  if (puzzleFtsAvailable(db)) {
    const ftsQuery = buildFtsQuery(opts.tags)
    if (ftsQuery) {
      try {
        const sql = opts.mode === 'due'
          ? `SELECT ${selectCols} FROM puzzles_fts f JOIN puzzles p ON p.rowid = f.rowid ${modeJoin} WHERE puzzles_fts MATCH ? AND ${modeWhere} AND p.rating BETWEEN ? AND ? LIMIT ?`
          : `SELECT ${selectCols} FROM puzzles_fts f JOIN puzzles p ON p.rowid = f.rowid ${modeJoin} WHERE puzzles_fts MATCH ? AND ${modeWhere} AND p.rating BETWEEN ? AND ? LIMIT ?`
        const params = opts.mode === 'due' ? [ftsQuery, now, minR, maxR, limit] : [ftsQuery, minR, maxR, limit]
        return db.prepare(sql).all(...params) as unknown as PuzzleRow[]
      } catch {
        puzzleFtsAvailableCache = false
      }
    }
  }

  // LIKE/instr fallback (themes/opening_tags column scan, capped by LIMIT).
  const tagClauses = opts.tags.map(() => `(instr(' ' || p.themes || ' ', ?) > 0 OR instr(' ' || p.opening_tags || ' ', ?) > 0)`)
  const tagParams = opts.tags.flatMap((t) => [` ${t} `, ` ${t} `])
  const where = [modeWhere, 'p.rating BETWEEN ? AND ?', ...tagClauses].join(' AND ')
  const sql = `SELECT ${selectCols} FROM puzzles p ${modeJoin} WHERE ${where} LIMIT ?`
  const params = opts.mode === 'due' ? [now, minR, maxR, ...tagParams, limit] : [minR, maxR, ...tagParams, limit]
  return db.prepare(sql).all(...params) as unknown as PuzzleRow[]
}

function pickPuzzleFiltered(db: DatabaseSync, opts: PuzzleFilterOptions): PuzzleRow | null {
  const exclude = new Set(opts.excludeIds.filter(Boolean))
  const windows = [opts.ratingWindow, Math.round(opts.ratingWindow * 1.8), Math.round(opts.ratingWindow * 3), 4000]
  for (const window of windows) {
    const minR = clamp(opts.ratingCenter - window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
    const maxR = clamp(opts.ratingCenter + window, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
    const rows = filteredPuzzleQuery(db, opts, minR, maxR, 300)
    const pool = (rows.filter((row) => !exclude.has(row.id)).length > 0 ? rows.filter((row) => !exclude.has(row.id)) : rows)
    if (pool.length > 0) {
      const scored = [...pool].sort((a, b) => {
        const dist = Math.abs(a.rating - opts.ratingCenter) - Math.abs(b.rating - opts.ratingCenter)
        if (dist !== 0) return dist
        return b.popularity - a.popularity
      })
      const top = scored.slice(0, Math.min(scored.length, 40))
      return top[Math.floor(Math.random() * top.length)] ?? top[0] ?? null
    }
  }
  return null
}

function countMatchingPuzzles(db: DatabaseSync, opts: Omit<PuzzleFilterOptions, 'excludeIds'>): number {
  const minR = clamp(opts.ratingCenter - opts.ratingWindow, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
  const maxR = clamp(opts.ratingCenter + opts.ratingWindow, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
  const now = new Date().toISOString()
  const modeWhere = opts.mode === 'due' ? 'c.due <= ?' : 'c.puzzle_id IS NULL'
  const modeJoin = opts.mode === 'due' ? 'JOIN puzzle_cards c ON c.puzzle_id = p.id' : 'LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id'
  const selectCols = 'p.id'

  if (puzzleFtsAvailable(db)) {
    const ftsQuery = buildFtsQuery(opts.tags)
    if (ftsQuery) {
      try {
        const sql = `SELECT COUNT(*) AS count FROM puzzles_fts f JOIN puzzles p ON p.rowid = f.rowid ${modeJoin} WHERE puzzles_fts MATCH ? AND ${modeWhere} AND p.rating BETWEEN ? AND ?`
        const params = opts.mode === 'due' ? [ftsQuery, now, minR, maxR] : [ftsQuery, minR, maxR]
        return (db.prepare(sql).get(...params) as { count: number }).count
      } catch {
        puzzleFtsAvailableCache = false
      }
    }
  }

  // No FTS yet: a precise instr-scan count over a rating window took ~11s on
  // the real DB. For a single topic, the precomputed category count is exact
  // for the topic pool and instant; multi-topic counts use a low cap.
  if (opts.tags.length === 1) {
    const cat = getPuzzleCategories(db).find((c) => c.key === opts.tags[0])
    if (cat) {
      return opts.mode === 'due' ? Math.min(cat.count, 2001) : cat.count
    }
  }
  const tagClauses = opts.tags.map(() => `(instr(' ' || p.themes || ' ', ?) > 0 OR instr(' ' || p.opening_tags || ' ', ?) > 0)`)
  const tagParams = opts.tags.flatMap((t) => [` ${t} `, ` ${t} `])
  const where = [modeWhere, 'p.rating BETWEEN ? AND ?', ...tagClauses].join(' AND ')
  const params = opts.mode === 'due' ? [now, minR, maxR, ...tagParams] : [minR, maxR, ...tagParams]
  const row = db.prepare(`SELECT COUNT(*) AS count FROM (SELECT ${selectCols} FROM puzzles p ${modeJoin} WHERE ${where} LIMIT 2001)`).get(...params) as { count: number }
  return row.count
}

const PUZZLE_SELECT_COLS =
  'p.id, p.fen, p.moves, p.rating, p.rating_deviation AS ratingDeviation, p.popularity, p.themes, p.game_url AS gameUrl, p.opening_tags AS openingTags, p.move_count AS moveCount'

function pickRandomFromTop(rows: PuzzleRow[], exclude: Set<string>): PuzzleRow | null {
  const filtered = rows.filter((row) => !exclude.has(row.id))
  const pool = filtered.length > 0 ? filtered : rows
  if (pool.length === 0) return null
  const top = pool.slice(0, Math.min(pool.length, 40))
  return top[Math.floor(Math.random() * top.length)] ?? top[0] ?? null
}

function pickPuzzle(db: DatabaseSync, mode: 'new' | 'due', userLevel: number, excludeIds: string[] = []): PuzzleRow | null {
  // IMPORTANT: never ORDER BY ABS(rating - ?) over a BETWEEN range on this
  // 6.2M-row table — SQLite full-scans and sorts ~1M rows (measured >4 min,
  // which froze the main process and looked like a crash). Instead probe
  // exact rating values outward from the user's level; each equality probe
  // uses idx_puzzles_rating and touches only a few thousand rows.
  const now = new Date().toISOString()
  const exclude = new Set(excludeIds.filter(Boolean))
  const offsets = [0, 10, -10, 25, -25, 50, -50, 75, -75, 100, -100, 150, -150, 200, -200, 300, -300, 450, -450, 700, -700, 1000, -1000, 1500, -1500]
  let fallbackPool: PuzzleRow[] = []

  for (const offset of offsets) {
    const rating = clamp(userLevel + offset, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
    const rows = (
      mode === 'due'
        ? db
            .prepare(
              `SELECT ${PUZZLE_SELECT_COLS}
               FROM puzzle_cards c
               JOIN puzzles p ON p.id = c.puzzle_id
               WHERE c.due <= ? AND p.rating = ?
               ORDER BY c.due ASC
               LIMIT 200`,
            )
            .all(now, rating)
        : db
            .prepare(
              `SELECT ${PUZZLE_SELECT_COLS}
               FROM puzzles p
               LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id
               WHERE c.puzzle_id IS NULL AND p.rating = ?
               ORDER BY p.popularity DESC
               LIMIT 200`,
            )
            .all(rating)
    ) as unknown as PuzzleRow[]
    const filtered = rows.filter((row) => !exclude.has(row.id))
    const pool = filtered.length > 0 ? filtered : rows
    if (pool.length >= 20) return pickRandomFromTop(pool, exclude)
    if (pool.length > 0 && fallbackPool.length === 0) fallbackPool = pool
  }

  if (fallbackPool.length > 0) return pickRandomFromTop(fallbackPool, exclude)

  if (mode === 'due') {
    // No due puzzles at probed ratings: fall back to any due card (small table).
    const anyDue = db
      .prepare(
        `SELECT ${PUZZLE_SELECT_COLS}
         FROM puzzle_cards c JOIN puzzles p ON p.id = c.puzzle_id
         WHERE c.due <= ?
         ORDER BY c.due ASC
         LIMIT 200`,
      )
      .all(now) as unknown as PuzzleRow[]
    return pickRandomFromTop(anyDue, exclude)
  }

  // Fallback: most popular unseen puzzle (popularity index scan is fast and
  // the seen set is tiny), still excluding recently served puzzles.
  const any = db
    .prepare(
      `SELECT ${PUZZLE_SELECT_COLS}
       FROM puzzles p LEFT JOIN puzzle_cards c ON c.puzzle_id = p.id
       WHERE c.puzzle_id IS NULL
       ORDER BY p.popularity DESC
       LIMIT 200`,
    )
    .all() as unknown as PuzzleRow[]
  return pickRandomFromTop(any, exclude)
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
      moveTimes?: Array<{ moveId: string; moveNumber: number; turn: string; san: string; timeMs: number; mistakes: number }>;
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
        const isSuccess = attempt.completed && !attempt.failed ? 1 : 0
        db.prepare(`
          INSERT INTO review_attempts (
            variation_id, study_id, reviewed_at, total_solving_time_ms, avg_move_time_ms, timed_move_count,
            incorrect_attempts, expected_moves, completed, failed, rating, move_times_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          attempt.moveTimes ? JSON.stringify(attempt.moveTimes) : null,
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
          isSuccess,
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
    // Never await the (potentially multi-minute) import here: kick it off
    // single-flight in the background and return immediately with cached
    // counts. Throwing or blocking here froze/killed the app on page open.
    const csvPath = puzzlesCsvPath()
    let csvExists = false
    let csvSize = 0
    try {
      csvExists = existsSync(csvPath)
      csvSize = csvExists ? statSync(csvPath).size : 0
    } catch {
      // ignore stat errors; reported via importError below
    }
    try {
      const db = getReviewDb()
      ensurePuzzleImportStarted(db)
      const state = getPuzzleState(db)
      const counts = getPuzzleCounts(db, state.userLevel)
      const ready = isPuzzleImportReady(db)
      const categories = ready ? getPuzzleCategories(db) : []
      return {
        ready,
        playable: counts.total > 0,
        importing: puzzleImportState.importing,
        phase: puzzleImportState.phase,
        importedRows: puzzleImportState.importedRows,
        bytesRead: puzzleImportState.bytesRead,
        totalBytes: puzzleImportState.totalBytes || csvSize,
        importError: puzzleImportState.error,
        error: null,
        csvPath,
        csvExists,
        csvSize,
        imported: counts.total > 0,
        puzzleCount: counts.total,
        dueCount: counts.due,
        freshCount: counts.fresh,
        userLevel: state.userLevel,
        categories,
        recommendations: ready ? buildPuzzleRecommendations(db, categories) : [],
        topicStats: ready ? getPuzzleTopicStats(db).slice(0, 200) : [],
        stats: {
          totalAttempts: state.totalAttempts,
          totalSolved: state.totalSolved,
          totalFailed: state.totalFailed,
          streak: state.streak,
        },
      }
    } catch (error) {
      console.error('Puzzle status failed', error)
      return {
        ready: false,
        playable: false,
        importing: false,
        phase: 'error',
        importedRows: 0,
        bytesRead: 0,
        totalBytes: csvSize,
        importError: null,
        error: error instanceof Error ? error.message : 'Puzzle database is unavailable.',
        csvPath,
        csvExists,
        csvSize,
        imported: false,
        puzzleCount: 0,
        dueCount: 0,
        freshCount: 0,
        userLevel: PUZZLE_DEFAULT_LEVEL,
        categories: [],
        recommendations: [],
        topicStats: [],
        stats: { totalAttempts: 0, totalSolved: 0, totalFailed: 0, streak: 0 },
      }
    }
  })

  ipcMain.handle('puzzles:count', async (_event, payload: unknown) => {
    try {
      const data = (payload ?? {}) as { mode?: 'new' | 'due'; tags?: string[]; ratingCenter?: number; ratingWindow?: number }
      const db = getReviewDb()
      const state = getPuzzleState(db)
      const tags = sanitizeTags(Array.isArray(data.tags) ? data.tags : [])
      const center = Number.isFinite(Number(data.ratingCenter)) ? Math.round(Number(data.ratingCenter)) : state.userLevel
      const windowSize = Number.isFinite(Number(data.ratingWindow)) && Number(data.ratingWindow) > 0 ? Math.round(Number(data.ratingWindow)) : 250
      if (getCachedPuzzleCount(db) === 0) return { count: 0, importing: puzzleImportState.importing }
      const count = countMatchingPuzzles(db, {
        mode: data.mode === 'due' ? 'due' : 'new',
        tags,
        ratingCenter: clamp(center, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX),
        ratingWindow: windowSize,
      })
      return { count, importing: false }
    } catch (error) {
      console.error('Puzzle count failed', error)
      return { count: 0, importing: false, error: error instanceof Error ? error.message : 'Could not count matching puzzles.' }
    }
  })

  ipcMain.handle('puzzles:next', async (_event, payload: unknown) => {
    try {
      const data = (payload ?? {}) as { mode?: 'new' | 'due'; excludeIds?: string[]; tags?: string[]; ratingCenter?: number; ratingWindow?: number }
      const mode = data.mode === 'due' ? 'due' : 'new'
      const excludeIds = Array.isArray(data.excludeIds) ? data.excludeIds.filter((v): v is string => typeof v === 'string').slice(-50) : []
      const tags = sanitizeTags(Array.isArray(data.tags) ? data.tags : [])
      const db = getReviewDb()
      ensurePuzzleImportStarted(db)
      const state = getPuzzleState(db)
      const counts = getPuzzleCounts(db, state.userLevel)

      // First-ever import still running and no puzzles in DB yet: report
      // importing instead of blocking this IPC for minutes.
      if (counts.total === 0) {
        return { puzzle: null, card: null, mode, userLevel: state.userLevel, dueCount: counts.due, freshCount: counts.fresh, puzzleCount: counts.total, importing: puzzleImportState.importing, error: null }
      }

      const center = Number.isFinite(Number(data.ratingCenter)) ? Math.round(Number(data.ratingCenter)) : state.userLevel
      const windowSize = Number.isFinite(Number(data.ratingWindow)) && Number(data.ratingWindow) > 0 ? Math.round(Number(data.ratingWindow)) : 250
      const puzzle = tags.length > 0
        ? pickPuzzleFiltered(db, { mode, tags, ratingCenter: clamp(center, PUZZLE_RATING_MIN, PUZZLE_RATING_MAX), ratingWindow: windowSize, excludeIds })
        : pickPuzzle(db, mode, state.userLevel, excludeIds)
      if (!puzzle) {
        return { puzzle: null, card: null, mode, userLevel: state.userLevel, dueCount: counts.due, freshCount: counts.fresh, puzzleCount: counts.total, importing: false, error: null }
      }
      const card = db.prepare(
        `SELECT puzzle_id AS puzzleId, due, state, stability, difficulty, reps, lapses, learning_steps AS learningSteps,
                last_review AS lastReview, scheduled_days AS scheduledDays, elapsed_days AS elapsedDays
         FROM puzzle_cards WHERE puzzle_id = ?`
      ).get(puzzle.id) as unknown as PuzzleCardRow | undefined
      try {
        setMeta(db, 'puzzles_last_served_id', puzzle.id)
      } catch {
        // Non-critical during background import writes.
      }
      return { puzzle, card: card ?? null, mode, userLevel: state.userLevel, dueCount: counts.due, freshCount: counts.fresh, puzzleCount: counts.total, importing: false, error: null }
    } catch (error) {
      console.error('Puzzle next failed', error)
      return { puzzle: null, card: null, mode: 'new', userLevel: PUZZLE_DEFAULT_LEVEL, dueCount: 0, freshCount: 0, puzzleCount: 0, importing: false, error: error instanceof Error ? error.message : 'Could not load a puzzle.' }
    }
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

      // Topic stats for Smart Training recommendations. Best-effort, outside
      // the FSRS transaction so a stats failure can never lose the attempt.
      try {
        const prow = db.prepare('SELECT themes, opening_tags AS openingTags FROM puzzles WHERE id = ?').get(attempt.puzzleId) as unknown as { themes: string; openingTags: string } | undefined
        if (prow) {
          const tags = [...new Set([...prow.themes.split(/\s+/), ...((prow.openingTags ?? '').split(/\s+/))].map((t) => t.trim()).filter(Boolean))].slice(0, 12)
          const stmt = db.prepare(
            `INSERT INTO puzzle_topic_stats (topic_key, attempts, solved, failed, total_time_ms, total_mistakes, last_practiced)
             VALUES (?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(topic_key) DO UPDATE SET
               attempts = puzzle_topic_stats.attempts + 1,
               solved = puzzle_topic_stats.solved + excluded.solved,
               failed = puzzle_topic_stats.failed + excluded.failed,
               total_time_ms = puzzle_topic_stats.total_time_ms + excluded.total_time_ms,
               total_mistakes = puzzle_topic_stats.total_mistakes + excluded.total_mistakes,
               last_practiced = excluded.last_practiced`,
          )
          for (const tag of tags) {
            stmt.run(tag, attempt.result === 'solved' ? 1 : 0, attempt.result === 'failed' ? 1 : 0, Math.max(0, Math.round(attempt.elapsedMs)), Math.max(0, Math.round(attempt.mistakes)), now)
          }
          puzzleCountsCache = null
        }
      } catch (topicError) {
        console.error('Puzzle topic stats update failed', topicError)
      }
      return { userLevel: nextLevel }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })

  ipcMain.handle('reminders:get', async () => {
    try {
      return getReminderState(getReviewDb())
    } catch (error) {
      console.error('Reminder state failed', error)
      return {
        settings: { ...REMINDER_DEFAULTS },
        puzzlesToday: 0,
        dueReviews: 0,
        openAtLogin: false,
        log: [],
        notificationsSupported: Notification.isSupported(),
        error: error instanceof Error ? error.message : 'Reminder state unavailable.',
      }
    }
  })

  ipcMain.handle('reminders:set', async (_event, payload: unknown) => {
    try {
      const patch = (payload ?? {}) as Partial<ReminderSettings>
      return setReminderSettings(patch)
    } catch (error) {
      console.error('Reminder settings save failed', error)
      throw error
    }
  })

  ipcMain.handle('engine:analyze', async (_event, payload: unknown) => {
    const fen = (payload as { fen?: unknown } | null)?.fen
    if (typeof fen !== 'string' || !fen.trim()) {
      return { fen: '', engineName: 'Stockfish', depth: 0, candidates: [], error: 'Invalid position.' }
    }
    try {
      return await stockfishAnalyzer.analyze(fen)
    } catch (error) {
      console.error('Engine analysis failed', error)
      return {
        fen,
        engineName: 'Stockfish',
        depth: 0,
        candidates: [],
        error: error instanceof Error ? error.message : 'Engine unavailable.',
      }
    }
  })

  ipcMain.handle('engine:stop', async () => {
    stockfishAnalyzer.stop()
    return { ok: true }
  })
}

// --- Daily Reminders service (main process, SQLite-backed) ------------------

type ReminderSettings = {
  enabled: boolean
  startup: boolean
  paused: boolean
  morningTime: string
  eveningTime: string
  dailyGoal: number
}

const REMINDER_DEFAULTS: ReminderSettings = {
  enabled: true,
  startup: true,
  paused: false,
  morningTime: '09:00',
  eveningTime: '19:00',
  dailyGoal: 10,
}

function validTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback
}

function getReminderSettings(db: DatabaseSync): ReminderSettings {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT OR IGNORE INTO reminder_settings (id, enabled, startup, paused, morning_time, evening_time, daily_goal, updated_at)
     VALUES (1, 1, 1, 0, '09:00', '19:00', 10, ?)`,
  ).run(now)
  const row = db
    .prepare(
      `SELECT enabled, startup, paused, morning_time AS morningTime, evening_time AS eveningTime, daily_goal AS dailyGoal
       FROM reminder_settings WHERE id = 1`,
    )
    .get() as unknown as { enabled: number; startup: number; paused: number; morningTime: string; eveningTime: string; dailyGoal: number } | undefined
  if (!row) return { ...REMINDER_DEFAULTS }
  return {
    enabled: row.enabled === 1,
    startup: row.startup === 1,
    paused: row.paused === 1,
    morningTime: validTime(row.morningTime, REMINDER_DEFAULTS.morningTime),
    eveningTime: validTime(row.eveningTime, REMINDER_DEFAULTS.eveningTime),
    dailyGoal: Number.isFinite(Number(row.dailyGoal)) && Number(row.dailyGoal) > 0 ? Math.round(Number(row.dailyGoal)) : REMINDER_DEFAULTS.dailyGoal,
  }
}

function loginItemArgs(): string[] {
  // Dev (running via the electron binary): pass the app path explicitly.
  return process.defaultApp ? [app.getAppPath(), '--background'] : ['--background']
}

function applyLoginItem(startup: boolean): void {
  try {
    app.setLoginItemSettings({
      openAtLogin: startup,
      path: process.execPath,
      args: loginItemArgs(),
    })
  } catch (error) {
    console.error('[reminders] failed to update Windows login item', error)
  }
}

function getLoginItemOpenAtLogin(): boolean {
  try {
    return app.getLoginItemSettings().openAtLogin
  } catch {
    return false
  }
}

function getTodayProgress(db: DatabaseSync): { puzzlesToday: number; dueReviews: number } {
  let puzzlesToday = 0
  let dueReviews = 0
  try {
    puzzlesToday = (
      db
        .prepare(`SELECT COUNT(*) AS count FROM puzzle_attempts WHERE date(created_at, 'localtime') = date('now', 'localtime')`)
        .get() as { count: number }
    ).count
  } catch {
    // puzzle_attempts may not exist on very old DBs; schema ensures it does.
  }
  try {
    dueReviews = (
      db.prepare('SELECT COUNT(*) AS count FROM review_cards WHERE due <= ?').get(new Date().toISOString()) as { count: number }
    ).count
  } catch {
    // ignore
  }
  return { puzzlesToday, dueReviews }
}

function getReminderLog(db: DatabaseSync, limit = 12): Array<{ day: string; kind: string; detail: string; sentAt: string }> {
  try {
    return db
      .prepare('SELECT day, kind, detail, sent_at AS sentAt FROM reminder_log ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as Array<{ day: string; kind: string; detail: string; sentAt: string }>
  } catch {
    return []
  }
}

function getReminderState(db: DatabaseSync) {
  const settings = getReminderSettings(db)
  const progress = getTodayProgress(db)
  return {
    settings,
    puzzlesToday: progress.puzzlesToday,
    dueReviews: progress.dueReviews,
    // Persisted preference is the source of truth for the UI: it is applied
    // to the Windows login item on init and on every settings change.
    // (getLoginItemSettings can report false in dev when the registered
    // args differ from the current process args.)
    openAtLogin: settings.startup || getLoginItemOpenAtLogin(),
    log: getReminderLog(db),
    notificationsSupported: Notification.isSupported(),
  }
}

function setReminderSettings(patch: Partial<ReminderSettings>): ReturnType<typeof getReminderState> {
  const db = getReviewDb()
  const current = getReminderSettings(db)
  const next: ReminderSettings = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    startup: typeof patch.startup === 'boolean' ? patch.startup : current.startup,
    paused: typeof patch.paused === 'boolean' ? patch.paused : current.paused,
    morningTime: validTime(patch.morningTime, current.morningTime),
    eveningTime: validTime(patch.eveningTime, current.eveningTime),
    dailyGoal:
      patch.dailyGoal !== undefined && Number.isFinite(Number(patch.dailyGoal))
        ? clamp(Math.round(Number(patch.dailyGoal)), 1, 100)
        : current.dailyGoal,
  }
  db.prepare(
    `UPDATE reminder_settings
     SET enabled = ?, startup = ?, paused = ?, morning_time = ?, evening_time = ?, daily_goal = ?, updated_at = ?
     WHERE id = 1`,
  ).run(next.enabled ? 1 : 0, next.startup ? 1 : 0, next.paused ? 1 : 0, next.morningTime, next.eveningTime, next.dailyGoal, new Date().toISOString())
  applyLoginItem(next.startup)
  refreshTrayMenu()
  if (next.enabled && !next.paused) {
    void runReminderTick('settings')
  }
  return getReminderState(db)
}

function localDayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function slotReached(time: string, now: Date): boolean {
  const [hours, minutes] = time.split(':').map(Number)
  const slot = new Date(now)
  slot.setHours(hours || 0, minutes || 0, 0, 0)
  return now >= slot
}

function sendReminderNotification(title: string, body: string): void {
  if (!Notification.isSupported()) {
    console.log('[reminders] notifications not supported on this system')
    return
  }
  try {
    const notification = new Notification({ title, body, icon: appIconPath() })
    notification.on('click', () => showMainWindow())
    notification.show()
  } catch (error) {
    console.error('[reminders] failed to show notification', error)
  }
}

async function runReminderTick(reason: string): Promise<void> {
  if (reminderTicking) return
  reminderTicking = true
  try {
    const db = getReviewDb()
    const settings = getReminderSettings(db)
    if (!settings.enabled || settings.paused) return

    const now = new Date()
    const day = localDayKey(now)
    const slots = [
      { kind: 'morning', time: settings.morningTime },
      { kind: 'evening', time: settings.eveningTime },
    ]
    const sentToday = new Set(
      (db.prepare('SELECT kind FROM reminder_log WHERE day = ?').all(day) as Array<{ kind: string }>).map((r) => r.kind),
    )
    // Only today's slots are ever considered: reminders missed on previous
    // days (laptop off/asleep) are never sent retroactively.
    const pending = slots.filter((slot) => !sentToday.has(slot.kind) && slotReached(slot.time, now))
    if (pending.length === 0) return

    const progress = getTodayProgress(db)
    const goalDone = progress.puzzlesToday >= settings.dailyGoal
    const needNotify = !goalDone || progress.dueReviews > 0
    const chosen = pending[pending.length - 1]

    const insert = db.prepare('INSERT OR IGNORE INTO reminder_log (day, kind, detail, sent_at) VALUES (?, ?, ?, ?)')
    for (const slot of pending) {
      const detail = slot.kind !== chosen.kind ? 'merged' : needNotify ? 'sent' : 'skipped-complete'
      insert.run(day, slot.kind, detail, now.toISOString())
    }

    if (needNotify) {
      const parts: string[] = []
      if (progress.dueReviews > 0) {
        parts.push(`${progress.dueReviews} repertoire review${progress.dueReviews === 1 ? '' : 's'} due`)
      }
      if (!goalDone) {
        parts.push(`Rated puzzles today: ${progress.puzzlesToday}/${settings.dailyGoal}`)
      }
      const title = chosen.kind === 'evening' ? 'Chess Repertoire — evening reminder' : 'Chess Repertoire — daily reminder'
      console.log(`[reminders] ${reason}: sending ${chosen.kind} reminder (${parts.join(' · ')})`)
      sendReminderNotification(title, parts.join(' · '))
    } else {
      console.log(`[reminders] ${reason}: ${chosen.kind} slot reached, daily goals already complete — no notification`)
    }
  } catch (error) {
    console.error('[reminders] tick failed', error)
  } finally {
    reminderTicking = false
  }
}

function buildTrayMenu(): Menu {
  const settings = getReminderSettings(getReviewDb())
  return Menu.buildFromTemplate([
    {
      label: 'Open Application',
      click: () => showMainWindow(),
    },
    { type: 'separator' },
    {
      label: settings.paused ? 'Resume Reminders' : 'Pause Reminders',
      type: 'checkbox',
      checked: !settings.paused,
      click: (item) => {
        setReminderSettings({ paused: !item.checked })
      },
    },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: settings.startup,
      click: (item) => {
        setReminderSettings({ startup: item.checked })
      },
    },
    { type: 'separator' },
    {
      label: 'Exit',
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
}

function refreshTrayMenu(): void {
  if (!tray) return
  try {
    const settings = getReminderSettings(getReviewDb())
    tray.setToolTip(settings.paused ? 'Chess Repertoire — reminders paused' : 'Chess Repertoire — daily reminders on')
    tray.setContextMenu(buildTrayMenu())
  } catch (error) {
    console.error('[reminders] tray menu refresh failed', error)
  }
}

function createTray(): void {
  if (tray) return
  try {
    tray = new Tray(appIconPath())
    tray.on('double-click', () => showMainWindow())
    refreshTrayMenu()
    console.log('[reminders] tray ready')
  } catch (error) {
    console.error('[reminders] tray creation failed', error)
    tray = null
  }
}

function initReminders(): void {
  try {
    const db = getReviewDb()
    const settings = getReminderSettings(db)
    // Sync the Windows login item with the persisted preference (default on).
    applyLoginItem(settings.startup)
    createTray()
    if (reminderTimer) clearInterval(reminderTimer)
    reminderTimer = setInterval(() => void runReminderTick('interval'), 60000)
    // Catch-up check shortly after startup: if a slot was missed while the
    // laptop was off/asleep, today's single combined reminder fires now.
    setTimeout(() => void runReminderTick('startup'), 8000)
    powerMonitor.on('resume', () => {
      console.log('[reminders] system resumed — checking for missed reminders')
      void runReminderTick('resume')
    })
    console.log(
      `[reminders] scheduler ready (enabled=${settings.enabled} paused=${settings.paused} startup=${settings.startup} openAtLogin=${getLoginItemOpenAtLogin()})`,
    )
  } catch (error) {
    console.error('[reminders] init failed', error)
  }
}

function showMainWindow(): void {
  startHidden = false
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function appIconPath(): string {
  // Primary icon from public/Minimalist Bishop Sniper Icon.png, converted to
  // multi-size ICO/PNG in build/ (and mirrored in public/ for the renderer).
  const candidates = [
    path.join(app.getAppPath(), 'build', 'icon.ico'),
    path.join(app.getAppPath(), 'public', 'icon.ico'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', 'public', 'icon.ico'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#302e2b',
    // Windows: this drives the title-bar and taskbar icon in dev/unpackaged runs.
    icon: appIconPath(),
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

  mainWindow = window

  window.once('ready-to-show', () => {
    // Background (login-item) launches stay hidden in the tray; only an
    // explicit Open (tray/notification/second instance) shows the window.
    if (!startHidden) window.show()
  })

  // Closing the window hides to the tray — the app, scheduler, and tray keep
  // running. Only tray Exit (or app.quit) actually terminates the process.
  window.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault()
      window.hide()
    }
  })

  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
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
  // Stable AppUserModelId so Windows groups the app under this identity and
  // shows the window icon (title bar/taskbar) instead of the Electron default.
  if (process.platform === 'win32') {
    app.setAppUserModelId(APP_USER_MODEL_ID)
  }
  stockfishAnalyzer.setPathResolver(() => [
    path.join(app.getAppPath(), 'assets', 'engines', 'stockfish', 'stockfish-windows-x86-64-universal.exe'),
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'engines', 'stockfish', 'stockfish-windows-x86-64-universal.exe')]
      : []),
    ...defaultStockfishCandidates(),
  ])
  registerIpc()
  createWindow()
  initReminders()

  app.on('second-instance', () => {
    showMainWindow()
  })

  app.on('activate', () => {
    showMainWindow()
  })
})

app.on('window-all-closed', () => {
  // Tray app: stay resident until explicit Exit. Never quit just because
  // the window was closed/hidden.
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit()
  }
})

app.on('before-quit', () => {
  isQuitting = true
  try {
    stockfishAnalyzer.dispose()
  } catch {
    // ignore
  }
  if (reminderTimer) {
    clearInterval(reminderTimer)
    reminderTimer = null
  }
  try {
    tray?.destroy()
  } catch {
    // ignore
  }
  tray = null
  try {
    reviewDb?.close()
  } catch {
    // ignore
  }
  reviewDb = null
})
