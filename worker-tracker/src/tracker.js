import { registerPlugin, CapacitorHttp } from '@capacitor/core'
import { LocalNotifications } from '@capacitor/local-notifications'

const BackgroundGeolocation = registerPlugin('BackgroundGeolocation')

export const INTERVAL_MS = 10 * 60 * 1000

const SETTINGS_KEY = 'tracker.settings'
const QUEUE_KEY = 'tracker.queue'
const LAST_SENT_KEY = 'tracker.lastSentAt'

export function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) ?? { serverUrl: '', token: '' }
  } catch {
    return { serverUrl: '', token: '' }
  }
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
}

function loadQueue() {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY)) ?? []
  } catch {
    return []
  }
}

function saveQueue(queue) {
  // Keep at most a week of 10-minute points if the phone stays offline.
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-1008)))
}

export function queuedCount() {
  return loadQueue().length
}

let watcherId = null
let lastSentAt = Number(localStorage.getItem(LAST_SENT_KEY) ?? 0)

/**
 * Start background tracking. Android shows a permanent notification while it
 * runs; that notification is what keeps tracking alive with the screen off.
 *
 * @param {(event: {type: string, message: string, at?: number}) => void} onEvent
 */
export async function startTracking(onEvent) {
  if (watcherId) return

  // Android 13+ needs notification permission for the tracking notification.
  try {
    const perm = await LocalNotifications.checkPermissions()
    if (perm.display !== 'granted') await LocalNotifications.requestPermissions()
  } catch {
    // Older Android versions have no runtime notification permission.
  }

  // Send the first point right away, then one every 10 minutes.
  lastSentAt = 0

  watcherId = await BackgroundGeolocation.addWatcher(
    {
      backgroundTitle: 'Location sharing is on',
      backgroundMessage: 'Your location is sent every 10 minutes. Open the app to stop.',
      requestPermissions: true,
      stale: false,
      // 0 so updates keep coming while standing still; the app itself
      // decides when 10 minutes have passed.
      distanceFilter: 0,
    },
    (location, error) => {
      if (error) {
        if (error.code === 'NOT_AUTHORIZED') {
          onEvent({ type: 'error', message: 'Location permission is off. Allow it in Settings.' })
          BackgroundGeolocation.openSettings()
        } else {
          onEvent({ type: 'error', message: error.message ?? String(error) })
        }
        return
      }
      if (!location) return
      const now = Date.now()
      if (now - lastSentAt < INTERVAL_MS) return
      lastSentAt = now
      localStorage.setItem(LAST_SENT_KEY, String(now))

      const queue = loadQueue()
      queue.push({
        lat: location.latitude,
        lng: location.longitude,
        accuracy: Math.round(location.accuracy ?? 0),
        time: location.time ?? now,
      })
      saveQueue(queue)
      flush(onEvent)
    },
  )
  onEvent({ type: 'started', message: 'Tracking started' })
}

export async function stopTracking(onEvent) {
  if (!watcherId) return
  await BackgroundGeolocation.removeWatcher({ id: watcherId })
  watcherId = null
  onEvent({ type: 'stopped', message: 'Tracking stopped' })
}

export function isTracking() {
  return watcherId !== null
}

/** Send every queued point. Points stay queued until the server accepts them. */
export async function flush(onEvent) {
  const queue = loadQueue()
  if (queue.length === 0) return
  const { serverUrl, token } = loadSettings()
  if (!serverUrl) {
    onEvent({ type: 'error', message: 'No server address set' })
    return
  }
  try {
    // CapacitorHttp sends from native code, so Android does not throttle it
    // the way it throttles WebView requests from a backgrounded app.
    const res = await CapacitorHttp.post({
      url: serverUrl.replace(/\/+$/, '') + '/api/locations',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      data: { points: queue },
      connectTimeout: 15000,
      readTimeout: 15000,
    })
    if (res.status >= 200 && res.status < 300) {
      // Drop only what was sent; new points may have arrived meanwhile.
      saveQueue(loadQueue().slice(queue.length))
      onEvent({ type: 'sent', message: `Sent ${queue.length} point(s)`, at: Date.now() })
    } else if (res.status === 401) {
      onEvent({ type: 'error', message: 'Server rejected the worker key' })
    } else {
      onEvent({ type: 'error', message: `Server error ${res.status}, will retry` })
    }
  } catch (e) {
    onEvent({ type: 'error', message: `Offline, ${queue.length} point(s) waiting` })
  }
}
