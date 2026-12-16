import { createReadStream, existsSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

export type WorkerInput = {
  dbPath: string
  csvPath: string
  fingerprint: string
  mode: 'full' | 'backfill' | 'fts'
  resumeRows?: number
}

export type WorkerProgress =
  | {
      type: 'progress'
      phase: 'importing' | 'indexing'
      importedRows: number
      bytesRead: number
      totalBytes: number
    }
  | {
      type: 'done'
      importedRows: number
      totalCount: number
    }
  | {
      type: 'error'
      message: string
    }

const PUZZLE_RATING_MIN = 400
const PUZZLE_RATING_MAX = 3200
const BATCH_SIZE = 5000

const PHASE_TAGS = new Set(['opening', 'middlegame', 'endgame'])
const LENGTH_TAGS = new Set(['oneMove', 'short', 'long', 'veryLong'])
const ENDGAME_TAGS = new Set([
  'pawnEndgame',
  'rookEndgame',
  'bishopEndgame',
  'knightEndgame',
  'queenEndgame',
  'queenRookEndgame',
])

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function classifyThemeKind(tag: string): 'phase' | 'mate' | 'endgame' | 'length' | 'motif' {
  if (PHASE_TAGS.has(tag)) return 'phase'
  if (LENGTH_TAGS.has(tag)) return 'length'
  if (ENDGAME_TAGS.has(tag)) return 'endgame'
  if (tag === 'mate' || tag.startsWith('mateIn') || tag.endsWith('Mate')) return 'mate'
  return 'motif'
}

function formatCamelOrSnake(raw: string): string {
  const spaced = raw
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d+)/g, '$1 $2')
    .trim()
  if (!spaced) return raw
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function humanLabel(key: string, kind: string): string {
  const special: Record<string, string> = {
    oneMove: 'One-move (1 move)',
    short: 'Short (2 moves)',
    long: 'Long (3 moves)',
    veryLong: 'Very long (4+ moves)',
    mate: 'Checkmate',
    mateIn1: 'Mate in 1',
    mateIn2: 'Mate in 2',
    mateIn3: 'Mate in 3',
    mateIn4: 'Mate in 4',
    mateIn5: 'Mate in 5+',
    xRayAttack: 'X-Ray attack',
    enPassant: 'En passant',
    kingsideAttack: 'Kingside attack',
    queensideAttack: 'Queenside attack',
    discoveredAttack: 'Discovered attack',
    doubleCheck: 'Double check',
    exposedKing: 'Exposed king',
    hangingPiece: 'Hanging piece',
    trappedPiece: 'Trapped piece',
    backRankMate: 'Back rank mate',
    smotheredMate: 'Smothered mate',
    arabianMate: 'Arabian mate',
    anastasiasMate: "Anastasia's mate",
    bodensMate: "Boden's mate",
    hookMate: 'Hook mate',
    dovetailMate: 'Dovetail mate',
    operaMate: 'Opera mate',
    pillsburysMate: "Pillsbury's mate",
    killBoxMate: 'Kill box mate',
    vukovicMate: 'Vukovic mate',
    pawnEndgame: 'Pawn endgame',
    rookEndgame: 'Rook endgame',
    bishopEndgame: 'Bishop endgame',
    knightEndgame: 'Knight endgame',
    queenEndgame: 'Queen endgame',
    queenRookEndgame: 'Queen & Rook endgame',
    rating_u1000: 'Beginner (< 1000)',
    rating_1000_1400: 'Intermediate (1000–1400)',
    rating_1400_1800: 'Club (1400–1800)',
    rating_1800_2200: 'Advanced (1800–2200)',
    rating_2200p: 'Master (2200+)',
  }
  if (special[key]) return special[key]
  if (kind === 'opening') {
    return key.replace(/_/g, ' ').replace(/:/g, ' — ')
  }
  return formatCamelOrSnake(key)
}

function ratingBucketKey(rating: number): string {
  if (rating < 1000) return 'rating_u1000'
  if (rating < 1400) return 'rating_1000_1400'
  if (rating < 1800) return 'rating_1400_1800'
  if (rating < 2200) return 'rating_1800_2200'
  return 'rating_2200p'
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

function post(msg: WorkerProgress): void {
  parentPort?.postMessage(msg)
}

function tableHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some((r) => r.name === column)
}

