import { reactive } from 'vue';
import { cleanCalibration, cleanCalibrations, placementOf, ROLLS, sizeKey, type Calibration, type Placement } from './calibration';
import { drawPages, gridPage, loadLabelFonts, testPage, type LabelGroup } from './labelImage';
import { profileOf, protocolOf } from './registry';
import { PrinterSession, type Health, type Outcome } from './session';
import { bluetoothApi, chooseDevice, openBle, rememberedDevice, type BleDevice } from './transports/ble';
import { PrintError, type Bitmap, type MediaKind, type PrintSettings, type Roll } from './types';

/**
 * The printers of this computer, for one business and one store: saved settings, live connections and print jobs.
 * Nothing here belongs to a page, so a connection lasts while the user moves around CaissePro. Printing data goes
 * from the browser to the printer only.
 */
export interface SavedPrinter {
  id: string;
  name: string;
  profileId: string;
  density: number;
  speed: number;
  media: MediaKind;
  /** Where this unit holds its roll; the model's usual side when absent. */
  roll?: Roll;
  /** Position and margins for each label size ("40x30"). */
  calibrations: Record<string, Calibration>;
  /** The browser's own id of the device, to find it again where the browser allows it. */
  deviceId?: string;
  deviceName?: string;
}
export type JobStatus = 'waiting' | 'preparing' | 'sending' | 'confirmed' | 'sent' | 'uncertain' | 'failed' | 'cancelled' | 'checked';
export interface Job {
  id: string;
  printerId: string;
  printerName: string;
  kind: string; // product-labels | device-labels | test
  status: JobStatus;
  total: number;
  done: number;
  /** Part of the current label already sent, 0 to 1. */
  part: number;
  error?: string;
  createdAt: string;
  finishedAt?: string;
  /** The rest can still be printed (its labels are in memory until the page is closed). */
  canResume: boolean;
}
export interface Connection {
  status: 'connecting' | 'connected';
  deviceName: string;
  replies: boolean;
  health: Health;
}
export interface PrintRequest {
  printerId?: string;
  kind: string;
  groups: LabelGroup[];
}

const ACTIVE: JobStatus[] = ['waiting', 'preparing', 'sending'];
const HISTORY = 50;
const uid = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
const clamp = (n: unknown, r: { min: number; max: number; default: number }) => (Number.isFinite(Number(n)) ? Math.min(r.max, Math.max(r.min, Math.round(Number(n)))) : r.default);

interface Deps {
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  connect(p: SavedPrinter, opts: { all: boolean }): Promise<PrinterSession>;
  draw(groups: LabelGroup[], p: SavedPrinter): Promise<{ pages: Bitmap[]; labels: number }>;
  /** Printers another tab of this browser is connected to. */
  heldElsewhere?(): Promise<Set<string>>;
}

export class PrinterManager {
  readonly state = reactive({
    printers: [] as SavedPrinter[],
    defaultId: null as string | null,
    connections: {} as Record<string, Connection>,
    jobs: [] as Job[],
  });
  private scope: string | null = null;
  private sessions = new Map<string, PrinterSession>();
  private opening = new Map<string, Promise<PrinterSession>>();
  private lines = new Map<string, Promise<unknown>>(); // one job at a time per printer
  private pages = new Map<string, Bitmap[]>();
  private keys = new Map<string, string>(); // job id → content, to refuse the same job twice
  private cancels = new Set<string>();

  constructor(private readonly deps: Deps) {}

