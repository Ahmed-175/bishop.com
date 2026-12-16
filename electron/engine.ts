import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

export type EngineScore = { type: 'cp' | 'mate'; valueWhite: number }

export type EngineCandidate = {
  rank: number
  uci: string
  score: EngineScore
  pv: string[]
}

export type AnalysisResult = {
  fen: string
  engineName: string
  depth: number
  candidates: EngineCandidate[]
  stale?: boolean
  error?: string
}

const ENGINE_EXE = 'stockfish-windows-x86-64-universal.exe'
const ANALYSIS_DEPTH = 14
const ANALYSIS_TIMEOUT_MS = 30000

type PendingRequest = {
  id: number
  fen: string
  byPv: Map<number, { score: EngineScore; pv: string[]; depth: number }>
  maxDepth: number
  resolve: (result: AnalysisResult) => void
  timer: ReturnType<typeof setTimeout>
}

export function defaultStockfishCandidates(): string[] {
  return [
    path.join(process.cwd(), 'assets', 'engines', 'stockfish', ENGINE_EXE),
    path.join(__dirname, '..', 'assets', 'engines', 'stockfish', ENGINE_EXE),
    path.join(__dirname, '..', '..', 'assets', 'engines', 'stockfish', ENGINE_EXE),
  ]
}

/**
 * Single-instance Stockfish manager run in the Electron main process.
 * The renderer only sends FENs over IPC; all UCI communication and the
 * engine process itself live here, off the UI thread.
 */
export class StockfishAnalyzer {
  private child: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<void> | null = null
  private initResolve: (() => void) | null = null
  private awaitingReadyOk = false
  private engineName = 'Stockfish'
  private pending: PendingRequest | null = null
  private sequence = 0
  private searchActive = false
  private stopAckResolve: (() => void) | null = null
  private pathResolver: () => string[]

  constructor(pathResolver: () => string[] = defaultStockfishCandidates) {
    this.pathResolver = pathResolver
  }

  setPathResolver(resolver: () => string[]): void {
    this.pathResolver = resolver
  }

  private resolveEnginePath(): string | null {
    for (const candidate of this.pathResolver()) {
      try {
        if (candidate && existsSync(candidate)) return candidate
      } catch {
        // keep looking
      }
    }
    return null
  }

  private ensureStarted(): Promise<void> {
    if (this.child && this.readyPromise) return this.readyPromise

    const exePath = this.resolveEnginePath()
    if (!exePath) {
      return Promise.reject(new Error(`Stockfish executable not found (expected ${ENGINE_EXE} under assets/engines/stockfish).`))
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (err?: Error) => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }
      this.initResolve = () => settle()

      let child: ChildProcessWithoutNullStreams
      try {
        child = spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
        return
      }
      this.child = child

      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => this.handleLine(line, settle))
      child.on('error', (error) => {
        console.error('[engine] process error', error)
        this.handleExit()
        settle(error instanceof Error ? error : new Error(String(error)))
      })
      child.on('exit', (code) => {
        console.log(`[engine] exited (${code})`)
        this.handleExit()
        settle(new Error('Stockfish exited during startup.'))
      })
      child.stderr?.on('data', () => {
        // Stockfish is quiet on stderr; ignore to avoid log spam.
      })

