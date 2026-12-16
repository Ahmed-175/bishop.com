export type ReminderSettings = {
  enabled: boolean
  startup: boolean
  paused: boolean
  morningTime: string
  eveningTime: string
  dailyGoal: number
}

export type ReminderLogEntry = {
  day: string
  kind: string
  detail: string
  sentAt: string
}

export type ReminderState = {
  settings: ReminderSettings
  puzzlesToday: number
  dueReviews: number
  openAtLogin: boolean
  log: ReminderLogEntry[]
  notificationsSupported: boolean
  error?: string | null
}

export async function loadReminderState(): Promise<ReminderState | null> {
  if (!window.desktop?.reminders) return null
  try {
    return (await window.desktop.reminders.get()) as ReminderState
  } catch (error) {
    console.error('Failed to load reminder state', error)
    return null
  }
}

export async function saveReminderSettings(patch: Partial<ReminderSettings>): Promise<ReminderState | null> {
  if (!window.desktop?.reminders) return null
  try {
    return (await window.desktop.reminders.set(patch)) as ReminderState
  } catch (error) {
    console.error('Failed to save reminder settings', error)
    return null
  }
}
