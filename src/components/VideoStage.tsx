// The video stage: shows the source element, a DPR-aware overlay canvas sized to the displayed video
// rectangle, pinch/wheel zoom and pan, draggable calibration handles with a magnifier loupe.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { FrameSource } from '../sources/FrameSource';
import type { CalibrationLine } from '../types';
import type { PaceLineGeometry } from '../render/paceLineGeometry';
import { drawCalibration, drawGhost, drawLoupe, drawPaceLine, drawProjectedLines, drawSeed, drawTracking, HANDLE_RADIUS, toScreen, toVideo, type PaceLineDraw, type TrackDraw, type ViewTransform } from '../render/ghostRig';
import { placeGhost, type GroundCamera, type Rect } from '../render/groundGhost';
import { followView, type Followed } from '../render/followView';
import type { LineEnd, Placing, ProjectedLine } from '../state/lines';

export interface StageOverlay {
  geometry: PaceLineGeometry | null;
  paceLines: PaceLineDraw[];
  /** Ghosts drawn through a solved moving camera at video time t (used when there is no fixed geometry). */
  ground: { camera: GroundCamera; t: number; runnerS: number | null } | null;
  /** Lines editable on this frame. Lines tapped on another view are passed with NaN ends (indices are kept). */
  calibration: CalibrationLine[];
  showCalibration: boolean;
  /** Placed lines projected onto this frame by the solved camera (not editable here). */
  projected?: ProjectedLine[];
  /** The line end the next tap places, or null. */
  placing: Placing | null;
  /** Where the coach tapped the runner, on that frame. */
  seedMark?: { x: number; y: number } | null;
  /** Tracking boxes and torso keyframes (M3), or null. */
  track?: TrackDraw | null;
  /** Next tap picks the runner to track. */
  seeding?: boolean;
  /** Keep these large in the picture (see followView); null or absent: the view the user chose. */
  follow?: Followed[] | null;
}

interface Props {
  source: FrameSource;
  overlay: StageOverlay;
  /** The overlay as it belongs on frame n. The stage draws picture and overlay together, for the frame that is
   *  really on screen; React state may be a frame or two behind during playback. */
  overlayAt: (frame: number) => StageOverlay;
  /** A handle is being dragged; `final` when it is let go. */
  onLineDrag: (line: number, end: LineEnd, p: { x: number; y: number }, final: boolean) => void;
  /** Tap while a line is being placed. */
  onPlace: (p: { x: number; y: number }) => void;
  onSeed?: (p: { x: number; y: number }) => void;
  /** Torso keyframe set by tap or drag at the current frame (keyframe edit mode). */
  onTorso?: (p: { x: number; y: number }) => void;
  /** The user zoomed or moved the picture themselves: following ends, from the view it had. */
  onOwnView?: () => void;
  children?: ReactNode;
}

type Drag =
  | { kind: 'handle'; line: number; end: 'near' | 'far'; pointerId: number }
  | { kind: 'place'; pointerId: number }
  | { kind: 'seed'; pointerId: number }
  | { kind: 'torso'; pointerId: number }
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; panX: number; panY: number }
  | null;

