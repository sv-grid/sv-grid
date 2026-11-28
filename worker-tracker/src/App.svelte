<script>
  import { Capacitor } from '@capacitor/core'
  import Worker from './Worker.svelte'
  import Viewer from './Viewer.svelte'

  // The installed Android app is the worker's tracker. The same build opened
  // in a browser (served by server/server.js) is the viewer.
  const isPhoneApp = Capacitor.isNativePlatform()
</script>

{#if isPhoneApp}
  <Worker />
{:else}
  <Viewer />
{/if}
