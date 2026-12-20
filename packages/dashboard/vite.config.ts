import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Built into dist/ and served by the daemon (P2.6 staticDir) under a strict CSP:
// no inline scripts, no inline styles, same-origin API and WebSocket only.
export default defineConfig({
  plugins: [svelte(), tailwindcss()],
  // Monaco's package exports only its .js files; the editor's CSS and workers are reached through this alias (see src/monaco.ts).
  resolve: { alias: [{ find: /^monaco-esm\//, replacement: fileURLToPath(new URL('../../node_modules/monaco-editor/esm/vs/', import.meta.url)) }] },
  // The code editor's chunks are large (about 4 MB, read from this computer), and they load only when Files opens a file.
  build: { outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 3000 },
});
