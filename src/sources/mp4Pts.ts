// Incremental MP4/MOV demux of the sample tables with mp4box.js. Never loads the whole file: feeds
// mp4box only the byte ranges it asks for (File.slice) until the moov box is parsed. On phone files
// moov is often at the end; mp4box returns the offset past mdat and we follow it.
//
// Fragmented files (screen recorders, downloaders, some editors) keep the frame times in a `moof` box before
// each piece of media instead. Those are read here directly: box headers are walked, only moof is loaded.

import { createFile, MP4BoxBuffer } from 'mp4box';
import { buildPtsTable, type EditListEntry, type SampleTiming } from '../engine/timing';

export interface Mp4TimingInfo {
  pts: number[];
  rotationDeg: number;
  codec: string;
  width: number;
  height: number;
  /** Bytes read from the file to find moov (for diagnostics). */
  bytesRead: number;
}

const CHUNK = 1024 * 1024;
/** Safety cap: give up after reading this much without finding moov (e.g. not an MP4). */
const MAX_READ = 64 * 1024 * 1024;

interface TrakWithSamples {
  samples?: { cts: number; dts: number; duration: number }[];
}

interface MoovWithTrex {
  moov?: { mvex?: { trexs?: { track_id: number; default_sample_duration: number }[] } };
}

export async function readMp4Timing(file: File): Promise<Mp4TimingInfo> {
  const mp4 = createFile();
  let ready = false;
  let error: string | null = null;
  mp4.onReady = () => {
    ready = true;
  };
  mp4.onError = (_mod: string, msg: string) => {
    error = msg;
  };
  let offset = 0;
  let bytesRead = 0;
  // mp4box gets nothing after the movie header, so it never tries to interpret fragments itself.
  const stop = await endOfMoov(file);
  while (!ready && !error && offset < stop && bytesRead < MAX_READ) {
    const end = Math.min(stop, offset + CHUNK);
    const ab = await file.slice(offset, end).arrayBuffer();
    bytesRead += ab.byteLength;
    const buf = MP4BoxBuffer.fromArrayBuffer(ab, offset);
    const next = mp4.appendBuffer(buf, end >= stop);
    if (ready) break;
    offset = typeof next === 'number' && next > offset ? next : end;
  }
  if (!ready) throw new Error(error ?? 'Could not find the movie header (moov) in this file.');
  const info = mp4.getInfo();
  const track = info.videoTracks[0];
  if (!track) throw new Error('No video track found.');
  const trak = mp4.getTrackById(track.id) as unknown as TrakWithSamples;
  const samples: SampleTiming[] = (trak.samples ?? []).map((s) => ({ cts: s.cts, dts: s.dts, duration: s.duration }));
  if (info.isFragmented) {
    const trex = (mp4 as unknown as MoovWithTrex).moov?.mvex?.trexs?.find((t) => t.track_id === track.id);
    const last = samples[samples.length - 1];
    const frag = await readFragments(file, track.id, trex?.default_sample_duration ?? 0, last ? last.dts + last.duration : 0);
    samples.push(...frag.samples);
    bytesRead += frag.bytesRead;
  }
  if (samples.length < 2) throw new Error('Video track has no sample table.');
  const edits = (track.edits ?? []) as unknown as EditListEntry[];
  const pts = buildPtsTable(samples, track.timescale, edits, info.timescale);
  return {
    pts,
    rotationDeg: rotationFromMatrix(track.matrix as unknown as ArrayLike<number>),
    codec: track.codec,
    width: track.video?.width ?? track.track_width,
    height: track.video?.height ?? track.track_height,
    bytesRead,
  };
}

/** Longest box header (64-bit size). */
const HEADER = 16;

/** Where the movie header ends, from the top-level box headers; the file size if it is not found. */
async function endOfMoov(file: File): Promise<number> {
  for (let pos = 0; pos + 8 <= file.size; ) {
    const h = boxAt(new DataView(await file.slice(pos, pos + HEADER).arrayBuffer()), 0, file.size - pos);
    if (!h) break;
    pos += h.size;
    if (h.type === 'moov') return Math.min(pos, file.size);
  }
  return file.size;
}