  /** Printers are kept per business and store. Changing either closes the connections and stops what is waiting. */
  async setScope(scope: string | null) {
    if (scope === this.scope) return;
    for (const j of this.state.jobs) if (ACTIVE.includes(j.status)) this.cancels.add(j.id);
    await Promise.all([...this.sessions.keys()].map((id) => this.disconnect(id)));
    this.scope = scope;
    this.pages.clear();
    this.keys.clear();
    this.loadPrinters();
    await this.loadJobs();
  }
  private key = (part: string) => `caissepro_${part}:${this.scope}`;
  private read<T>(part: string, fallback: T): T {
    try {
      return (this.scope && JSON.parse(this.deps.storage?.getItem(this.key(part)) ?? 'null')) || fallback;
    } catch {
      return fallback;
    }
  }
  private loadPrinters() {
    const saved = this.read<{ printers?: SavedPrinter[]; defaultId?: string | null }>('printers', {});
    const printers = (Array.isArray(saved.printers) ? saved.printers : []).flatMap((p) => {
      try {
        return [this.clean(p)];
      } catch {
        return []; // a model this version does not know
      }
    });
    this.state.printers = printers;
    this.state.defaultId = printers.some((p) => p.id === saved.defaultId) ? saved.defaultId! : null;
  }
  private async loadJobs() {
    const scope = this.scope;
    this.state.jobs = [];
    const held = (await this.deps.heldElsewhere?.().catch(() => undefined)) ?? new Set<string>();
    if (scope !== this.scope) return;
    const jobs = this.read<Job[]>('print_jobs', []);
    // The page was closed in the middle of these: what had started may or may not have come out.
    const loaded = (Array.isArray(jobs) ? jobs : []).filter((j) => !(ACTIVE.includes(j.status) && held.has(j.printerId))).map((j) => ({
      ...j,
      canResume: false,
      ...(j.status === 'sending' ? { status: 'uncertain' as const, error: 'page-closed' } : ACTIVE.includes(j.status) ? { status: 'cancelled' as const, error: 'page-closed' } : {}),
    }));
    const mine = this.state.jobs; // started while this was loading
    this.state.jobs = [...mine, ...loaded].slice(0, HISTORY);
  }
  /** Another tab changed the printers. */
  storageChanged(key: string | null) {
    if (this.scope && (key === null || key === this.key('printers'))) this.loadPrinters();
  }
  private write(part: string, value: unknown) {
    try {
      if (this.scope) this.deps.storage?.setItem(this.key(part), JSON.stringify(value));
    } catch {
      /* private mode: kept until the page is closed */
    }
  }
  private save() {
    this.write('printers', { version: 1, printers: this.state.printers, defaultId: this.state.defaultId });
  }
  /** Writes one job into the shared history, leaving alone what other tabs wrote. */
  private saveJob(job: Job) {
    const others = this.read<Job[]>('print_jobs', []).filter((j) => j.id !== job.id);
    this.write('print_jobs', [job, ...others].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, HISTORY));
  }
  private clean(p: Partial<SavedPrinter>): SavedPrinter {
    const profile = profileOf(String(p.profileId));
    return {
      id: p.id || uid(),
      name: String(p.name || `${profile.manufacturer} ${profile.model}`).trim().slice(0, 60),
      profileId: profile.id,
      density: clamp(p.density, profile.density),
      speed: clamp(p.speed, profile.speed),
      media: profile.media.kinds.includes(p.media as MediaKind) ? (p.media as MediaKind) : profile.media.kinds[0]!,
      calibrations: cleanCalibrations(p.calibrations),
      ...(ROLLS.includes(p.roll as Roll) && { roll: p.roll }),
      ...(p.deviceId && { deviceId: p.deviceId }),
      ...(p.deviceName && { deviceName: p.deviceName }),
    };
  }

  // ── Printers ──
  printer(id: string | null | undefined) {
    return this.state.printers.find((p) => p.id === id) ?? null;
  }
  async savePrinter(input: Partial<SavedPrinter>): Promise<SavedPrinter> {
    const before = this.printer(input.id);
    const p = this.clean({ ...before, ...input });
    if (before && before.profileId !== p.profileId) {
      // Another model speaks another language: never keep talking on the old connection.
      await this.disconnect(p.id);
      delete p.deviceId;
      delete p.deviceName;
      delete p.roll;
      p.calibrations = {};
    }
    if (before) this.state.printers.splice(this.state.printers.indexOf(before), 1, p);
    else this.state.printers.push(p);
    this.state.defaultId ??= p.id;
    this.save();
    return p;
  }
  async removePrinter(id: string) {
    for (const j of this.state.jobs) if (j.printerId === id && ACTIVE.includes(j.status)) this.cancels.add(j.id);
    await this.disconnect(id);
    this.state.printers = this.state.printers.filter((p) => p.id !== id);
    if (this.state.defaultId === id) this.state.defaultId = null;
    this.save();
  }
  /** How labels of this size are placed on this printer. */
  placement(id: string, widthMm: number, heightMm: number): Placement {
    const p = this.printer(id);
    if (!p) throw new PrintError('not-connected');
    return placementOf(p, profileOf(p.profileId), widthMm, heightMm);
  }
  /** Keeps the position of one label size; null goes back to the model's defaults. The roll position is the printer's. */
  async saveCalibration(id: string, widthMm: number, heightMm: number, c: Placement | null) {
    const p = this.printer(id);
    if (!p) return;
    const calibrations = { ...p.calibrations };
    const key = sizeKey(widthMm, heightMm);
    if (c) calibrations[key] = cleanCalibration(c);
    else delete calibrations[key];
    await this.savePrinter({ id, calibrations, ...(c && { roll: c.roll }), ...(!c && !Object.keys(calibrations).length && { roll: undefined }) });
  }
  setDefault(id: string | null) {
    this.state.defaultId = this.printer(id)?.id ?? null;
    this.save();
  }

  // ── Connections ──
  /** Connects, opening the browser's device list when needed: call it directly from a click. */
  connect(id: string, { all = false } = {}): Promise<PrinterSession> {
    const open = this.sessions.get(id);
    if (open?.link.connected) return Promise.resolve(open);
    const pending = this.opening.get(id);
    if (pending) return pending;
    const p = this.printer(id);
    if (!p) return Promise.reject(new PrintError('not-connected'));
    const scope = this.scope;
    this.state.connections[id] = { status: 'connecting', deviceName: p.deviceName ?? '', replies: false, health: { battery: null, paper: null, cover: null, firmware: null } };
    const run = (async () => {
      const session = await this.deps.connect(p, { all });
      if (scope !== this.scope || !this.printer(id)) {
        await session.link.close();
        throw new PrintError('not-connected');
      }
      this.sessions.set(id, session);
      this.state.connections[id] = { status: 'connected', deviceName: session.link.name, replies: session.link.hasReplies, health: { ...session.health } };
      session.link.onClose(() => {
        if (this.sessions.get(id) !== session) return;
        this.sessions.delete(id);
        delete this.state.connections[id];
      });
      const saved = this.printer(id)!;
      saved.deviceId = session.link.deviceId;
      saved.deviceName = session.link.name;
      this.save();
      await session.refresh().catch(() => undefined);
      return session;
    })();
    this.opening.set(id, run);
    run
      .catch(() => delete this.state.connections[id])
      .finally(() => this.opening.delete(id))
      .catch(() => undefined);
    return run;
  }
  healthChanged(id: string, health: Health) {
    const c = this.state.connections[id];
    if (c) c.health = health;
  }
  async disconnect(id: string) {
    const s = this.sessions.get(id);
    this.sessions.delete(id);
    delete this.state.connections[id];
    await s?.link.close();
  }

  // ── Jobs ──
  /** Prints labels on the chosen (or default) printer. Resolves once the job is in the queue, not when it is printed. */
  async print(req: PrintRequest): Promise<Job> {
    const p = this.printer(req.printerId ?? this.state.defaultId);
    if (!p) throw new PrintError('not-connected');
    const key = `${p.id}|${req.kind}|${JSON.stringify(req.groups)}`;
    this.refuseTwice(key);
    this.keys.set('opening', key); // held while the device list is open, against a double click
    try {
      await this.connect(p.id);
      const { pages } = await this.deps.draw(req.groups, p);
      return this.enqueue(p, req.kind, pages, key);
    } finally {
      this.keys.delete('opening');
    }
  }
  /** `grid`: the bare head, to find where the label is. `label`: the test label, where `place` (or what is saved) puts it. */
  async testPrint(id: string, widthMm: number, heightMm: number, { pattern = 'label', place }: { pattern?: 'grid' | 'label'; place?: Placement } = {}, draw = { label: testPage, grid: gridPage }): Promise<Job> {
    const p = this.printer(id);
    if (!p) throw new PrintError('not-connected');
    const key = `${id}|test`;
    this.refuseTwice(key);
    const profile = profileOf(p.profileId);
    const make = () => (pattern === 'grid' ? draw.grid(profile, heightMm) : draw.label(profile, widthMm, heightMm, profile.model, place ?? this.placement(id, widthMm, heightMm)));
    await this.connect(id);
    return this.enqueue(p, 'test', [make()], key);
  }
  private refuseTwice(key: string) {
    for (const [id, k] of this.keys) if (k === key && (id === 'opening' || this.state.jobs.some((j) => j.id === id && ACTIVE.includes(j.status)))) throw new PrintError('duplicate');
  }
  private enqueue(p: SavedPrinter, kind: string, pages: Bitmap[], key: string): Job {
    this.state.jobs.unshift({ id: uid(), printerId: p.id, printerName: p.name, kind, status: 'waiting', total: pages.length, done: 0, part: 0, createdAt: new Date().toISOString(), canResume: false });
    const job = this.state.jobs[0]!;
    this.pages.set(job.id, pages);
    this.keys.set(job.id, key);
    for (const old of this.state.jobs.splice(HISTORY)) this.forget(old.id);
    this.saveJob(job);
    // One queue per device, even when it was saved twice under two names.
    const lane = this.sessions.get(p.id)?.link.deviceId || p.id;
    const before = this.lines.get(lane) ?? Promise.resolve();
    const line = before.then(() => this.run(job.id)).catch(() => undefined);
    this.lines.set(lane, line);
    return job;
  }
  private forget(id: string) {
    this.pages.delete(id);
    this.keys.delete(id);
    this.cancels.delete(id);
  }
  private job = (id: string) => this.state.jobs.find((j) => j.id === id);

  private async run(id: string) {
    const job = this.job(id);
    const pages = this.pages.get(id);
    const scope = this.scope;
    if (!job || !pages) return;
    let out: Outcome;
    const p = this.printer(job.printerId);
    const session = this.sessions.get(job.printerId);
    if (this.cancels.has(id)) out = { status: 'cancelled', done: 0 };
    else if (!p || !session?.link.connected) out = { status: 'failed', done: 0, error: new PrintError('not-connected') };
    else {
      job.status = 'sending';
      this.saveJob(job);
      const settings: PrintSettings = { density: p.density, speed: p.speed, media: p.media };
      out = await session.print(pages, settings, {
        cancelled: () => this.cancels.has(id),
        progress: (done, part) => {
          if (done !== job.done) {
            job.done = done;
            this.saveJob(job);
          }
          job.part = part;
        },
      });
    }
    if (scope !== this.scope) return; // another store or account is on screen now
    job.status = out.status;
    job.done = out.done;
    job.part = 0;
    job.error = out.error?.code;
    job.finishedAt = new Date().toISOString();
    job.canResume = out.done < job.total;
    if (!job.canResume) this.forget(id);
    this.saveJob(job);
  }

  /** Stops after the label being printed. */
  cancel(id: string) {
    const job = this.job(id);
    if (job && ACTIVE.includes(job.status)) this.cancels.add(id);
  }
  /** The user looked: the doubtful label came out, or it did not. Only then can the rest be printed. */
  answer(id: string, cameOut: boolean) {
    const job = this.job(id);
    if (job?.status !== 'uncertain') return;
    if (cameOut) job.done = Math.min(job.total, job.done + 1);
    job.status = job.done >= job.total ? 'checked' : 'failed';
    job.canResume = job.done < job.total && this.pages.has(id);
    if (!job.canResume) this.forget(id);
    this.saveJob(job);
  }
  /** Prints the labels that certainly did not come out. Never offered while one is in doubt. */
  async resume(id: string): Promise<Job | null> {
    const job = this.job(id);
    const pages = this.pages.get(id);
    const p = this.printer(job?.printerId);
    if (!job || !pages || !p || !job.canResume || !['failed', 'cancelled'].includes(job.status)) return null;
    await this.connect(p.id);
    if (!job.canResume) return null; // clicked twice
    job.canResume = false;
    const key = this.keys.get(id) ?? id;
    const rest = pages.slice(job.done);
    this.forget(id);
    return this.enqueue(p, job.kind, rest, key);
  }
  clearHistory() {
    this.state.jobs = this.state.jobs.filter((j) => ACTIVE.includes(j.status) || j.status === 'uncertain');
    this.write('print_jobs', this.state.jobs);
  }
  get busy() {
    return this.state.jobs.some((j) => ACTIVE.includes(j.status));
  }
}

