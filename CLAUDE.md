# GhostLane: working notes for Claude Code

The source of truth is `BRIEF.md`. This file records architecture, the invariants that must
never break, design tokens, commands, and every place where the implementation deliberately
differs from the brief, with the reason.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server |
| `npm test` | Vitest engine tests (`tests/engine`) |
| `npm run build` | `tsc -b` (strict) + Vite production build. Must be zero errors. |
| `npm run test:e2e` | Playwright smoke tests (desktop + Pixel 7 viewports) against `npm run preview`. Run `npm run build` first. First-time setup: `npx playwright install chromium`. |

## Architecture

```
src/
  types/        domain types (Athlete, Run, PersonalRecord, EventKey, drafts)
  engine/       pure TS, no DOM, sport-agnostic, fully unit-tested
    numeric.ts    shared helpers: bisection, interpolation, LM solver, median
    timing.ts     PTS table (+ edit list), VFR, slow-mo, uncertainty, decimals, sub-frame crossing
    kinematics.ts PCHIP, monotone enforcement, 100 Hz resample, Savitzky–Golay, splits, stats
    sprintModel.ts mono-exponential (+ fatigue, flying) models, LM fit, target solver, PR time-scaling
    cameraModel.ts pan-camera model, LM solver, s↔screen projection, 1D projective map, runner-relative fallback
    motion.ts     background pan estimation (block matching → angles → robust median)
    ghost.ts      ghost sampling incl. pre-start/post-finish behaviour, distance and time gaps
  sources/      FrameSource interface; mp4Pts (incremental mp4box read); VideoFileSource (PTS table, rVFC
                offset check, observed-timing fallback); syntheticScene (pure geometry + ground truth);
                SyntheticSource (canvas renderer, virtual clock). Demo fingerprints carry DEMO_SCENE_VERSION.
  storage/      IndexedDB via idb: schema v1, migrations hook, delete-athlete cascade, demo cleanup
  render/       paceLineGeometry (pure: calibration lines → pace-line screen geometry); ghostRig (canvas:
                pace line, calibration handles, loupe)
  state/        analysis (pure: marks → time, ±, model curve, splits, PR comparison, Run record);
                demo (seed squad + PRs, demo drafts); useSquad (IndexedDB-backed squad hook)
  components/   UI: VideoStage (zoom/pan/handles/loupe), Transport, AnalysePanel, GhostPanel, ResultsPanel,
                SquadDialog, FilmingGuide, ui primitives. App.tsx orchestrates session state + keyboard.
tests/engine/   Vitest; tests/e2e/ Playwright; tests/fixtures/ user-supplied footage (M3)
```

## Invariants (from brief §2–§3; never break these)

1. **Local and private.** No backend, accounts, analytics or runtime network requests. Videos never leave
   the device. "Delete athlete and all their data" must cascade to runs, PRs and drafts.
2. **Records are camera-agnostic.** A run is `curve: {t, d, v}[]` at 100 Hz plus metadata. Never store
   pixels or screen coordinates in a Run or PR. (Per-clip calibration taps live in the *draft*, keyed by
   video fingerprint, never in a record.)
3. **Honest timing.** Every time shows ± uncertainty. Decimals are limited by the uncertainty
   (`formatTimeWithUncertainty`). Anything derived from a model or estimate is labelled `est.` /
   `model est.` with a confidence level.
4. **CV proposes, coach decides.** Every automatic suggestion is editable; the whole app works with no tracking.
5. **Frame times are PTS, never `index / fps`.** Edit list applied. Step to frame n by seeking to
   `(PTS[n] + PTS[n+1]) / 2`. Never load a whole video into memory: mp4box gets `File.slice()` ranges
   it asks for.
6. **Real time = video time ÷ slowMoFactor.** Per-mark uncertainty = 1 frame at the true capture rate.
7. **Engine has no DOM access** and does not assume running (only the gait rig may).

## Timing conventions

- `t = 0`: first visible movement (blocks/standing, UI says "timed from first movement") or torso
  crossing the fly line (flying). Finish: torso crossing.
- Total-time uncertainty = RSS of the start and finish mark uncertainties: `√(σs² + σf²)`, each σ = one
  capture-frame interval. Displayed decimals = the decimal place of the uncertainty's first significant
  digit, max 3 (e.g. ±0.047 → `10.47 ±0.05`).

