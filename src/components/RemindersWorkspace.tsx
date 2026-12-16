import { useEffect, useState } from 'react'
import { loadReminderState, saveReminderSettings, type ReminderSettings, type ReminderState } from '../lib/reminders'

function detailLabel(detail: string): string {
  switch (detail) {
    case 'sent':
      return 'Reminder sent'
    case 'merged':
      return 'Included in combined reminder'
    case 'skipped-complete':
      return 'Skipped — daily goals already complete'
    default:
      return detail
  }
}

export default function RemindersWorkspace() {
  const [state, setState] = useState<ReminderState | null>(null)
  const [draftMorning, setDraftMorning] = useState('09:00')
  const [draftEvening, setDraftEvening] = useState('19:00')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const next = await loadReminderState()
      if (cancelled || !next) return
      setState(next)
      setDraftMorning(next.settings.morningTime)
      setDraftEvening(next.settings.eveningTime)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const apply = async (patch: Partial<ReminderSettings>) => {
    setSaving(true)
    setError(null)
    try {
      const next = await saveReminderSettings(patch)
      if (next) {
        setState(next)
        setDraftMorning(next.settings.morningTime)
        setDraftEvening(next.settings.eveningTime)
      } else {
        setError('Reminders are available in the desktop app.')
      }
    } catch {
      setError('Failed to save reminder settings.')
    } finally {
      setSaving(false)
    }
  }

  const settings = state?.settings
  const goal =
    settings?.dailyGoal && settings.dailyGoal > 0 ? settings.dailyGoal : 10

  return (
    <aside className="panel review" aria-label="Daily reminders">
      <div className="panel-head">
        <div className="panel-title-wrap">
          <span className="panel-title">Daily Reminders</span>
        </div>
        {settings && (
          <span className="variation-sub-meta">
            {settings.paused ? 'Paused' : settings.enabled ? 'On' : 'Off'}
          </span>
        )}
      </div>

      <div className="review-scroll scroll-area">
        <div className="review-body">
          {!state ? (
            <p className="review-hint">Loading reminder settings…</p>
          ) : (
            <>
              {(error || state.error) && (
                <p className="review-feedback is-wrong" role="alert">
                  {error ?? state.error}
                </p>
              )}

              <div className="review-summary-cards">
                <div className="stat-tile">
                  <span className="stat-tile-value">
                    {state.puzzlesToday}/{goal}
                  </span>
                  <span className="stat-tile-label">Rated puzzles today</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{state.dueReviews}</span>
                  <span className="stat-tile-label">Reviews due</span>
                </div>
                <div className="stat-tile">
                  <span className="stat-tile-value">{state.openAtLogin ? 'On' : 'Off'}</span>
                  <span className="stat-tile-label">Starts with Windows</span>
                </div>
              </div>

              <div className="reminder-controls">
                <label className="reminder-row">
                  <span className="reminder-row-text">
                    <span className="reminder-row-title">Daily reminders</span>
                    <span className="reminder-row-sub">Morning and evening Windows notifications</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settings?.enabled ?? false}
                    disabled={saving}
                    onChange={(e) => void apply({ enabled: e.target.checked })}
                  />
                </label>

                <label className="reminder-row">
                  <span className="reminder-row-text">
                    <span className="reminder-row-title">Start with Windows</span>
                    <span className="reminder-row-sub">Launch silently in the tray at login</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settings?.startup ?? false}
                    disabled={saving}
                    onChange={(e) => void apply({ startup: e.target.checked })}
                  />
                </label>

                <div className="reminder-row">
                  <span className="reminder-row-text">
                    <span className="reminder-row-title">Pause reminders</span>
                    <span className="reminder-row-sub">The app keeps running in the tray; no notifications are sent</span>
                  </span>
                  <button
                    type="button"
                    className="review-secondary"
                    disabled={saving}
                    onClick={() => void apply({ paused: settings ? !settings.paused : false })}
                  >
                    {settings?.paused ? 'Resume' : 'Pause'}
                  </button>
                </div>

                <label className="reminder-row">
                  <span className="reminder-row-text">
                    <span className="reminder-row-title">Morning reminder</span>
                    <span className="reminder-row-sub">Daily goal + due reviews</span>
                  </span>
                  <input
                    type="time"
                    className="reminder-time"
                    value={draftMorning}
                    disabled={saving}
                    onChange={(e) => setDraftMorning(e.target.value)}
                    onBlur={() => {
                      if (settings && draftMorning !== settings.morningTime) void apply({ morningTime: draftMorning })
                    }}
                  />
                </label>

                <label className="reminder-row">
                  <span className="reminder-row-text">
                    <span className="reminder-row-title">Evening reminder</span>
                    <span className="reminder-row-sub">Anything still incomplete today</span>
                  </span>
                  <input
                    type="time"
                    className="reminder-time"
                    value={draftEvening}
                    disabled={saving}
                    onChange={(e) => setDraftEvening(e.target.value)}
                    onBlur={() => {
                      if (settings && draftEvening !== settings.eveningTime) void apply({ eveningTime: draftEvening })
                    }}
                  />
                </label>
              </div>

              <p className="review-hint">
                The app runs in the system tray after the window is closed (use Exit in the tray to quit
                completely). If the laptop is off or asleep at a reminder time, one combined catch-up
                reminder is sent after startup — reminders from previous days are never sent.
                {!state.notificationsSupported && ' Windows notifications appear to be unavailable on this system.'}
              </p>

              {state.log.length > 0 && (
                <div className="reminder-history">
                  <span className="move-times-title">Recent reminders</span>
                  <ul className="reminder-history-list">
                    {state.log.slice(0, 10).map((entry, index) => (
                      <li key={`${entry.day}-${entry.kind}-${index}`}>
                        <span>
                          {entry.day} · {entry.kind === 'evening' ? 'Evening' : 'Morning'}
                        </span>
                        <span className="reminder-history-detail">{detailLabel(entry.detail)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  )
}
