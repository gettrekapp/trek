import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
// Dev server only: plugins' dev pages at /__plugin-dev/<id>/…, and their sprites regenerated on save
import { devPages } from './scripts/vite-plugin-dev-pages.mjs'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react(), devPages({ root: __dirname })]
  }
})
