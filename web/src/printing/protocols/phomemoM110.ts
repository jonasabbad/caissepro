import type { Bitmap, MediaKind, PrinterEvent, PrintSettings, Protocol, Step } from '../types';

/**
 * Phomemo M110 / M120 over Bluetooth, written from the observed protocol: three settings, a raster image with its
 * size, and an end mark. The printer answers with short frames starting with 0x1A.
 */
const MEDIA: Record<MediaKind, number> = { gap: 0x0a, continuous: 0x0b, mark: 0x26 };
const END = [0x1f, 0xf0, 0x05, 0x00, 0x1f, 0xf0, 0x03, 0x00];

const bytes = (...b: number[]) => Uint8Array.from(b);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

/** Length of a reply from its second byte; 0 = no fixed length (it takes the rest of the message). */
const FRAME_LENGTH: Record<number, number> = { 0x03: 3, 0x04: 3, 0x05: 3, 0x06: 3, 0x07: 0, 0x08: 0, 0x09: 3, 0x0b: 3, 0x0c: 3, 0x0d: 0, 0x0f: 3, 0x11: 0, 0x17: 3 };

function read(type: number, f: Uint8Array): PrinterEvent | null {
  const v = f[2]!;
  if (type === 0x0f && v === 0x0c) return { type: 'finished' };
  if (type === 0x0b && v === 0xb8) return { type: 'refused' };
  if (type === 0x04) {
    const low: Record<number, number> = { 0xa4: 0, 0xa3: 3, 0xa2: 5, 0xa1: 10 };
    const percent = low[v] ?? v;
    return percent <= 100 ? { type: 'battery', percent } : null;
  }
  if (type === 0x05 && (v === 0x98 || v === 0x99)) return { type: 'cover', open: v === 0x98 };
  if (type === 0x06) return { type: 'paper', ok: v !== 0x88 };
  if (type === 0x07 && f.length > 2) return { type: 'firmware', value: [...f.slice(2)].join('.') };
  return null;
}

export const phomemoM110: Protocol = {
  id: 'phomemo-m110',

  encode(bitmap: Bitmap, s: PrintSettings): Step[] {
    const { rowBytes, height, data } = bitmap;
    return [
      { phase: 'setup', bytes: bytes(0x1b, 0x4e, 0x0d, clamp(s.speed, 1, 5)), delayAfterMs: 30 },
      { phase: 'setup', bytes: bytes(0x1b, 0x4e, 0x04, clamp(s.density, 1, 15)), delayAfterMs: 30 },
      { phase: 'setup', bytes: bytes(0x1f, 0x11, MEDIA[s.media]), delayAfterMs: 30 },
      { phase: 'data', bytes: bytes(0x1d, 0x76, 0x30, 0x00, rowBytes & 0xff, rowBytes >> 8, height & 0xff, height >> 8) },
      { phase: 'data', bytes: data, delayAfterMs: 300 },
      { phase: 'data', bytes: Uint8Array.from(END) },
    ];
  },

  parse(input: Uint8Array) {
    const events: PrinterEvent[] = [];
    let i = 0;
    while (i < input.length) {
      if (input[i] !== 0x1a) {
        i++;
        continue;
      }
      if (i + 1 >= input.length) break;
      const type = input[i + 1]!;
      const len = FRAME_LENGTH[type];
      if (len === undefined) {
        i++;
        continue;
      }
      if (len === 0) {
        const e = read(type, input.slice(i));
        if (e) events.push(e);
        return { events, rest: new Uint8Array() };
      }
      if (i + len > input.length) break;
      const e = read(type, input.slice(i, i + len));
      if (e) events.push(e);
      i += len;
    }
    return { events, rest: input.slice(i) };
  },

  // Battery, paper, firmware: asked once, when the printer is idle.
  statusQueries: () => [bytes(0x1f, 0x11, 0x08), bytes(0x1f, 0x11, 0x11), bytes(0x1f, 0x11, 0x07)],

  // About 150 lines a second at the slowest, plus the feed to the next label.
  estimateMs: (b) => Math.max(2500, Math.ceil((b.height / 150) * 1000) + 1500),
};