export function VideoStage({ source, overlay, overlayAt, onLineDrag, onPlace, onSeed, onTorso, onOwnView, children }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pictureRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<Drag>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; zoom: number; cx: number; cy: number; pan: { x: number; y: number } } | null>(null);
  const [loupeAt, setLoupeAt] = useState<{ x: number; y: number } | null>(null);
  /** The frame whose picture is on the canvas (sources that hand over their picture). */
  const drawnRef = useRef<{ source: FrameSource; frame: number } | null>(null);
  const overlayAtRef = useRef(overlayAt);
  overlayAtRef.current = overlayAt;

  // Mount the source element.
  useLayoutEffect(() => {
    const host = mediaRef.current;
    if (!host) return;
    const el = source.element;
    el.style.position = 'absolute';
    el.style.left = '0';
    el.style.top = '0';
    el.style.width = `${source.width}px`;
    el.style.height = `${source.height}px`;
    // The CSS reset caps <video> at 100% of its parent, which would shrink it a second time: the picture would
    // no longer match the overlay and taps would land in the wrong place.
    el.style.maxWidth = 'none';
    el.style.maxHeight = 'none';
    el.style.transformOrigin = '0 0';
    el.style.pointerEvents = 'none';
    el.setAttribute('aria-label', 'Clip');
    host.appendChild(el);
    return () => {
      if (el.parentElement === host) host.removeChild(el);
    };
  }, [source]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    const orient = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    window.addEventListener('orientationchange', orient);
    return () => {
      ro.disconnect();
      window.removeEventListener('orientationchange', orient);
    };
  }, []);

  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [source]);

  const view: ViewTransform = (() => {
    const k0 = size.w && size.h ? Math.min(size.w / source.width, size.h / source.height) : 1;
    const k = k0 * zoom;
    const tx0 = (size.w - source.width * k) / 2;
    const ty0 = (size.h - source.height * k) / 2;
    return { k, tx: tx0 + pan.x, ty: ty0 + pan.y };
  })();
  /** The view of the picture as last drawn: the followed one, or `view`. */
  const viewRef = useRef(view);
  const chosenRef = useRef(view);
  chosenRef.current = view;

  useLayoutEffect(() => {
    source.element.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.k})`;
  }, [source, view.k, view.tx, view.ty]);

  const draw = useCallback(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    const fit = (q: HTMLCanvasElement) => {
      if (q.width !== Math.round(w * dpr) || q.height !== Math.round(h * dpr)) {
        q.width = Math.round(w * dpr);
        q.height = Math.round(h * dpr);
      }
    };
    fit(c);
    const shot = source.grab?.() ?? null;
    // The view belongs to the frame shown, like everything drawn on it.
    const next = shot ? shot.frame : drawnRef.current?.source === source ? drawnRef.current.frame : source.currentFrame();
    const ov = overlayAtRef.current(next);
    const v = (ov.follow && followView(ov.follow, w, h, source.width, source.height)) || chosenRef.current;
    viewRef.current = v;
    source.element.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.k})`;
    const pic = pictureRef.current;
    if (pic && shot) {
      fit(pic);
      const g = pic.getContext('2d')!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = '#000';
      g.fillRect(0, 0, w, h);
      g.drawImage(shot.image, v.tx, v.ty, source.width * v.k, source.height * v.k);
    }
    // No picture to be had right now (mid-seek): the old one stays, and so does what belongs on it.
    if (shot) drawnRef.current = { source, frame: shot.frame };
    const shownFrame = drawnRef.current?.source === source ? drawnRef.current.frame : source.currentFrame();
    shot?.close();
    c.dataset.frame = String(shownFrame);
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (ov.projected?.length) drawProjectedLines(ctx, v, ov.projected);
    // Nothing is drawn outside the picture. The part of the video that is on screen (zoomed in, that is less than the whole frame).
    const a = toVideo(v, { x: 0, y: 0 });
    const b = toVideo(v, { x: w, y: h });
    const shown: Rect = { x0: Math.max(0, a.x), y0: Math.max(0, a.y), x1: Math.min(source.width, b.x), y1: Math.min(source.height, b.y) };
    const p0 = toScreen(v, { x: shown.x0, y: shown.y0 });
    const p1 = toScreen(v, { x: shown.x1, y: shown.y1 });
    ctx.save();
    ctx.beginPath();
    ctx.rect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    ctx.clip();
    if (ov.geometry) for (const p of ov.paceLines) {
      const at = ov.geometry.at(p.distanceM);
      const next = ov.geometry.at(p.distanceM + 1);
      drawPaceLine(ctx, v, { ...at, forward: { x: next.base.x - at.base.x, y: next.base.y - at.base.y } }, p);
    }
    else if (ov.ground && ov.paceLines.length) {
      for (const p of ov.paceLines) {
        drawGhost(ctx, v, placeGhost(ov.ground.camera, p.distanceM, ov.ground.t, p.heightM, shown, ov.ground.runnerS, 22 / v.k), p);
      }
    }
    ctx.restore();
    if (ov.track) drawTracking(ctx, v, ov.track);
    if (ov.seedMark) drawSeed(ctx, v, ov.seedMark);
    if (ov.showCalibration) drawCalibration(ctx, v, ov.calibration, ov.placing?.line ?? null, ov.placing?.end === 'far' ? loupeRef.current : null);
    if (loupeRef.current) drawLoupe(ctx, source.element, v, loupeRef.current);
  }, [source]);
  const loupeRef = useRef(loupeAt);
  loupeRef.current = loupeAt;

  // Redraw on every presented frame and whenever inputs change. While playing, a redraw in between gets the same picture
  // again (grab), never the next one ahead of its turn.
  useEffect(() => source.onFrame(draw), [source, draw]);
  useEffect(() => {
    const id = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(id);
  });

  // ---------------- Pointer interaction ----------------

  /** Takes over from a followed view: zoom and pan become what is on screen now. */
  const takeOver = () => {
    const v = viewRef.current;
    const k0 = Math.min(size.w / source.width, size.h / source.height);
    const own = { zoom: v.k / k0, pan: { x: v.tx - (size.w - source.width * v.k) / 2, y: v.ty - (size.h - source.height * v.k) / 2 } };
    if (!overlayAtRef.current(Number(canvasRef.current?.dataset.frame)).follow) return { zoom, pan };
    setZoom(own.zoom);
    setPan(own.pan);
    onOwnView?.();
    return own;
  };

  const local = (e: React.PointerEvent | WheelEvent) => {
    const r = wrapRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const hitHandle = (p: { x: number; y: number }) => {
    if (!overlay.showCalibration) return null;
    let best: { line: number; end: 'near' | 'far'; d: number } | null = null;
    overlay.calibration.forEach((l, i) => {
      if (!Number.isFinite(l.near.x)) return;
      for (const end of ['near', 'far'] as const) {
        if (!Number.isFinite(l[end].x)) continue;
        const s = toScreen(view, l[end]);
        const d = Math.hypot(s.x - p.x, s.y - p.y);
        if (d <= HANDLE_RADIUS + 12 && (!best || d < best.d)) best = { line: i, end, d };
      }
    });
    return best as { line: number; end: 'near' | 'far'; d: number } | null;
  };

  const clampVideo = (p: { x: number; y: number }) => ({ x: Math.max(0, Math.min(source.width, p.x)), y: Math.max(0, Math.min(source.height, p.y)) });

  const onPointerDown = (e: React.PointerEvent) => {
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    (e.target as Element).setPointerCapture?.(e.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const own = takeOver();
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), zoom: own.zoom, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, pan: { ...own.pan } };
      drag.current = null;
      setLoupeAt(null);
      return;
    }
    if (overlay.placing !== null) {
      drag.current = { kind: 'place', pointerId: e.pointerId };
      setLoupeAt(clampVideo(toVideo(view, p)));
      return;
    }
    if (overlay.seeding) {
      drag.current = { kind: 'seed', pointerId: e.pointerId };
      setLoupeAt(clampVideo(toVideo(view, p)));
      return;
    }
    if (overlay.track?.editable) {
      drag.current = { kind: 'torso', pointerId: e.pointerId };
      setLoupeAt(clampVideo(toVideo(view, p)));
      return;
    }
    const h = hitHandle(p);
    if (h) {
      drag.current = { kind: 'handle', line: h.line, end: h.end, pointerId: e.pointerId };
      setLoupeAt(overlay.calibration[h.line][h.end]);
      return;
    }
    if (zoom > 1) drag.current = { kind: 'pan', pointerId: e.pointerId, startX: p.x, startY: p.y, panX: pan.x, panY: pan.y };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    if (pinch.current && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const z = Math.max(1, Math.min(8, (pinch.current.zoom * d) / pinch.current.d));
      zoomAround(z, pinch.current.cx, pinch.current.cy, pinch.current.zoom, pinch.current.pan);
      return;
    }
    const dr = drag.current;
    if (!dr || dr.pointerId !== e.pointerId) return;
    if (dr.kind === 'pan') setPan({ x: dr.panX + p.x - dr.startX, y: dr.panY + p.y - dr.startY });
    else if (dr.kind === 'place' || dr.kind === 'seed' || dr.kind === 'torso') setLoupeAt(clampVideo(toVideo(view, p)));
    else if (dr.kind === 'handle') {
      const v = clampVideo(toVideo(view, p));
      onLineDrag(dr.line, dr.end, v, false);
      setLoupeAt(v);
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const dr = drag.current;
    if (dr && dr.pointerId === e.pointerId) {
      if (dr.kind === 'place' && overlay.placing !== null) {
        onPlace(clampVideo(toVideo(view, local(e))));
      } else if (dr.kind === 'handle') {
        // The last drag position, not the release point: a plain tap on a handle must not move it.
        const at = overlay.calibration[dr.line]?.[dr.end];
        if (at) onLineDrag(dr.line, dr.end, at, true);
      } else if (dr.kind === 'seed') onSeed?.(clampVideo(toVideo(view, local(e))));
      else if (dr.kind === 'torso') onTorso?.(clampVideo(toVideo(view, local(e))));
      drag.current = null;
      setLoupeAt(null);
    }
  };

  const zoomAround = (z: number, cx: number, cy: number, z0: number, pan0: { x: number; y: number }) => {
    // Keep the video point under (cx, cy) fixed while zooming from z0 to z.
    const k0 = Math.min(size.w / source.width, size.h / source.height);
    const base = (zz: number) => ({ tx: (size.w - source.width * k0 * zz) / 2, ty: (size.h - source.height * k0 * zz) / 2 });
    const b0 = base(z0);
    const vx = (cx - b0.tx - pan0.x) / (k0 * z0);
    const vy = (cy - b0.ty - pan0.y) / (k0 * z0);
    const b1 = base(z);
    const nx = cx - b1.tx - vx * k0 * z;
    const ny = cy - b1.ty - vy * k0 * z;
    setZoom(z);
    setPan(z === 1 ? { x: 0, y: 0 } : { x: nx, y: ny });
  };

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = local(e);
      const own = takeOver();
      zoomAround(Math.max(1, Math.min(8, own.zoom * Math.exp(-e.deltaY * 0.0015))), p.x, p.y, own.zoom, own.pan);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  return (
    <div
      ref={wrapRef}
      className="absolute inset-0 touch-none select-none overflow-hidden"
      style={{ cursor: overlay.placing !== null || overlay.seeding || overlay.track?.editable ? 'crosshair' : zoom > 1 ? 'grab' : 'default' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      data-testid="stage"
    >
      <div ref={mediaRef} className="absolute inset-0" />
      <canvas ref={pictureRef} className="pointer-events-none absolute inset-0 h-full w-full" hidden={!source.grab} data-testid="picture" />
      <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" data-testid="overlay" />
      {overlay.follow?.length ? (
        <button
          className="micro absolute bottom-2 left-2 z-10 min-h-11 rounded bg-black/70 px-3 !text-ink"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
            onOwnView?.();
          }}
          data-testid="whole-picture"
        >
          Whole picture
        </button>
      ) : zoom > 1 && (
        <button
          className="micro absolute bottom-2 left-2 z-10 min-h-9 rounded bg-black/70 px-2 !text-ink"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          }}
        >
          {zoom.toFixed(1)}× · reset
        </button>
      )}
      {children}
    </div>
  );
}