// ── The browser's side: Bluetooth, one tab at a time ──

/** Keeps a printer for this tab; two tabs sending to one printer would mix their labels. */
async function holdPrinter(name: string): Promise<() => void> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return () => undefined;
  return new Promise((resolve, reject) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) return reject(new PrintError('in-other-tab'));
        return new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

export type Support = 'ok' | 'insecure' | 'unsupported';
export function bluetoothSupport(): Support {
  if (typeof window !== 'undefined' && window.isSecureContext === false) return 'insecure';
  return bluetoothApi() ? 'ok' : 'unsupported';
}

export function createBrowserManager(): PrinterManager {
  const devices = new Map<string, BleDevice>(); // allowed since the page was opened
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    /* blocked: settings last until the page is closed */
  }
  const manager: PrinterManager = new PrinterManager({
    storage,
    async connect(p, { all }) {
      const support = bluetoothSupport();
      if (support !== 'ok') throw new PrintError(support);
      const api = bluetoothApi()!;
      const profile = profileOf(p.profileId);
      const connection = profile.connections[0]!;
      const release = await holdPrinter(`caissepro-printer-${p.id}`);
      try {
        const known = all ? null : (devices.get(p.id) ?? (await rememberedDevice(api, p.deviceId)));
        const device = known ?? (await chooseDevice(api, connection, { all }));
        // Forgotten again if it does not answer, so the next click opens the list.
        devices.delete(p.id);
        const link = await openBle(device, connection);
        devices.set(p.id, device);
        link.onClose(release);
        return new PrinterSession(link, protocolOf(profile), (h) => manager.healthChanged(p.id, h));
      } catch (e) {
        release();
        throw e;
      }
    },
    async heldElsewhere() {
      const q = await navigator.locks?.query();
      return new Set((q?.held ?? []).flatMap((l) => (l.name?.startsWith('caissepro-printer-') ? [l.name.slice('caissepro-printer-'.length)] : [])));
    },
    async draw(groups, p) {
      await loadLabelFonts(groups);
      return drawPages(groups, profileOf(p.profileId), (w, h) => placementOf(p, profileOf(p.profileId), w, h));
    },
  });
  window.addEventListener('storage', (e) => manager.storageChanged(e.key));
  // Leaving in the middle of a job leaves a label in doubt.
  window.addEventListener('beforeunload', (e) => manager.busy && e.preventDefault());
  return manager;
}
