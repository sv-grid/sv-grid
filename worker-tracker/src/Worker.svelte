<script>
  import {
    loadSettings,
    saveSettings,
    startTracking,
    stopTracking,
    isTracking,
    queuedCount,
  } from './tracker.js'

  let settings = $state(loadSettings())
  let editing = $state(!settings.serverUrl || !settings.token)
  let tracking = $state(isTracking())
  let status = $state('')
  let statusIsError = $state(false)
  let lastSent = $state(null)
  let waiting = $state(queuedCount())
  let busy = $state(false)

  function onEvent(e) {
    status = e.message
    statusIsError = e.type === 'error'
    if (e.type === 'sent') lastSent = new Date(e.at)
    waiting = queuedCount()
  }

  function save() {
    settings.serverUrl = settings.serverUrl.trim()
    settings.token = settings.token.trim()
    saveSettings(settings)
    editing = false
  }

  async function toggle() {
    busy = true
    try {
      if (tracking) {
        await stopTracking(onEvent)
      } else {
        await startTracking(onEvent)
      }
      tracking = isTracking()
    } catch (e) {
      onEvent({ type: 'error', message: e.message ?? String(e) })
    } finally {
      busy = false
    }
  }
</script>

<main>
  <h1>Worker Tracker</h1>

  {#if editing}
    <div class="card">
      <p class="muted">Enter the server address and worker key your manager gave you.</p>
      <label for="url">Server address</label>
      <input id="url" type="url" placeholder="https://tracker.example.com" bind:value={settings.serverUrl} />
      <label for="token">Worker key</label>
      <input id="token" type="password" bind:value={settings.token} />
      <div class="row" style="margin-top: 12px">
        <button class="primary" onclick={save} disabled={!settings.serverUrl || !settings.token}>Save</button>
      </div>
    </div>
  {:else}
    <div class="card">
      <button class="big {tracking ? 'danger' : 'primary'}" onclick={toggle} disabled={busy}>
        {tracking ? 'Stop sharing location' : 'Start sharing location'}
      </button>
      <p class={tracking ? 'ok' : 'muted'}>
        {tracking
          ? 'Sharing is on. Your location is sent every 10 minutes, also with the screen off.'
          : 'Sharing is off. Nothing is sent.'}
      </p>
      {#if status}<p class={statusIsError ? 'err' : 'muted'}>{status}</p>{/if}
      {#if lastSent}<p class="muted">Last sent: {lastSent.toLocaleTimeString()}</p>{/if}
      {#if waiting > 0}<p class="muted">{waiting} point(s) waiting for a connection</p>{/if}
    </div>

    <div class="card">
      <p class="muted">
        While sharing is on, Android shows a notification. Do not swipe the app away
        from recent apps, or tracking stops. If the phone has battery saver or
        "optimize battery" turned on for this app, turn it off for reliable updates.
      </p>
      <button onclick={() => (editing = true)} disabled={tracking}>Change server settings</button>
    </div>
  {/if}
</main>
