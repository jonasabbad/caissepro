import type { PrinterProfile } from '../types';

/**
 * Phomemo 48 mm label printers. `status` becomes "tested" only once real labels came out of CaissePro
 * centred, with a barcode that scans: the M110 on 10 December 2026 (38.5 x 24.5 mm, roll on the right).
 * Density 13 and speed 5 are the values the M110 was seen printing well with.
 */
const m110: PrinterProfile = {
  id: 'phomemo-m110',
  manufacturer: 'Phomemo',
  model: 'M110',
  status: 'tested',
  connections: [{ transport: 'ble', service: 0xff00, write: 0xff02, notify: 0xff03, namePrefixes: ['M110', 'M120', 'Q1', 'Phomemo', 'Mr.in'], chunkBytes: 128, chunkDelayMs: 20 }],
  protocol: 'phomemo-m110',
  dpi: 203,
  printableDots: 384,
  align: 'center',
  media: { maxWidthMm: 50, maxHeightMm: 100, kinds: ['gap', 'continuous', 'mark'] },
  density: { min: 1, max: 15, default: 13 },
  speed: { min: 1, max: 5, default: 5 },
  capabilities: { ack: true, battery: true, paper: true, cover: true },
};

/**
 * Same commands; the roll is held against the right side of the head. Some units sold as M110 are built this way too and
 * cannot be told apart by their Bluetooth name, which is why the roll position is also a setting of each printer.
 */
export const PHOMEMO: PrinterProfile[] = [m110, { ...m110, id: 'phomemo-m110s', model: 'M110S', status: 'untested', align: 'right' }, { ...m110, id: 'phomemo-m120', model: 'M120', status: 'untested' }];
