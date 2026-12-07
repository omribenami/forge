# Forge HUD (`web/`)

The holographic workshop display: Vite + three.js + vanilla TypeScript. `npm run build` writes the
site into `../src/forge/static/`, which FastAPI serves at `/`. Everything is bundled (fonts, wasm,
the hand-tracking model), so it runs offline on the LAN.

## Develop

```sh
npm ci
npm run mock          # fake Forge backend on :8485 (REST + /api/ws, simulated printer, camera, toolpath)
npm run dev           # Vite on :5173, proxies /api and /mock to the mock
FORGE_API=http://forge.local:8484 npm run dev   # or develop against a real server
```

Mock triggers: `POST /mock/attention`, `POST /mock/say {text}`, `POST /mock/notice {level,text}`,
`POST /mock/scenario {name: idle|printing}`. Viewer commands go through the real contract endpoint,
for example `curl -XPOST :8485/api/viewer/command -H 'content-type: application/json' -d '{"cmd":"explode","args":{"amount":1}}'`.
Flags: `node mock/server.mjs --port 8485 --scenario idle --speed 5`, `MOCK_TOKEN=…` to require auth.

## Build and verify

```sh
npm run build         # tsc --noEmit && vite build → ../src/forge/static (prebuild fetches the hand model, best effort)
npm run preview       # mock + the built files on :8485
npm run verify        # headless Chromium against the build: PC 1920×1080, tablet 1280×800, phone 412×915,
                      # projector 1280×720, kiosk, gestures; screenshots → $SHOTS (/tmp/claude-1000/forge-hud-shots)
```

`npx playwright install chromium` once if no browser is cached. `verify` uses the real GPU through
ANGLE/EGL; `VERIFY_GL=swiftshader` forces software GL. `ONLY=pc,projector` runs a subset.
`SKIP_HAND_MODEL=1` skips the model download (the HANDS button then reports it unavailable).

## URL parameters

| param | effect |
|---|---|
| `?display=pc\|tablet\|phone\|projector\|<name>` | name sent in the WS `hello`; picks the layout (auto-detected when absent) |
| `?kiosk=1` | hologram + captions + one status line, no chrome (wall tablet "show me" mode) |
| `?quality=auto\|ultra\|high\|medium\|low` | render preset; `auto` adapts to the frame rate |
| `?token=…` | API token, stored in localStorage and stripped from the URL |
| `?boot=0` | skip the boot sequence |

`display=projector` (e.g. an HY300-class Android projector in Fully Kiosk) is kiosk-only on pure
black with overscan-safe margins, big captions, slow idle rotation and slower camera moves, and is
pinned to the LOW preset (pixel ratio 1, no bloom post-pass, few particles, 30 fps cap).

## Controls

Mouse: drag rotate, right/shift-drag pan, wheel zoom, click a part to select, double-click to fly to
it. Touch: one finger rotate, pinch zoom, two fingers pan, double-tap focus. Keys: arrows rotate,
`+`/`-` zoom, `1`–`7` front/back/left/right/top/bottom/iso, `E` explode, `X` x-ray, `H` hologram,
`R` reset, Space auto-rotate, `[` `]` layer (Shift = 10), Tab cycle parts, Esc show all.
HANDS (webcam, opt-in): open palm rotates, pinch zooms, two open hands spread to explode.

The FOLLOW / LEAD / SOLO button in the top bar sets whether this display obeys remote
`viewer.command`s (follow), also mirrors its own moves to every display (lead), or ignores them (solo).

## Layout of the code

```
src/main.ts            wiring: link → store → viewer/HUD, boot
src/net/               api.ts (fetch + token), link.ts (WebSocket, hello, backoff)
src/commands.ts        viewer.command dispatch (ordered), lead broadcast
src/viewer/            viewer.ts (renderer, bloom, scan-in, state), model.ts (GLB parts, explode,
                       materials, dimensions), toolpath.ts (toolpath.bin, live mode), stage.ts
                       (projection table), materials.ts (hologram/x-ray/edge shaders), rig.ts
                       (camera), input.ts (mouse/touch/keys), callouts.ts, quality.ts
src/hud/               shell.ts (layouts), hud.ts (top bar, view bar, captions, toasts, kiosk line),
                       attention.ts (alert overlay + WebAudio), boot.ts, widgets.ts
src/panels/            parts, model (analysis/transform/slice), library, printer, job, camera
src/gestures.ts        MediaPipe hands (lazy chunk)
mock/                  server.mjs, geometry.mjs (GLB + toolpath generator), raster.mjs (fake camera)
```