## Camera model conventions (engine/cameraModel.ts)

- Camera at a fixed point, rotation only. `dir = ±1` is the direction the track distance increases in
  screen x (+1 = L→R).
- Bearing from the lane perpendicular: `φ = θ(t) + atan((x − cx)/f)`, `θ(t) = θ0 + k·pan(t)`.
- Along-track: `s = s0 + dir·L·tan φ` (brief form, dir added for R→L).
- **Pixel height uses optical-axis depth, not range** (see Deviations): `z = L·cos(φ − θ)/cos φ`,
  `hPx = f·H·postureFactor / z`.

## Known modelling gaps (to handle in M3)

- **Camera tilt moves screen x.** The brief's model is yaw-only. A camera tilted down by p sees a point at
  height Z with `x = cx + f·xc / (zc·cos p + (h_cam − Z)·sin p)`: about 0.5% at the frame edge for a camera
  4 m up tilted 4°. M3 projection should include the estimated `pitch(t)` (and a camera-height estimate).
- **Runner-relative fallback on a following pan** under-measures distance (runner stays centred); the anchor
  rescale then carries the result. Confidence must be low in that case.

## Design tokens

| Token | Value |
|---|---|
| bg | `#080A0F` |
| panel / border | `#11151E` / `#1E2534` |
| text / muted | `#F3F6FC` / `#8B95A9` (uppercase tracked micro-labels) |
| ghost 1 / 2 / 3 | `#00E5FF` / `#FFB800` / `#B388FF` |
| ahead / behind | `#00E676` / `#FF3B5C` |

Fonts: system-ui for UI; every number uses `.num` (ui-monospace / JetBrains Mono, `tabular-nums`).
Tokens live in `src/index.css` (`@theme`). Min tap target 44 px.

## Deviations from the brief (all reported to the user)

1. **Pixel height and foot line use optical-axis depth `z`, not range `r`.** A pinhole camera images a
   vertical object of height H at `f·H/z`. Using `r = L/cos φ` under-sizes anything off the optical
   axis by `cos(φ − θ)`: up to ~16% at the edge of a 67° lens. Affects the soft height constraint
   (§4.4), ghost size, and the foot-line `b·(1/z)` term (§6).
2. **Pan sign.** The brief's `Δθ = atan((x2−cx)/f) − atan((x1−cx)/f)` is the *image* motion angle; the
   camera pan is its negative. `motion.ts` returns camera pan (positive = camera turns towards +x).
3. **Uncertainty combination** is root-sum-square, not a linear sum (start and finish quantisation
   errors are independent). The brief's example "10.47 ±0.03" corresponds to a single mark; two marks
   at 30 fps give ±0.05.
4. **M2 calibration lines are two-handle segments** (tap, then drag the far end along the painted line)
   so the pace line can be drawn perspective-angled across the lane. One tap still works; the segment
   defaults to vertical.
5. **Toolchain versions** are current releases: TypeScript 7, Vite 8, Vitest 5, Tailwind 4, React 18.
6. **Whole-frame PTS offsets** cannot be detected from presented timestamps alone; the rVFC check is
   anchored on frame 0 (VideoFileSource steps to frame 1 and back to 0 after load).
7. **NEW PR within uncertainty:** the banner still appears (coach decides) but says when the improvement
   is smaller than the combined uncertainty of the two times.
8. **Gap signs:** both gaps follow the brief's definitions, so both are negative when the runner is ahead
   (F1-style deltas). The brief's radar example "+1.85 m (−0.21 s)" mixes signs and contradicts them.
9. **Clip setup asks Tripod / Panning** (M2 needs it to know whether calibration lines stay put). M3
   will detect it from the pan estimate.

## Testing notes

- Engine + analysis + mp4 parsing: `tests/engine/*.test.ts` (Vitest, Node). `mp4Pts.test.ts` builds a
  phone-shaped MP4 by hand (moov at end, VFR, ctts, elst) because there is no ffmpeg here.
- Playwright Chromium has no H.264 decoder, so e2e tests use the synthetic demo only. Real-file decoding
  must be checked on real devices.
- `.claude/launch.json` runs the dev server on port 5199 for the in-app browser.
