import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'vite'
import electronPath from 'electron'

// 1. Compile the Electron main and preload processes.
const tsc = spawnSync('npx tsc -p tsconfig.electron.json', { stdio: 'inherit', shell: true })
if (tsc.status !== 0) {
  process.exit(tsc.status ?? 1)
}

// 2. Start the Vite dev server for the renderer.
const server = await createServer()
await server.listen()
server.printUrls()

const url = server.resolvedUrls?.local[0]
if (!url) {
  await server.close()
  throw new Error('Vite dev server did not report a local URL')
}

// 3. Launch Electron pointed at the dev server.
const electron = spawn(electronPath, ['.'], {
  stdio: 'inherit',
  env: { ...process.env, VITE_DEV_SERVER_URL: url },
})

const shutdown = async () => {
  await server.close()
  process.exit(0)
}

electron.on('close', shutdown)
process.on('SIGINT', () => electron.kill())
process.on('SIGTERM', () => electron.kill())
