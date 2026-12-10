import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBitmap } from './bitmap';
import { defaultPlacement } from './calibration';
import { PrinterManager, type Job } from './manager';
import { phomemoM110 } from './protocols/phomemoM110';
import { profileOf } from './registry';
import { PrinterSession } from './session';
import { PrintError, type Link } from './types';

const FINISHED = [0x1a, 0x0f, 0x0c];
const settings = { density: 13, speed: 5, media: 'gap' as const };
const page = () => createBitmap(384, 80);

/** A printer made of code: counts the labels it received whole, and misbehaves on demand. */
class FakePrinter implements Link {
  name = 'M110';
  deviceId = 'dev-1';
  chunkBytes = 128;
  chunkDelayMs = 0;
  hasReplies = true;
  connected = true;
  labels = 0;
  bytes: number[] = [];
  onLabel: (n: number) => void = () => this.say(...FINISHED);
  onChunk: (total: number) => void = () => undefined;
  private data: ((b: Uint8Array) => void)[] = [];
  private closed: (() => void)[] = [];
  async write(chunk: Uint8Array) {
    if (!this.connected) throw new Error('GATT Server is disconnected');
    this.bytes.push(...chunk);
    this.onChunk(this.bytes.length);
    if (!this.connected) throw new Error('GATT Server is disconnected');
    if (chunk.length === 8 && chunk[0] === 0x1f && chunk[1] === 0xf0) this.onLabel(++this.labels);
  }
  say(...b: number[]) {
    queueMicrotask(() => this.data.forEach((f) => f(Uint8Array.from(b))));
  }
  drop() {
    this.connected = false;
    this.closed.forEach((f) => f());
  }
  onData(f: (b: Uint8Array) => void) {
    this.data.push(f);
    return () => undefined;
  }
  onClose(f: () => void) {
    this.closed.push(f);
    return () => void (this.closed = this.closed.filter((x) => x !== f));
  }
  async close() {
    if (this.connected) this.drop();
  }
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const finish = async <T>(p: Promise<T>): Promise<T> => {
  await vi.runAllTimersAsync();
  return p;
};
const session = (l: Link) => new PrinterSession(l, phomemoM110);

describe('printing a series of labels', () => {
  it('is confirmed when the printer says each label is finished', async () => {
    const l = new FakePrinter();
    expect(await finish(session(l).print([page(), page(), page()], settings))).toEqual({ status: 'confirmed', done: 3 });
    expect(l.labels).toBe(3);
  });
  it('waits for a label to finish before sending the next', async () => {
    const l = new FakePrinter();
    l.onLabel = () => undefined;
    const p = session(l).print([page(), page()], settings);
    await vi.advanceTimersByTimeAsync(1500);
    expect(l.labels).toBe(1);
    l.onLabel = () => l.say(...FINISHED);
    l.say(...FINISHED);
    await vi.advanceTimersByTimeAsync(1500);
    expect(l.labels).toBe(2);
    expect((await finish(p)).status).toBe('confirmed');
  });
  it('says only "sent" for a printer that never answers, or whose answers cannot be received', async () => {
    const silent = new FakePrinter();
    silent.onLabel = () => undefined;
    expect(await finish(session(silent).print([page(), page()], settings))).toEqual({ status: 'sent', done: 2 });
    const deaf = new FakePrinter();
    deaf.hasReplies = false;
    expect(await finish(session(deaf).print([page()], settings))).toEqual({ status: 'sent', done: 1 });
  });
  it('is in doubt, and stops, when the link drops while a label is leaving', async () => {
    const l = new FakePrinter();
    const oneLabel = 3 * 4 - 1 + 8 + 48 * 80 + 8;
    l.onChunk = (n) => n > oneLabel + 500 && l.drop();
    const r = await finish(session(l).print([page(), page(), page()], settings));
    expect(r).toMatchObject({ status: 'uncertain', done: 1, error: { code: 'connection-lost' } });
    expect(l.labels).toBe(1);
  });
  it('is in doubt when the link drops after the last byte, before the answer', async () => {
    const l = new FakePrinter();
    l.onLabel = () => setTimeout(() => l.drop(), 50);
    expect(await finish(session(l).print([page()], settings))).toMatchObject({ status: 'uncertain', done: 0, error: { code: 'connection-lost' } });
  });
  it('has failed, with nothing printed, when the link drops before the image', async () => {
    const l = new FakePrinter();
    l.onChunk = () => l.drop();
    expect(await finish(session(l).print([page()], settings))).toMatchObject({ status: 'failed', done: 0 });
  });
  it('stops when a printer that was answering goes silent, refuses, or runs out of paper', async () => {
    const quiet = new FakePrinter();
    quiet.onLabel = (n) => n < 3 && quiet.say(...FINISHED);
    expect(await finish(session(quiet).print(Array(5).fill(page()), settings))).toMatchObject({ status: 'uncertain', done: 2, error: { code: 'no-answer' } });
    const refuses = new FakePrinter();
    refuses.onLabel = () => refuses.say(0x1a, 0x0b, 0xb8);
    expect(await finish(session(refuses).print([page(), page()], settings))).toMatchObject({ status: 'uncertain', done: 0, error: { code: 'refused' } });
    const empty = new FakePrinter();
    empty.onLabel = () => empty.say(0x1a, 0x06, 0x88);
    expect(await finish(session(empty).print([page(), page()], settings))).toMatchObject({ status: 'uncertain', done: 0, error: { code: 'no-paper' } });
    expect(empty.labels).toBe(1);
  });
  it('does not start without paper, but asks again in case it was refilled', async () => {
    const l = new FakePrinter();
    const s = session(l);
    l.say(0x1a, 0x06, 0x88);
    await vi.advanceTimersByTimeAsync(1);
    l.onChunk = () => l.labels === 0 && l.bytes.slice(-3).join() === '31,17,17' && l.say(0x1a, 0x06, 0x88);
    expect(await finish(s.print([page()], settings))).toMatchObject({ status: 'failed', done: 0, error: { code: 'no-paper' } });
    l.onChunk = () => undefined;
    expect((await finish(s.print([page()], settings))).status).toBe('confirmed');
  });
  it('stops between two labels when cancelled', async () => {
    const l = new FakePrinter();
    expect(await finish(session(l).print([page(), page(), page()], settings, { cancelled: () => l.labels >= 2 }))).toEqual({ status: 'cancelled', done: 2 });
  });
});

describe('print manager', () => {
  const memory = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };
  const groups = (n: number, name = 'a') => [{ layout: {} as never, labels: Array(n).fill({ lines: [{ text: name }] }) }];
  async function setup(storage = memory(), held?: string[]) {
    const printer = new FakePrinter();
    const connect = vi.fn(async () => {
      if (!printer.connected) printer.connected = true;
      return session(printer);
    });
    const manager = new PrinterManager({
      storage,
      connect,
      draw: async (g) => ({ pages: g.flatMap((x) => x.labels.map(page)), labels: 0 }),
      ...(held && { heldElsewhere: async () => new Set(held) }),
    });
    await manager.setScope('tenant-a:store-1');
    return { manager, printer, connect, storage };
  }
  const job = (m: PrinterManager, i = 0) => ({ ...m.state.jobs[i] }) as Job;

  it('keeps printers per business and store, with their settings inside the model’s limits', async () => {
    const { manager, storage } = await setup();
    const p = await manager.savePrinter({ profileId: 'phomemo-m110', name: '  Comptoir ', density: 99, speed: 2, media: 'nope' as never });
    expect(p).toMatchObject({ name: 'Comptoir', density: 15, speed: 2, media: 'gap' });
    expect(manager.state.defaultId).toBe(p.id);
    await manager.setScope('tenant-b:store-1');
    expect([manager.state.printers, manager.state.defaultId, manager.state.jobs]).toEqual([[], null, []]);
    const again = (await setup(storage)).manager;
    expect(again.state.printers).toEqual([p]);
    await expect(manager.savePrinter({ profileId: 'unknown' })).rejects.toMatchObject({ code: 'unknown-model' });
  });

  it('prints in order, one job at a time, and tells when the printer confirmed', async () => {
    const { manager, printer, connect } = await setup();
    await manager.savePrinter({ profileId: 'phomemo-m110' });
    await finish(manager.print({ kind: 'product-labels', groups: groups(2) }));
    await finish(manager.print({ kind: 'product-labels', groups: groups(1, 'b') }));
    expect(manager.state.jobs.map((j) => [j.status, j.done, j.total])).toEqual([['confirmed', 1, 1], ['confirmed', 2, 2]]);
    expect([printer.labels, connect.mock.calls.length, manager.busy]).toEqual([3, 1, false]);
  });

  it('refuses the same job twice while it is printing, and accepts it afterwards', async () => {
    const { manager, printer } = await setup();
    await manager.savePrinter({ profileId: 'phomemo-m110' });
    const first = manager.print({ kind: 'x', groups: groups(1) });
    const second = manager.print({ kind: 'x', groups: groups(1) }).catch((e: PrintError) => e.code);
    expect(await finish(second)).toBe('duplicate');
    await first;
    expect(printer.labels).toBe(1);
    await finish(manager.print({ kind: 'x', groups: groups(1) }));
    expect(printer.labels).toBe(2);
  });

  it('never reprints a doubtful label by itself; the user’s answer decides what is left', async () => {
    const { manager, printer } = await setup();
    await manager.savePrinter({ profileId: 'phomemo-m110' });
    printer.onLabel = (n) => (n === 2 ? printer.drop() : printer.say(...FINISHED));
    await finish(manager.print({ kind: 'x', groups: groups(4) }));
    expect(job(manager)).toMatchObject({ status: 'uncertain', done: 1, error: 'connection-lost' });
    expect(manager.state.connections).toEqual({});
    // Not before the user has looked.
    expect(await finish(manager.resume(job(manager).id))).toBeNull();
    expect(printer.labels).toBe(2);
    manager.answer(job(manager).id, true);
    expect(job(manager)).toMatchObject({ status: 'failed', done: 2, canResume: true });
    printer.onLabel = () => printer.say(...FINISHED);
    const id = job(manager).id;
    await finish(Promise.all([manager.resume(id), manager.resume(id)]));
    expect(manager.state.jobs).toHaveLength(2);
    expect(job(manager)).toMatchObject({ status: 'confirmed', total: 2 });
    expect(printer.labels).toBe(4);
  });

  it('closes the connection and drops what is waiting when the store or account changes', async () => {
    const { manager, printer } = await setup();
    await manager.savePrinter({ profileId: 'phomemo-m110' });
    void manager.print({ kind: 'x', groups: groups(50) });
    await vi.advanceTimersByTimeAsync(2000);
    const before = printer.labels;
    await manager.setScope('tenant-a:store-2');
    await vi.runAllTimersAsync();
    expect([printer.connected, manager.state.jobs, manager.state.connections]).toEqual([false, [], {}]);
    expect(printer.labels - before).toBeLessThanOrEqual(1);
  });

  it('after the page was closed while printing: the label is in doubt, waiting jobs are cancelled', async () => {
    const storage = memory();
    const { manager } = await setup(storage);
    const p = await manager.savePrinter({ profileId: 'phomemo-m110' });
    void manager.print({ kind: 'x', groups: groups(3) });
    await vi.advanceTimersByTimeAsync(400);
    void manager.print({ kind: 'y', groups: groups(1) });
    await vi.advanceTimersByTimeAsync(10);
    const reopened = (await setup(storage)).manager;
    expect(reopened.state.jobs.map((j) => [j.kind, j.status, j.error])).toEqual([['y', 'cancelled', 'page-closed'], ['x', 'uncertain', 'page-closed']]);
    // Another tab that is still printing is left alone.
    const otherTab = (await setup(storage, [p.id])).manager;
    expect(otherTab.state.jobs).toEqual([]);
    await finish(Promise.resolve());
  });

  it('keeps a position per printer and label size, survives a reload, and can be reset', async () => {
    const { manager, storage } = await setup();
    const a = await manager.savePrinter({ profileId: 'phomemo-m110', name: 'A' });
    const b = await manager.savePrinter({ profileId: 'phomemo-m110', name: 'B' });
    const usual = defaultPlacement(profileOf('phomemo-m110'));
    const c = { roll: 'right' as const, x: 0.4, y: -1.2, margins: { top: 2, right: 1, bottom: 2.5, left: 99 } };
    await manager.saveCalibration(a.id, 40, 30, c);
    const again = (await setup(storage)).manager;
    expect(again.placement(a.id, 40, 30)).toEqual({ ...c, margins: { ...c.margins, left: 10 } });
    // Another size follows it until it has its own: the roll sits the same way. Another printer, nothing.
    expect(again.placement(a.id, 50, 25)).toEqual(again.placement(a.id, 40, 30));
    expect(again.placement(b.id, 40, 30)).toEqual(usual);
    await again.savePrinter({ id: a.id, name: 'Comptoir' });
    expect(again.placement(a.id, 40, 30).y).toBe(-1.2);
    await again.saveCalibration(a.id, 40, 30, null);
    expect(again.placement(a.id, 40, 30)).toEqual(usual);
    await again.saveCalibration(a.id, 40, 30, c);
    await again.savePrinter({ id: a.id, profileId: 'phomemo-m120' });
    expect(again.placement(a.id, 40, 30)).toEqual(usual);
  });

  it('opens printers saved before calibration existed, and ignores damaged values', async () => {
    const storage = memory();
    storage.setItem('caissepro_printers:tenant-a:store-1', JSON.stringify({ printers: [{ id: 'p', name: 'Old', profileId: 'phomemo-m110', density: 13, speed: 5, media: 'gap' }, { id: 'q', profileId: 'phomemo-m110', roll: 'up', calibrations: { '40x30': { x: 'abc', y: null, margins: 3 }, evil: {} } }] }));
    const { manager } = await setup(storage);
    const usual = defaultPlacement(profileOf('phomemo-m110'));
    expect([manager.placement('p', 40, 30), manager.placement('q', 40, 30)]).toEqual([usual, usual]);
    expect(Object.keys(manager.printer('q')!.calibrations)).toEqual(['40x30']);
  });

  it('test prints: the bare grid, or the test label where the settings on screen put it', async () => {
    const { manager } = await setup();
    const p = await manager.savePrinter({ profileId: 'phomemo-m110' });
    const draw = { grid: vi.fn(page), label: vi.fn(page) };
    await finish(manager.testPrint(p.id, 40, 30, { pattern: 'grid' }, draw));
    const place = { ...defaultPlacement(profileOf('phomemo-m110')), x: 3 };
    await finish(manager.testPrint(p.id, 40, 30, { place }, draw));
    expect(draw.grid.mock.calls).toEqual([[expect.objectContaining({ id: 'phomemo-m110' }), 30]]);
    expect(draw.label.mock.calls).toEqual([[expect.anything(), 40, 30, 'M110', place]]);
  });

  it('stores no label content: no name, price, IMEI or customer', async () => {
    const { manager, storage } = await setup();
    await manager.savePrinter({ profileId: 'phomemo-m110' });
    await finish(manager.print({ kind: 'device-labels', groups: groups(1, 'SECRET-353456789012345') }));
    expect([...storage.m.values()].join()).not.toContain('SECRET');
  });

  it('changing the model closes the connection, so the old language is never sent to it', async () => {
    const { manager, printer } = await setup();
    const p = await manager.savePrinter({ profileId: 'phomemo-m110' });
    await finish(manager.connect(p.id));
    expect(manager.state.connections[p.id]?.status).toBe('connected');
    expect(await manager.savePrinter({ id: p.id, profileId: 'phomemo-m120' })).not.toHaveProperty('deviceId');
    expect([printer.connected, manager.state.connections]).toEqual([false, {}]);
  });
});
