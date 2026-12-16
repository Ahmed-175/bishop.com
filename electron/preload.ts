import { contextBridge, ipcRenderer } from 'electron'

// Minimal, explicitly whitelisted surface exposed to the renderer.
// Add new IPC-backed APIs here as features are implemented.
const desktopApi = {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  studies: {
    load: (): Promise<unknown> => ipcRenderer.invoke('studies:load'),
    save: (payload: unknown): Promise<void> => ipcRenderer.invoke('studies:save', payload),
  },
  variations: {
    load: (): Promise<unknown> => ipcRenderer.invoke('variations:load'),
    save: (payload: unknown): Promise<void> => ipcRenderer.invoke('variations:save', payload),
  },
  review: {
    loadCards: (): Promise<unknown> => ipcRenderer.invoke('review:loadCards'),
    loadStats: (): Promise<unknown> => ipcRenderer.invoke('review:loadStats'),
    saveReview: (payload: unknown): Promise<void> => ipcRenderer.invoke('review:saveReview', payload),
  },
  reminders: {
    get: (): Promise<unknown> => ipcRenderer.invoke('reminders:get'),
    set: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('reminders:set', payload),
  },
  engine: {
    analyze: (fen: string): Promise<unknown> => ipcRenderer.invoke('engine:analyze', { fen }),
    stop: (): Promise<unknown> => ipcRenderer.invoke('engine:stop'),
  },
  puzzles: {
    status: (): Promise<unknown> => ipcRenderer.invoke('puzzles:status'),
    next: (payload?: unknown): Promise<unknown> => ipcRenderer.invoke('puzzles:next', payload),
    count: (payload?: unknown): Promise<unknown> => ipcRenderer.invoke('puzzles:count', payload),
    saveAttempt: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('puzzles:saveAttempt', payload),
  },
} as const

contextBridge.exposeInMainWorld('desktop', desktopApi)

export type DesktopApi = typeof desktopApi