      this.send('uci')
    }).catch((error) => {
      this.readyPromise = null
      this.child = null
      throw error
    })

    return this.readyPromise
  }

  private handleExit(): void {
    this.child = null
    this.readyPromise = null
    this.awaitingReadyOk = false
    this.searchActive = false
    if (this.stopAckResolve) {
      const ack = this.stopAckResolve
      this.stopAckResolve = null
      ack()
    }
    if (this.pending) {
      const pending = this.pending
      this.pending = null
      clearTimeout(pending.timer)
      pending.resolve({ fen: pending.fen, engineName: this.engineName, depth: pending.maxDepth, candidates: [], error: 'Stockfish stopped unexpectedly.' })
    }
  }

  private send(command: string): void {
    try {
      this.child?.stdin.write(`${command}\n`)
    } catch {
      // Child may be gone; the exit handler resets state.
    }
  }

  private handleLine(line: string, settleInit: (err?: Error) => void): void {
    const trimmed = line.trim()
    if (trimmed.startsWith('id name ')) {
      this.engineName = trimmed.slice('id name '.length).trim() || this.engineName
      return
    }
    if (trimmed === 'uciok') {
      this.send('setoption name MultiPV value 5')
      this.send('setoption name Threads value 1')
      this.send('setoption name Hash value 64')
      this.send('isready')
      this.awaitingReadyOk = true
      return
    }
    if (trimmed === 'readyok') {
      if (this.awaitingReadyOk) {
        this.awaitingReadyOk = false
        this.initResolve?.()
        this.initResolve = null
        settleInit()
      }
      return
    }

    if (trimmed.startsWith('bestmove')) {
      this.searchActive = false
      if (this.stopAckResolve) {
        const ack = this.stopAckResolve
        this.stopAckResolve = null
        ack()
        return
      }
      const pending = this.pending
      if (pending) this.finishPending(pending)
      return
    }

    const pending = this.pending
    if (!pending) return

    if (trimmed.startsWith('info ')) {
      const depthMatch = / depth (\d+)/.exec(trimmed)
      const pvMatch = / multipv (\d+)/.exec(trimmed)
      const scoreMatch = / score (cp|mate) (-?\d+)/.exec(trimmed)
      const pvIndex = trimmed.indexOf(' pv ')
      if (depthMatch && pvMatch && scoreMatch && pvIndex >= 0) {
        const depth = Number(depthMatch[1])
        const rank = Number(pvMatch[1])
        const pv = trimmed.slice(pvIndex + 4).trim().split(/\s+/).filter(Boolean)
        if (rank >= 1 && rank <= 5 && pv.length > 0) {
          const sideToMove = pending.fen.split(' ')[1] === 'b' ? -1 : 1
          const raw = Number(scoreMatch[2])
          const score: EngineScore = { type: scoreMatch[1] as 'cp' | 'mate', valueWhite: sideToMove * raw }
          const prev = pending.byPv.get(rank)
          if (!prev || depth >= prev.depth) {
            pending.byPv.set(rank, { score, pv, depth })
          }
          pending.maxDepth = Math.max(pending.maxDepth, depth)
        }
      }
      return
    }
  }

  private finishPending(pending: PendingRequest): void {
    if (this.pending !== pending) return
    this.pending = null
    clearTimeout(pending.timer)
    const candidates: EngineCandidate[] = [...pending.byPv.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rank, info]) => ({ rank, uci: info.pv[0] ?? '', score: info.score, pv: info.pv }))
      .filter((candidate) => candidate.uci.length >= 4)
    pending.resolve({
      fen: pending.fen,
      engineName: this.engineName,
      depth: pending.maxDepth,
      candidates,
    })
  }

  async analyze(fen: string): Promise<AnalysisResult> {
    if (!fen || typeof fen !== 'string' || fen.trim().split(/\s+/).length < 2) {
      return { fen: String(fen ?? ''), engineName: this.engineName, depth: 0, candidates: [], error: 'Invalid position.' }
    }
    await this.ensureStarted()

    if (this.searchActive || this.pending) {
      if (this.pending) {
        const stale = this.pending
        this.pending = null
        clearTimeout(stale.timer)
        stale.resolve({
          fen: stale.fen,
          engineName: this.engineName,
          depth: stale.maxDepth,
          candidates: [],
          stale: true,
        })
      }
      // Wait for the stopped search's bestmove before sending a new search;
      // otherwise that trailing bestmove would be mistaken for the new one.
      this.send('stop')
      await this.waitForStopAck()
    }

    const id = ++this.sequence
    return new Promise<AnalysisResult>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending?.id === id) {
          this.send('stop')
          const pending = this.pending
          this.pending = null
          const candidates: EngineCandidate[] = [...pending.byPv.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([rank, info]) => ({ rank, uci: info.pv[0] ?? '', score: info.score, pv: info.pv }))
            .filter((candidate) => candidate.uci.length >= 4)
          resolve({ fen, engineName: this.engineName, depth: pending.maxDepth, candidates, error: 'Analysis timed out; showing partial results.' })
        }
      }, ANALYSIS_TIMEOUT_MS)

      this.pending = { id, fen, byPv: new Map(), maxDepth: 0, resolve, timer }
      this.searchActive = true
      this.send(`position fen ${fen}`)
      this.send(`go depth ${ANALYSIS_DEPTH}`)
    })
  }

  private waitForStopAck(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.stopAckResolve = null
        resolve()
      }, 3000)
      this.stopAckResolve = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  stop(): void {
    if (this.pending) {
      const stale = this.pending
      this.pending = null
      clearTimeout(stale.timer)
      stale.resolve({
        fen: stale.fen,
        engineName: this.engineName,
        depth: stale.maxDepth,
        candidates: [],
        stale: true,
      })
    }
    if (this.searchActive) {
      this.send('stop')
    }
  }

  dispose(): void {
    this.stop()
    if (this.child) {
      const pid = this.child.pid
      // The universal Windows build runs as a wrapper process with a child
      // engine process. Kill the whole tree FIRST (while the wrapper is
      // still alive to anchor it): a graceful quit or plain kill of the
      // wrapper alone orphans the child engine process.
      let treeKilled = false
      if (pid && process.platform === 'win32') {
        try {
          const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', timeout: 5000 })
          treeKilled = result.status === 0
          console.log(`[engine] dispose tree-kill pid=${pid} status=${result.status} out=${String(result.stdout ?? '').trim()} err=${String(result.stderr ?? '').trim()}`)
        } catch (error) {
          console.log('[engine] dispose tree-kill failed', error)
        }
      }
      if (!treeKilled) {
        try {
          this.child.stdin.write('quit\n')
        } catch {
          // ignore
        }
        try {
          this.child.kill()
        } catch {
          // ignore
        }
      }
      // Belt-and-braces: sweep any engine child processes still parented to
      // the wrapper (the universal build can spawn its child lazily).
      if (pid && process.platform === 'win32') {
        try {
          const list = spawnSync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | Select-Object -ExpandProperty ProcessId`,
            ],
            { encoding: 'utf8', timeout: 5000 },
          )
          for (const childPid of String(list.stdout ?? '').split(/\s+/).map((v) => v.trim()).filter(Boolean)) {
            try {
              spawnSync('taskkill', ['/PID', childPid, '/F'], { stdio: 'ignore', timeout: 5000 })
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }
      this.child = null
      this.readyPromise = null
    }
  }
}

export const stockfishAnalyzer = new StockfishAnalyzer()
