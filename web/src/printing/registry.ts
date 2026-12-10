import { PHOMEMO } from './profiles/phomemo';
import { phomemoM110 } from './protocols/phomemoM110';
import { PrintError, type PrinterProfile, type Protocol } from './types';

const PROTOCOLS: Protocol[] = [phomemoM110];
const PROFILES: PrinterProfile[] = [...PHOMEMO];

/** What is wrong with a profile; empty when it can be used. */
export function checkProfile(p: PrinterProfile, protocols = PROTOCOLS): string[] {
  const bad: string[] = [];
  const range = (name: string, r: { min: number; max: number; default: number }) => {
    if (!(r.min <= r.default && r.default <= r.max)) bad.push(`${name}: default outside its range`);
  };
  if (!/^[a-z0-9-]+$/.test(p.id)) bad.push('id');
  if (!protocols.some((x) => x.id === p.protocol)) bad.push(`unknown protocol ${p.protocol}`);
  if (!p.connections.length) bad.push('no connection');
  for (const c of p.connections) if (c.chunkBytes < 20 || c.chunkBytes > 512 || c.chunkDelayMs < 0) bad.push('chunk');
  if (!Number.isInteger(p.printableDots) || p.printableDots % 8 !== 0 || p.printableDots <= 0) bad.push('printableDots must be a multiple of 8');
  if (p.dpi < 150 || p.dpi > 600) bad.push('dpi');
  if (!p.media.kinds.length) bad.push('media');
  range('density', p.density);
  range('speed', p.speed);
  return bad;
}

export const profiles = (): readonly PrinterProfile[] => PROFILES;
export function profileOf(id: string): PrinterProfile {
  const p = PROFILES.find((x) => x.id === id);
  if (!p) throw new PrintError('unknown-model', id);
  return p;
}
export function protocolOf(profile: PrinterProfile): Protocol {
  const p = PROTOCOLS.find((x) => x.id === profile.protocol);
  if (!p) throw new PrintError('unknown-model', profile.protocol);
  return p;
}
