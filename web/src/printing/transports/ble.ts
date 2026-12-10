import { PrintError, type BleConnection, type Link } from '../types';

/** The parts of Web Bluetooth used here (TypeScript's DOM types do not include it). */
interface Characteristic extends EventTarget {
  value?: DataView;
  properties: { write: boolean; writeWithoutResponse: boolean };
  writeValueWithResponse(v: BufferSource): Promise<void>;
  writeValueWithoutResponse(v: BufferSource): Promise<void>;
  startNotifications(): Promise<unknown>;
}
interface Service {
  getCharacteristic(id: number | string): Promise<Characteristic>;
}
interface Server {
  connected: boolean;
  connect(): Promise<Server>;
  disconnect(): void;
  getPrimaryService(id: number | string): Promise<Service>;
}
export interface BleDevice extends EventTarget {
  id: string;
  name?: string;
  gatt?: Server;
}
export interface BluetoothApi {
  requestDevice(options: object): Promise<BleDevice>;
  getDevices?(): Promise<BleDevice[]>;
  getAvailability?(): Promise<boolean>;
}

export const bluetoothApi = (): BluetoothApi | null => (typeof navigator === 'undefined' ? null : ((navigator as unknown as { bluetooth?: BluetoothApi }).bluetooth ?? null));

const CONNECT_TIMEOUT_MS = 20_000;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function within<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(onTimeout()), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Opens the browser's device list. Must follow a click; the browser gives access to the chosen device only. */
export async function chooseDevice(api: BluetoothApi, c: BleConnection, { all = false } = {}): Promise<BleDevice> {
  if ((await api.getAvailability?.().catch(() => true)) === false) throw new PrintError('bluetooth-off');
  const optionalServices = [c.service];
  try {
    return await api.requestDevice(all ? { acceptAllDevices: true, optionalServices } : { filters: c.namePrefixes.map((namePrefix) => ({ namePrefix })), optionalServices });
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === 'NotFoundError') throw new PrintError('no-device');
    throw new PrintError('connect-failed', (e as Error)?.message);
  }
}

/** A device allowed earlier, in browsers that remember them (most forget at each reload). */
export async function rememberedDevice(api: BluetoothApi, deviceId: string | undefined): Promise<BleDevice | null> {
  if (!deviceId || !api.getDevices) return null;
  const list = await api.getDevices().catch(() => []);
  return list.find((d) => d.id === deviceId) ?? null;
}

export async function openBle(device: BleDevice, c: BleConnection): Promise<Link> {
  const gatt = device.gatt;
  if (!gatt) throw new PrintError('connect-failed', 'no GATT');
  const opened = (async () => {
    const link = await openOnce(device, gatt, c, true);
    if (link) return link;
    // Asking for replies made the printer drop the link (seen on Windows with unpaired printers): do without them.
    return (await openOnce(device, gatt, c, false))!;
  })();
  try {
    return await within(opened, CONNECT_TIMEOUT_MS, () => new PrintError('connect-timeout'));
  } catch (e) {
    opened.then((l) => l.close()).catch(() => undefined);
    if (gatt.connected) gatt.disconnect();
    throw e instanceof PrintError ? e : new PrintError('connect-failed', (e as Error)?.message);
  }
}

async function openOnce(device: BleDevice, gatt: Server, c: BleConnection, replies: boolean): Promise<Link | null> {
  const server = await gatt.connect();
  await pause(100); // some printers need a moment before their services can be read
  let service: Service;
  try {
    service = await server.getPrimaryService(c.service);
  } catch (e) {
    if (!gatt.connected) throw e;
    throw new PrintError('wrong-device');
  }
  const out = await service.getCharacteristic(c.write);
  let hasReplies = false;
  let input: Characteristic | null = null;
  const onValue: ((b: Uint8Array) => void)[] = [];
  const onClose: (() => void)[] = [];
  const handle = () => {
    const v = input?.value;
    if (v) for (const fn of [...onValue]) fn(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
  };
  if (replies && c.notify !== undefined) {
    try {
      input = await service.getCharacteristic(c.notify);
      input.addEventListener('characteristicvaluechanged', handle);
      await input.startNotifications();
      hasReplies = true;
    } catch {
      input?.removeEventListener('characteristicvaluechanged', handle);
      input = null;
    }
    await pause(hasReplies ? 0 : 300);
    if (!gatt.connected) return null;
  }

  let closed = false;
  const finish = () => {
    if (closed || gatt.connected) return; // a late event from a link replaced since
    closed = true;
    device.removeEventListener('gattserverdisconnected', finish);
    input?.removeEventListener('characteristicvaluechanged', handle);
    for (const fn of [...onClose]) fn();
  };
  device.addEventListener('gattserverdisconnected', finish);
  const sub = <T>(list: T[]) => (fn: T) => {
    list.push(fn);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  };
  return {
    name: device.name || '',
    deviceId: device.id,
    chunkBytes: c.chunkBytes,
    chunkDelayMs: c.chunkDelayMs,
    hasReplies,
    get connected() {
      return !closed && gatt.connected;
    },
    // One mode, chosen from what the printer offers: a failed write is never sent again (it may have arrived).
    write: (chunk) => (out.properties.writeWithoutResponse ? out.writeValueWithoutResponse(chunk as BufferSource) : out.writeValueWithResponse(chunk as BufferSource)),
    onData: sub(onValue),
    onClose: sub(onClose),
    async close() {
      if (gatt.connected) gatt.disconnect();
      finish();
    },
  };
}
