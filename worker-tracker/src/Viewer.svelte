<script>
  import { onMount } from 'svelte'
  import { SvGrid } from '@svgrid/grid'
  import L from 'leaflet'
  import 'leaflet/dist/leaflet.css'

  const KEY = 'viewer.key'

  function readKey() {
    try {
      return localStorage.getItem(KEY) ?? ''
    } catch {
      return ''
    }
  }

  let key = $state(readKey())
  let keyInput = $state('')
  let points = $state([])
  let error = $state('')
  let loadedAt = $state(null)
  let mapEl = $state()
  let map
  let layer

  const rows = $derived(
    points
      .map((p, i) => ({
        id: i,
        time: new Date(p.time).toLocaleString(),
        lat: Number(p.lat.toFixed(6)),
        lng: Number(p.lng.toFixed(6)),
        accuracy: p.accuracy,
        ts: p.time,
      }))
      .reverse(),
  )

  const columns = [
    { id: 'time', field: 'time', header: 'Time', width: 200 },
    { id: 'lat', field: 'lat', header: 'Latitude', cellDataType: 'number', width: 130 },
    { id: 'lng', field: 'lng', header: 'Longitude', cellDataType: 'number', width: 130 },
    { id: 'accuracy', field: 'accuracy', header: 'Accuracy (m)', cellDataType: 'number', width: 150 },
  ]

  const latest = $derived(points.length ? points[points.length - 1] : null)
  const minutesAgo = $derived(latest ? Math.round((Date.now() - latest.time) / 60000) : null)

  async function load() {
    if (!key) return
    try {
      const res = await fetch('./api/locations?days=7', {
        headers: { Authorization: `Bearer ${key}` },
      })
      if (res.status === 401) {
        error = 'Wrong viewer key'
        key = ''
        try { localStorage.removeItem(KEY) } catch {}
        return
      }
      if (!res.ok) throw new Error(`Server error ${res.status}`)
      points = await res.json()
      error = ''
      loadedAt = new Date()
      draw()
    } catch (e) {
      error = e.message
    }
  }

  function draw() {
    if (!mapEl) return
    if (!map) {
      map = L.map(mapEl)
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(map)
      layer = L.layerGroup().addTo(map)
    }
    layer.clearLayers()
    if (!points.length) {
      map.setView([20, 0], 2)
      return
    }
    // Draw today's trail and a marker for the latest point.
    const startOfDay = new Date().setHours(0, 0, 0, 0)
    const today = points.filter((p) => p.time >= startOfDay).map((p) => [p.lat, p.lng])
    if (today.length > 1) L.polyline(today, { color: '#1f6feb', weight: 3 }).addTo(layer)
    const last = points[points.length - 1]
    L.circle([last.lat, last.lng], { radius: last.accuracy || 20, weight: 1 }).addTo(layer)
    L.circleMarker([last.lat, last.lng], { radius: 8, color: '#fff', fillColor: '#1f6feb', fillOpacity: 1, weight: 2 })
      .bindPopup(new Date(last.time).toLocaleString())
      .addTo(layer)
    map.setView([last.lat, last.lng], Math.max(map.getZoom() || 0, 15))
  }

  function signIn() {
    key = keyInput.trim()
    try { localStorage.setItem(KEY, key) } catch {}
    load()
  }

  function focusRow({ row }) {
    if (map) map.setView([row.lat, row.lng], 17)
  }

  onMount(() => {
    load()
    // Refresh every minute so a new 10-minute point shows up on its own.
    const t = setInterval(load, 60000)
    return () => clearInterval(t)
  })

  $effect(() => {
    if (mapEl && key) draw()
  })
</script>

<main>
  <h1>Worker location</h1>

  {#if !key}
    <div class="card">
      <label for="vk">Viewer key</label>
      <input id="vk" type="password" bind:value={keyInput} onkeydown={(e) => e.key === 'Enter' && signIn()} />
      <div class="row" style="margin-top: 12px">
        <button class="primary" onclick={signIn} disabled={!keyInput.trim()}>Open</button>
      </div>
      {#if error}<p class="err">{error}</p>{/if}
    </div>
  {:else}
    <div class="card">
      {#if latest}
        <p>
          Last seen <strong>{minutesAgo < 1 ? 'just now' : `${minutesAgo} min ago`}</strong>
          ({new Date(latest.time).toLocaleString()}), accuracy about {latest.accuracy} m.
          {#if minutesAgo > 25}<span class="err"> No update for over 20 minutes: sharing may be off or the phone is offline.</span>{/if}
        </p>
      {:else}
        <p class="muted">No locations yet. Ask the worker to tap "Start sharing location".</p>
      {/if}
      {#if error}<p class="err">{error}</p>{/if}
      <div class="row">
        <button onclick={load}>Refresh</button>
        {#if loadedAt}<span class="muted">Updated {loadedAt.toLocaleTimeString()}</span>{/if}
      </div>
    </div>

    <div class="card" style="padding: 0; overflow: hidden">
      <div bind:this={mapEl} style="height: 380px"></div>
    </div>

    <div class="card">
      <p class="muted">Last 7 days, newest first. Click a row to show it on the map.</p>
      <SvGrid
        responsive={true}
        data={rows}
        {columns}
        sortable
        pageable
        containerHeight={360}
        showRowSelection={false}
        onRowClick={focusRow}
      />
    </div>
  {/if}
</main>
