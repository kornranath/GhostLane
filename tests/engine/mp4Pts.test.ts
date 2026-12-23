// readMp4Timing against a hand-built MP4 shaped like a phone clip: mdat BEFORE moov (moov at the end),
// variable frame durations, B-frame composition offsets (ctts) and an edit list (elst).

import { describe, expect, it } from 'vitest';
import { readMp4Timing } from '../../src/sources/mp4Pts';

const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const u8 = (...v: number[]) => new Uint8Array(v);
const u16 = (v: number) => u8((v >>> 8) & 255, v & 255);
const u32 = (v: number) => u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const i32 = (v: number) => u32(v >>> 0);
const zeros = (n: number) => new Uint8Array(n);
const box = (type: string, ...payload: Uint8Array[]) => {
  const body = cat(...payload);
  return cat(u32(8 + body.length), enc.encode(type), body);
};
const full = (type: string, version: number, flags: number, ...payload: Uint8Array[]) => box(type, u8(version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255), ...payload);
const matrix = cat(u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000));

interface Clip {
  bytes: Uint8Array;
  expectedPts: number[];
  mdatBytes: number;
}

/** @param fragmented  put the frame times in movie fragments (moof), with an audio track in between */
function buildClip(fragmented = false): Clip {
  const TS = 90000;
  // ~30 fps VFR durations (in 90 kHz ticks); one long frame (a phone stutter).
  const durs = [3000, 3000, 3300, 2700, 6000, 3000, 3000, 2400, 3600, 3000, 3000, 3000];
  // B-frame style composition offsets: I P B B pattern, two frames of delay.
  const ctts = durs.map((_, i) => [6000, 12000, 3000, 3000][i % 4]);
  const n = durs.length;
  const sampleSize = 1000;
  const mdatPayload = 3 * 1024 * 1024; // bigger than one 1 MB read chunk: must be skipped, not read
  const elstMediaTime = 6000; // removes the 2-frame composition delay

  // Expected presentation times.
  let dts = 0;
  const cts: number[] = [];
  durs.forEach((d, i) => {
    cts.push(dts + ctts[i]);
    dts += d;
  });
  const expectedPts = cts.map((c) => (c - elstMediaTime) / TS).sort((a, b) => a - b);

  const ftyp = box('ftyp', enc.encode('isom'), u32(512), enc.encode('isomiso2avc1mp41'));
  const mdat = box('mdat', zeros(mdatPayload));
  const chunkOffset = ftyp.length + 8;

  const avcC = box('avcC', u8(1, 0x42, 0, 0x1e, 0xff, 0xe1), u16(4), u8(0x67, 0x42, 0x00, 0x1e), u8(1), u16(2), u8(0x68, 0xce));
  const avc1 = box('avc1', zeros(6), u16(1), u16(0), u16(0), zeros(12), u16(640), u16(360), u32(0x00480000), u32(0x00480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), avcC);
  const stbl = fragmented ? box('stbl', full('stsd', 0, 0, u32(1), avc1), full('stts', 0, 0, u32(0)), full('stsc', 0, 0, u32(0)), full('stsz', 0, 0, u32(0), u32(0)), full('stco', 0, 0, u32(0))) : box(
    'stbl',
    full('stsd', 0, 0, u32(1), avc1),
    full('stts', 0, 0, u32(n), ...durs.flatMap((d) => [u32(1), u32(d)])),
    full('ctts', 0, 0, u32(n), ...ctts.flatMap((c) => [u32(1), i32(c)])),
    full('stsc', 0, 0, u32(1), u32(1), u32(n), u32(1)),
    full('stsz', 0, 0, u32(0), u32(n), ...durs.map(() => u32(sampleSize))),
    full('stco', 0, 0, u32(1), u32(chunkOffset)),
  );
  const total = durs.reduce((a, b) => a + b, 0);
  const minf = box('minf', full('vmhd', 0, 1, u16(0), zeros(6)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl);
  const mdia = box(
    'mdia',
    full('mdhd', 0, 0, u32(0), u32(0), u32(TS), u32(total), u16(0x55c4), u16(0)),
    full('hdlr', 0, 0, u32(0), enc.encode('vide'), zeros(12), enc.encode('VideoHandler\0')),
    minf,
  );
  const movieTs = 1000;
  const segDur = fragmented ? 0 : Math.round(((total - 0) / TS) * movieTs);
  const edts = box('edts', full('elst', 0, 0, u32(1), u32(segDur), i32(elstMediaTime), u16(1), u16(0)));
  const tkhd = full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(segDur), zeros(8), u16(0), u16(0), u16(0), u16(0), matrix, u32(640 << 16), u32(360 << 16));
  const trak = box('trak', tkhd, edts, mdia);
  const mvhd = full('mvhd', 0, 0, u32(0), u32(0), u32(movieTs), u32(segDur), u32(0x00010000), u16(0x0100), zeros(10), matrix, zeros(24), u32(2));
  if (fragmented) {
    const mvex = box('mvex', full('trex', 0, 0, u32(1), u32(1), u32(3000), u32(0), u32(0)));
    const half = n / 2;
    const u64 = (v: number) => cat(u32(0), u32(v));
    // First fragment: a duration and a signed offset per sample. An audio traf comes first and must be ignored.
    const audio = box('traf', full('tfhd', 0, 0x020000, u32(2)), full('tfdt', 1, 0, u64(777)), full('trun', 0, 0x100, u32(3), u32(5), u32(5), u32(5)));
    const run1 = full('trun', 1, 0xf01, u32(half), u32(0), ...durs.slice(0, half).flatMap((d, i) => [u32(d), u32(sampleSize), u32(0), i32(ctts[i])]));
    const moof1 = box('moof', full('mfhd', 0, 0, u32(1)), audio, box('traf', full('tfhd', 0, 0x020000, u32(1)), full('tfdt', 1, 0, u64(0)), run1));
    // Second: 3000 from the tfhd default, except where the samples say otherwise in a second run; no tfdt.
    const run2 = full('trun', 0, 0xb05, u32(4), u32(0), u32(0), ...durs.slice(half, half + 4).flatMap((d, i) => [u32(d), u32(sampleSize), u32(ctts[half + i])]));
    const run3 = full('trun', 0, 0x800, u32(2), ...ctts.slice(half + 4).map(u32));
    const moof2 = box('moof', full('mfhd', 0, 0, u32(2)), box('traf', full('tfhd', 0, 0x02000a, u32(1), u32(1), u32(3000)), run2, run3));
    // The second mdat uses a 64-bit size.
    const big = cat(u32(1), enc.encode('mdat'), u64(16 + mdatPayload), zeros(mdatPayload));
    return { bytes: cat(ftyp, box('moov', mvhd, trak, mvex), moof1, mdat, moof2, big), expectedPts, mdatBytes: 2 * mdatPayload };
  }
  const moov = box('moov', mvhd, trak);
  return { bytes: cat(ftyp, mdat, moov), expectedPts, mdatBytes: mdatPayload };
}

