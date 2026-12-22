// Incremental MP4/MOV demux of the sample tables with mp4box.js. Never loads the whole file: feeds
// mp4box only the byte ranges it asks for (File.slice) until the moov box is parsed. On phone files
// moov is often at the end; mp4box returns the offset past mdat and we follow it.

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
  while (!ready && !error && offset < file.size && bytesRead < MAX_READ) {
    const end = Math.min(file.size, offset + CHUNK);
    const ab = await file.slice(offset, end).arrayBuffer();
    bytesRead += ab.byteLength;
    const buf = MP4BoxBuffer.fromArrayBuffer(ab, offset);
    const next = mp4.appendBuffer(buf, end >= file.size);
    if (ready) break;
    offset = typeof next === 'number' && next > offset ? next : end;
  }
  if (!ready) throw new Error(error ?? 'Could not find the movie header (moov) in this file.');
  const info = mp4.getInfo();
  const track = info.videoTracks[0];
  if (!track) throw new Error('No video track found.');
  if (info.isFragmented) throw new Error('Fragmented MP4: sample tables are in fragments.');
  const trak = mp4.getTrackById(track.id) as unknown as TrakWithSamples;
  const samples: SampleTiming[] = (trak.samples ?? []).map((s) => ({ cts: s.cts, dts: s.dts, duration: s.duration }));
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

/** tkhd matrix [a b u c d v x y w] in 16.16 fixed point → rotation in degrees. */
export function rotationFromMatrix(m: ArrayLike<number> | undefined): number {
  if (!m || m.length < 4) return 0;
  const a = m[0] / 65536;
  const b = m[1] / 65536;
  const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  return ((deg % 360) + 360) % 360;
}