/** Are the frame times in fragments (the first moof comes before the first mdat)? Reads box headers only. */
export async function isFragmentedMp4(file: File): Promise<boolean> {
  for (let pos = 0; pos + 8 <= file.size; ) {
    const h = boxAt(new DataView(await file.slice(pos, pos + HEADER).arrayBuffer()), 0, file.size - pos);
    if (!h || h.type === 'mdat') return false;
    if (h.type === 'moof') return true;
    pos += h.size;
  }
  return false;
}

/** Frame timing from every movie fragment, in file order. Media data is skipped, never read. */
async function readFragments(file: File, trackId: number, defaultDuration: number, startDts: number): Promise<{ samples: SampleTiming[]; bytesRead: number }> {
  const samples: SampleTiming[] = [];
  let bytesRead = 0;
  const read = async (from: number, to: number) => {
    const b = new DataView(await file.slice(from, Math.min(file.size, to)).arrayBuffer());
    bytesRead += b.byteLength;
    return b;
  };
  let dts = startDts;
  let pos = 0;
  while (pos + 8 <= file.size) {
    let v = await read(pos, pos + HEADER);
    const h = boxAt(v, 0, file.size - pos);
    if (!h) break; // cut off or damaged: keep what was readable
    if (h.type === 'moof') {
      if (pos + h.size > file.size) break;
      v = await read(pos, pos + h.size);
      dts = parseMoof(v, h.header, h.size, trackId, defaultDuration, dts, samples);
    }
    pos += h.size;
  }
  return { samples, bytesRead };
}

function boxAt(v: DataView, at: number, room: number): { type: string; size: number; header: number } | null {
  if (at + 8 > v.byteLength) return null;
  let size = v.getUint32(at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > v.byteLength) return null;
    size = Number(v.getBigUint64(at + 8));
    header = 16;
  } else if (size === 0) size = room; // to the end of the file
  if (size < header) return null;
  return { type: String.fromCharCode(v.getUint8(at + 4), v.getUint8(at + 5), v.getUint8(at + 6), v.getUint8(at + 7)), size, header };
}

function* children(v: DataView, from: number, to: number) {
  let at = from;
  while (at + 8 <= to) {
    const b = boxAt(v, at, to - at);
    if (!b || at + b.size > to) return;
    yield { type: b.type, start: at + b.header, end: at + b.size };
    at += b.size;
  }
}

/** Append one fragment's samples (ISO 14496-12: tfhd, tfdt, trun). Returns the decode time after it. */
function parseMoof(v: DataView, from: number, to: number, trackId: number, trexDuration: number, startDts: number, out: SampleTiming[]): number {
  let dts = startDts;
  for (const traf of children(v, from, to)) {
    if (traf.type !== 'traf') continue;
    let mine = false;
    let duration = trexDuration;
    for (const b of children(v, traf.start, traf.end)) {
      const flags = v.getUint32(b.start) & 0xffffff;
      const version = v.getUint8(b.start);
      if (b.type === 'tfhd') {
        mine = v.getUint32(b.start + 4) === trackId;
        if (flags & 0x8) duration = v.getUint32(b.start + 8 + (flags & 0x1 ? 8 : 0) + (flags & 0x2 ? 4 : 0));
      } else if (!mine) {
        continue;
      } else if (b.type === 'tfdt') {
        dts = version === 1 ? Number(v.getBigUint64(b.start + 4)) : v.getUint32(b.start + 4);
      } else if (b.type === 'trun') {
        const n = v.getUint32(b.start + 4);
        let p = b.start + 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
        const step = 4 * ([0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length);
        const offsetAt = 4 * ([0x100, 0x200, 0x400].filter((f) => flags & f).length);
        if (p + n * step > b.end) throw new Error('Damaged movie fragment.');
        for (let i = 0; i < n; i++, p += step) {
          const d = flags & 0x100 ? v.getUint32(p) : duration;
          const offset = flags & 0x800 ? (version === 0 ? v.getUint32(p + offsetAt) : v.getInt32(p + offsetAt)) : 0;
          out.push({ cts: dts + offset, dts, duration: d });
          dts += d;
        }
      }
    }
  }
  return dts;
}

/** tkhd matrix [a b u c d v x y w] in 16.16 fixed point → rotation in degrees. */
export function rotationFromMatrix(m: ArrayLike<number> | undefined): number {
  if (!m || m.length < 4) return 0;
  const a = m[0] / 65536;
  const b = m[1] / 65536;
  const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  return ((deg % 360) + 360) % 360;
}
