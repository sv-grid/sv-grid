import { defineConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'

export default defineConfig({
  plugins: [svelte()],
  // Relative asset paths so the same build works inside the Android WebView
  // and when the Node server serves it.
  base: './',
})
