import { describe, expect, it, vi } from 'vitest';
import { profileOf } from './registry';
import { chooseDevice, openBle, rememberedDevice, type BleDevice, type BluetoothApi } from './transports/ble';

const c = profileOf('phomemo-m110').connections[0]!;

/** A Bluetooth printer as the browser presents it. */
function fakeDevice({ dropsOnNotify = false, service = true, withoutResponse = true } = {}) {
  const sent: string[] = [];
  let notifyTries = 0;
  const characteristic = (id: number) =>
    Object.assign(new EventTarget(), {
      value: undefined as DataView | undefined,
      properties: { write: true, writeWithoutResponse: withoutResponse },
      writeValueWithoutResponse: async (v: Uint8Array) => void sent.push(`cmd:${v.join()}`),
      writeValueWithResponse: async (v: Uint8Array) => void sent.push(`req:${v.join()}`),
      startNotifications: async () => {
        notifyTries++;
        if (dropsOnNotify) {
          drop();
          throw new Error('GATT operation failed');
        }
      },
      id,
    });
  const chars: Record<number, ReturnType<typeof characteristic>> = { 0xff02: characteristic(0xff02), 0xff03: characteristic(0xff03) };
  const gatt = {
    connected: false,
    connects: 0,
    async connect() {
      gatt.connected = true;
      gatt.connects++;
      return gatt;
    },
    disconnect: () => drop(),
    async getPrimaryService() {
      if (!service) throw new Error('No Services matching UUID');
      return { getCharacteristic: async (id: number) => chars[id]! };
    },
  };
  const device = Object.assign(new EventTarget(), { id: 'x1', name: 'M110', gatt }) as unknown as BleDevice;
  function drop() {
    if (!gatt.connected) return;
    gatt.connected = false;
    device.dispatchEvent(new Event('gattserverdisconnected'));
  }
  const reply = (...b: number[]) => {
    const n = chars[0xff03]!;
    n.value = new DataView(Uint8Array.from([9, ...b]).buffer, 1); // the browser may hand a view into a larger buffer
    n.dispatchEvent(new Event('characteristicvaluechanged'));
  };
  return { device, gatt, sent, drop, reply, tries: () => notifyTries };
}

describe('Bluetooth link', () => {
  it('writes, receives replies, and tells once when the link is lost', async () => {
    const f = fakeDevice();
    const link = await openBle(f.device, c);
    const got: number[][] = [];
    const closed = vi.fn();
    link.onData((b) => got.push([...b]));
    link.onClose(closed);
    await link.write(Uint8Array.from([1, 2]));
    f.reply(0x1a, 0x0f, 0x0c);
    expect([link.name, link.deviceId, link.hasReplies, link.connected, f.sent, got]).toEqual(['M110', 'x1', true, true, ['cmd:1,2'], [[0x1a, 0x0f, 0x0c]]]);
    f.drop();
    f.drop();
    await link.close();
    expect([link.connected, closed.mock.calls.length]).toEqual([false, 1]);
  });
  it('reconnects without replies when asking for them drops the link (Windows, unpaired printers)', async () => {
    const f = fakeDevice({ dropsOnNotify: true });
    const link = await openBle(f.device, c);
    expect([link.connected, link.hasReplies, f.gatt.connects, f.tries()]).toEqual([true, false, 2, 1]);
  });
  it('uses acknowledged writes when the printer offers nothing else', async () => {
    const f = fakeDevice({ withoutResponse: false });
    await (await openBle(f.device, c)).write(Uint8Array.from([7]));
    expect(f.sent).toEqual(['req:7']);
  });
  it('refuses a device without the printer’s service, and sends it nothing', async () => {
    const f = fakeDevice({ service: false });
    await expect(openBle(f.device, c)).rejects.toMatchObject({ code: 'wrong-device' });
    expect([f.sent, f.gatt.connected]).toEqual([[], false]);
  });
});

describe('choosing a device', () => {
  const api = (o: Partial<BluetoothApi>) => ({ requestDevice: vi.fn(async () => fakeDevice().device), ...o }) as BluetoothApi & { requestDevice: ReturnType<typeof vi.fn> };
  const error = (name: string) => Object.assign(new Error(name), { name });
  it('lists this model’s names, or every device when asked', async () => {
    const a = api({});
    await chooseDevice(a, c);
    expect(a.requestDevice.mock.calls[0]![0]).toMatchObject({ filters: expect.arrayContaining([{ namePrefix: 'M110' }]), optionalServices: [0xff00] });
    await chooseDevice(a, c, { all: true });
    expect(a.requestDevice.mock.calls[1]![0]).toEqual({ acceptAllDevices: true, optionalServices: [0xff00] });
  });
  it('tells apart: nothing chosen, Bluetooth off, anything else', async () => {
    await expect(chooseDevice(api({ requestDevice: async () => Promise.reject(error('NotFoundError')) }), c)).rejects.toMatchObject({ code: 'no-device' });
    await expect(chooseDevice(api({ getAvailability: async () => false }), c)).rejects.toMatchObject({ code: 'bluetooth-off' });
    await expect(chooseDevice(api({ requestDevice: async () => Promise.reject(error('SecurityError')) }), c)).rejects.toMatchObject({ code: 'connect-failed' });
  });
  it('finds a printer again only where the browser remembers it, and only that one', async () => {
    const d = fakeDevice().device;
    expect(await rememberedDevice(api({ getDevices: async () => [d] }), 'x1')).toBe(d);
    expect(await rememberedDevice(api({ getDevices: async () => [d] }), 'other')).toBeNull();
    expect(await rememberedDevice(api({}), 'x1')).toBeNull();
  });
});