describe('MP4 timestamp table (incremental mp4box read)', () => {
  it('reads a moov-at-end VFR clip with B-frames and an edit list, without reading the media data', async () => {
    const clip = buildClip();
    const file = new File([clip.bytes.buffer as ArrayBuffer], 'phone-clip.mp4', { type: 'video/mp4' });
    const info = await readMp4Timing(file);
    expect(info.pts).toHaveLength(clip.expectedPts.length);
    info.pts.forEach((p, i) => expect(p).toBeCloseTo(clip.expectedPts[i], 9));
    expect(info.pts[0]).toBeCloseTo(0, 9); // edit list removed the composition delay
    expect(info.width).toBe(640);
    // It followed mp4box past mdat instead of reading it: far less than the file was read.
    expect(info.bytesRead).toBeLessThan(clip.bytes.length - clip.mdatBytes / 2);
  });

  it('reads the same frame times from a fragmented file, skipping the media data', async () => {
    const clip = buildClip(true);
    const info = await readMp4Timing(new File([clip.bytes.buffer as ArrayBuffer], 'fragmented.mp4'));
    expect(info.pts).toHaveLength(clip.expectedPts.length);
    info.pts.forEach((p, i) => expect(p).toBeCloseTo(clip.expectedPts[i], 9));
    expect(info.width).toBe(640);
    expect(info.bytesRead).toBeLessThan(8192); // headers, moov and moof only
  });

  it('a fragmented file cut off in the middle keeps the readable frames', async () => {
    const clip = buildClip(true);
    const cut = clip.bytes.slice(0, clip.bytes.length - clip.mdatBytes / 2 - 100); // inside the second moof
    const info = await readMp4Timing(new File([cut.buffer as ArrayBuffer], 'cut.mp4'));
    expect(info.pts).toHaveLength(clip.expectedPts.length / 2);
  });

  it('rejects a file without a movie header', async () => {
    const junk = new File([new Uint8Array(4096).fill(7)], 'junk.mp4');
    await expect(readMp4Timing(junk)).rejects.toThrow();
  });
});
