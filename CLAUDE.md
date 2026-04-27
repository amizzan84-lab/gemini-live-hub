# Gemini Live Hub

Real-time voice agent demo. Browser captures mic audio, streams it to the Gemini Live API over WebSocket via `@google/genai`, and plays back synthesized audio + renders a live transcript with running cost analytics.

## Commands

```bash
npm run dev      # tsx server.ts — Express + Vite middleware on :3000
npm run build    # vite build → dist/
npm run start    # tsx server.ts (NODE_ENV=production serves dist/)
npm run lint     # tsc --noEmit (no ESLint configured)
npm run clean    # rm -rf dist
```

`GEMINI_API_KEY` must be in the env (or `.env.local`). See `.env.example`.

## Architecture

**Browser talks directly to Gemini.** The Express server (`server.ts`) only serves the SPA via Vite middleware and exposes `/api/health`. There is no server-side proxy for Live traffic — `src/App.tsx` opens the WebSocket session itself with `ai.live.connect(...)`. Don't introduce a proxy unless explicitly asked.

**Audio pipeline (mic → Gemini):**
1. `getUserMedia({ audio: true })` → `MediaStreamSource`
2. `AudioWorkletNode` running `public/pcm-processor.js` converts each Float32 frame → Int16 PCM mono
3. `App.tsx` buffers worklet output until ≥4096 samples (~170ms at 24kHz), base64-encodes, sends via `session.sendRealtimeInput({ audio: { data, mimeType: "audio/pcm;rate=24000" } })`

**Audio pipeline (Gemini → speaker):**
1. `serverContent.modelTurn.parts[].inlineData.data` arrives base64-encoded Int16 PCM
2. Decoded to `Int16Array`, pushed onto `audioQueueRef`
3. `processAudioQueue` converts Int16→Float32, builds an `AudioBuffer`, plays sequentially via `BufferSourceNode`
4. `serverContent.interrupted === true` flushes the queue (barge-in handling)

**Sample rate is 24000 Hz everywhere.** Three places must match if you change it:
- `new AudioContext({ sampleRate: 24000 })` in `App.tsx`
- `mimeType: "audio/pcm;rate=24000"` in the realtime input payload
- The `/24000` divisors in cost-tracking math (`inputAudioDuration`, `outputAudioDuration`)
The worklet itself is sample-rate-agnostic — it uses whatever the parent `AudioContext` provides.

## Live API config (in `src/App.tsx`)

- Model: `gemini-3.1-flash-live-preview`
- Voice: `Aoede` (prebuilt)
- `responseModalities: [Modality.AUDIO]`
- `inputAudioTranscription: {}` and `outputAudioTranscription: {}` — both required for the live transcript UI; the system prompt also explicitly demands text transcripts.

The `handleLiveMessage` callback handles these message shapes: `modelTurn` (audio + text), `serverContent.inputTranscription` (user STT), `serverContent.outputTranscription` (model STT), and `clientContent.turns` for echoed user text. There is also a deduplication heuristic in `addTranscriptMessage` (`App.tsx:74-111`) that merges cumulative partial transcriptions from the same role within a 10-second window — be careful when changing it, partials from the Live API are sometimes prefix-overlapping and sometimes appended.

## Cost tracking

`PRICING` constants at the top of `App.tsx` (input $0.005/min, output $0.018/min — `gemini-3.1-flash-live-preview` rates). Durations are computed from PCM sample counts (`samples / 24000`), not wall clock. Final summary panel (`isSummarizing`) shows duration / turns / cost on session stop.

## File map

| Path | Purpose |
| --- | --- |
| `src/App.tsx` | Single-file UI + entire Live session lifecycle, audio buffering, cost calc, transcript dedup |
| `src/main.tsx` | React 19 root mount (`StrictMode`) |
| `src/index.css` | Tailwind v4 `@import` + Inter / JetBrains Mono fonts via `@theme` |
| `public/pcm-processor.js` | AudioWorklet: Float32 → Int16 PCM mono |
| `server.ts` | Express + Vite SSR middleware, `/api/health`, serves `dist/` in prod |
| `vite.config.ts` | React + Tailwind plugins, `@/*` alias to repo root, `process.env.GEMINI_API_KEY` injected via `define` so the browser bundle can read it |
| `index.html` | Single root, loads `/src/main.tsx` |

## Gotchas

- **`process.env.GEMINI_API_KEY` in `App.tsx` is replaced at build time** by Vite's `define`. It is not read at runtime in the browser. Rotating the key requires a server restart in dev.
- **HMR can be disabled** via `DISABLE_HMR=true` (vite.config.ts) — used by AI Studio to prevent flicker during agent edits. Don't remove this guard.
- **`@vitejs/plugin-react` is in `dependencies`, not `devDependencies`** — leave it there; `tsx server.ts` imports `vite` at runtime in dev mode.
- **The `motion` package is the rebrand of framer-motion.** Imports use `motion/react`, not `framer-motion`.
- **Lint = `tsc --noEmit`.** No ESLint, no Prettier. `tsconfig.json` sets `noEmit: true`, `jsx: react-jsx`, `moduleResolution: bundler`.
- **Tailwind v4** is configured via `@import "tailwindcss"` and `@theme` in `src/index.css` — there is no `tailwind.config.js`. Custom font tokens (`--font-sans`, `--font-mono`) live in the `@theme` block.
- The unused `SummaryItem` component at the bottom of `App.tsx` (line 617) is dead code — safe to delete if touching that file.

## Conventions

- The whole UI lives in `App.tsx` for now; if it grows, prefer extracting hooks (`useGeminiLiveSession`, `useAudioPipeline`) before splitting components.
- Logging goes through `addLog` (last 5 entries shown in the status panel). Use it for user-visible events; `console.debug` / `console.error` for developer-only output.
- Don't add server-side state or a database without discussing first — the project is intentionally browser-direct and stateless.
