/**
 * Shared types of the print engine. The engine knows nothing about CaissePro's screens or a particular printer:
 *  - a PROFILE is data about a model;
 *  - a PROTOCOL turns a bitmap into bytes and reads the printer's replies (pure functions);
 *  - a TRANSPORT carries bytes to a device.
 * Adding a model is adding a profile; the engine does not change.
 */

/** 1 bit per dot, 1 = black, rows packed most significant bit first and padded to whole bytes. */
export interface Bitmap {
  width: number;
  height: number;
  rowBytes: number;
  data: Uint8Array;
}

/** tested: a real label came out of CaissePro. untested: implemented, never printed from CaissePro. */
export type ProfileStatus = 'tested' | 'untested' | 'experimental';
export type TransportKind = 'ble';
/** Which side of the print head the roll is held against. */
export type Roll = 'left' | 'center' | 'right';
export type MediaKind = 'gap' | 'continuous' | 'mark';
export interface Range {
  min: number;
  max: number;
  default: number;
}

export interface BleConnection {
  transport: 'ble';
  service: number | string;
  write: number | string;
  notify?: number | string;
  /** Name prefixes offered in the browser's device list (the user can still ask for every device). */
  namePrefixes: string[];
  chunkBytes: number;
  chunkDelayMs: number;
}

export interface PrinterProfile {
  id: string;
  manufacturer: string;
  model: string;
  status: ProfileStatus;
  connections: BleConnection[];
  protocol: string;
  dpi: number;
  /** Dots the head can print across. */
  printableDots: number;
  /** Where the roll usually sits under the head; each printer can say otherwise (calibration). */
  align: Roll;
  media: { maxWidthMm: number; maxHeightMm: number; kinds: MediaKind[] };
  density: Range;
  speed: Range;
  capabilities: { ack: boolean; battery: boolean; paper: boolean; cover: boolean };
}

export interface PrintSettings {
  density: number;
  speed: number;
  media: MediaKind;
}

/** What a printer said. `unknown` frames are ignored. */
export type PrinterEvent =
  | { type: 'finished' }
  | { type: 'refused' }
  | { type: 'battery'; percent: number }
  | { type: 'paper'; ok: boolean }
  | { type: 'cover'; open: boolean }
  | { type: 'firmware'; value: string };

/** One thing to send. `data` marks the steps from which a label may physically come out. */
export interface Step {
  bytes: Uint8Array;
  phase: 'setup' | 'data';
  delayAfterMs?: number;
}

export interface Protocol {
  id: string;
  /** Everything to send for one label. `bitmap` is exactly as wide as the print head. */
  encode(bitmap: Bitmap, settings: PrintSettings): Step[];
  /** Reads complete replies; returns them with the bytes still waiting for their end. */
  parse(bytes: Uint8Array): { events: PrinterEvent[]; rest: Uint8Array };
  /** Harmless questions asked once connected (battery, paper…). */
  statusQueries(): Uint8Array[];
  /** Longest time a label should take, for printers that do not say when they have finished. */
  estimateMs(bitmap: Bitmap): number;
}

/** A live link to one device. */
export interface Link {
  readonly name: string;
  readonly deviceId: string;
  readonly chunkBytes: number;
  readonly chunkDelayMs: number;
  /** False when the printer's replies cannot be received (the link works, but nothing can be confirmed). */
  readonly hasReplies: boolean;
  readonly connected: boolean;
  write(chunk: Uint8Array): Promise<void>;
  onData(fn: (bytes: Uint8Array) => void): () => void;
  onClose(fn: () => void): () => void;
  close(): Promise<void>;
}

/** An error with a code the screens translate (printers.errors.<code>). */
export class PrintError extends Error {
  constructor(
    readonly code:
      | 'unsupported' // this browser cannot reach the printer
      | 'insecure' // page not served over https
      | 'bluetooth-off'
      | 'no-device' // nothing chosen in the browser's list
      | 'wrong-device' // the device does not offer the printer's service
      | 'connect-failed'
      | 'connect-timeout'
      | 'in-other-tab'
      | 'not-connected'
      | 'connection-lost'
      | 'write-timeout'
      | 'refused'
      | 'no-paper'
      | 'cover-open'
      | 'no-answer'
      | 'label-too-wide'
      | 'label-too-tall'
      | 'barcode-too-wide'
      | 'no-room' // offsets and margins leave nothing to print on
      | 'sheet'
      | 'unknown-model'
      | 'duplicate',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'PrintError';
  }
}