function buildFtsIndex(db: DatabaseSync): boolean {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS puzzles_fts USING fts5(
        themes,
        opening_tags,
        content='puzzles',
        content_rowid='rowid',
        tokenize='unicode61'
      );
      INSERT INTO puzzles_fts(puzzles_fts) VALUES ('rebuild');
    `)
    return true
  } catch (err) {
    console.error('FTS build failed (LIKE fallback will be used)', err)
    return false
  }
}

async function runImport(input: WorkerInput): Promise<void> {
  const { dbPath, csvPath, fingerprint, mode } = input
  const resumeRows = Math.max(0, input.resumeRows ?? 0)
  if (mode !== 'fts' && !existsSync(csvPath)) {
    throw new Error(`Puzzle dataset not found at ${csvPath}`)
  }

  const totalBytes = existsSync(csvPath) ? statSync(csvPath).size : 0
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA busy_timeout = 15000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = FILE;
    PRAGMA cache_size = -24000;
    CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
  `)
  // Defensive: worker must work even if it runs before main-process migration.
  if (!tableHasColumn(db, 'puzzles', 'opening_tags')) {
    db.exec("ALTER TABLE puzzles ADD COLUMN opening_tags TEXT NOT NULL DEFAULT ''")
  }
  if (!tableHasColumn(db, 'puzzles', 'move_count')) {
    db.exec('ALTER TABLE puzzles ADD COLUMN move_count INTEGER NOT NULL DEFAULT 0')
  }

  if (mode === 'fts') {
    post({ type: 'progress', phase: 'indexing', importedRows: 0, bytesRead: totalBytes, totalBytes })
    const ok = buildFtsIndex(db)
    setMeta(db, 'puzzles_fts_ready', ok ? '1' : '0')
    const total = (db.prepare('SELECT COUNT(*) AS count FROM puzzles').get() as { count: number }).count
    db.close()
    post({ type: 'done', importedRows: total, totalCount: total })
    return
  }

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO puzzles (
      id, fen, moves, rating, rating_deviation, popularity, themes, game_url, opening_tags, move_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateTagsStmt = db.prepare(
    `UPDATE puzzles SET opening_tags = ?, move_count = ? WHERE id = ?`,
  )

  const categoryCounts = new Map<string, { kind: string; count: number }>()
  const bumpCat = (key: string, kind: string) => {
    const existing = categoryCounts.get(key)
    if (existing) existing.count += 1
    else categoryCounts.set(key, { kind, count: 1 })
  }

  const stream = createReadStream(csvPath, { encoding: 'utf8', highWaterMark: 256 * 1024 })
  let bytesRead = 0
  stream.on('data', (chunk: string | Buffer) => {
    bytesRead += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length
  })

  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  let header = true
  let totalProcessed = 0
  let batchRows: Array<() => void> = []
  let inTx = false

  const flushBatch = () => {
    if (batchRows.length === 0) return
    db.exec('BEGIN')
    inTx = true
    try {
      for (const fn of batchRows) fn()
      setMeta(db, 'puzzles_count', String(totalProcessed))
      if (mode === 'backfill') {
        // Persist resume position so a killed backfill does not redo updates.
        setMeta(db, 'puzzles_backfill_done_rows', String(totalProcessed))
      }
      db.exec('COMMIT')
      inTx = false
    } catch (err) {
      if (inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
        inTx = false
      }
      throw err
    }
    batchRows = []
    post({
      type: 'progress',
      phase: 'importing',
      importedRows: totalProcessed,
      bytesRead: Math.min(bytesRead, totalBytes),
      totalBytes,
    })
  }

  try {
    // NOTE: indexes are intentionally kept during import. Dropping them made
    // every status/count query a multi-second full scan if the app was
    // closed mid-import, freezing the main process on the next launch.

    for await (const line of rl) {
      if (header) {
        header = false
        continue
      }
      if (!line) continue
      const cols = line.split(',')
      if (cols.length < 10) continue // malformed/short row: skip, never abort the import
      // PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags,DailyDate
      const id = cols[0]?.trim()
      const fen = cols[1]?.trim()
      const moves = cols[2]?.trim()
      if (!id || !fen || !moves) continue
      const ratingRaw = Number(cols[3] || 0)
      if (!Number.isFinite(ratingRaw)) continue
      const rating = clamp(Math.round(ratingRaw), PUZZLE_RATING_MIN, PUZZLE_RATING_MAX)
      const ratingDeviation = Number.isFinite(Number(cols[4])) ? Math.max(0, Math.round(Number(cols[4]))) : 0
      const popularity = Number.isFinite(Number(cols[5])) ? Math.max(0, Math.round(Number(cols[5]))) : 0
      const themes = (cols[7] || '').trim()
      const gameUrl = (cols[8] || '').trim()
      const openingTags = (cols[9] || '').trim()
      const uciCount = moves.split(/\s+/).filter(Boolean).length
      const userMoveCount = Math.max(1, Math.floor(uciCount / 2))

      if (themes) {
        for (const t of themes.split(/\s+/)) {
          if (!t) continue
          bumpCat(t, classifyThemeKind(t))
        }
      }
      if (openingTags) {
        for (const o of openingTags.split(/\s+/)) {
          if (!o) continue
          bumpCat(o, 'opening')
        }
      }
      bumpCat(ratingBucketKey(rating), 'rating')

      if (mode === 'full') {
        batchRows.push(() =>
          insertStmt.run(id, fen, moves, rating, ratingDeviation, popularity, themes, gameUrl, openingTags, userMoveCount),
        )
      } else if (totalProcessed >= resumeRows && (openingTags || userMoveCount > 0)) {
        // Resumed backfill: rows before resumeRows already have their tags.
        batchRows.push(() => updateTagsStmt.run(openingTags, userMoveCount, id))
      }

      totalProcessed += 1
      if (batchRows.length >= BATCH_SIZE) {
        flushBatch()
      }
    }

    flushBatch()

    post({
      type: 'progress',
      phase: 'indexing',
      importedRows: totalProcessed,
      bytesRead: totalBytes,
      totalBytes,
    })

    // Build indexes + category summary + FTS5 index outside the insert batches.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_puzzles_rating_pop ON puzzles(rating, popularity DESC);
      CREATE INDEX IF NOT EXISTS idx_puzzles_move_count ON puzzles(move_count);
    `)

    db.exec('BEGIN')
    db.exec('DELETE FROM puzzle_categories')
    const insertCat = db.prepare(
      'INSERT INTO puzzle_categories (key, kind, label, count) VALUES (?, ?, ?, ?)',
    )
    for (const [key, info] of categoryCounts.entries()) {
      insertCat.run(key, info.kind, humanLabel(key, info.kind), info.count)
    }
    db.exec('COMMIT')

    // Build / rebuild FTS5 inverted index on themes and opening_tags so
    // multi-filter queries are fast. Failure is non-fatal: the LIKE/instr
    // fallback remains available and readiness must not depend on FTS.
    const ftsOk = buildFtsIndex(db)

    const actualTotal = (db.prepare('SELECT COUNT(*) AS count FROM puzzles').get() as { count: number }).count
    setMeta(db, 'puzzles_csv_fingerprint', fingerprint)
    setMeta(db, 'puzzles_imported_at', new Date().toISOString())
    setMeta(db, 'puzzles_count', String(actualTotal))
    setMeta(db, 'puzzles_import_complete', '1')
    setMeta(db, 'puzzles_categories_ready', '1')
    setMeta(db, 'puzzles_fts_ready', ftsOk ? '1' : '0')
    setMeta(db, 'puzzles_backfill_done_rows', '0')

    db.close()
    post({ type: 'done', importedRows: totalProcessed, totalCount: actualTotal })
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore
      }
    }
    try {
      db.close()
    } catch {
      // ignore
    }
    throw error
  }
}

runImport(workerData as WorkerInput).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  post({ type: 'error', message })
})
