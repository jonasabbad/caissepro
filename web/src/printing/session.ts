import { PrintError, type Bitmap, type Link, type PrinterEvent, type PrintSettings, type Protocol } from './types';

/** What is known of a connected printer; shown on screen and used before printing. */
export interface Health {
  battery: number | null;
  paper: boolean | null;
  cover: 'open' | 'closed' | null;
  firmware: string | null;
}
export interface Outcome {
  /** confirmed: the printer said each label is finished. sent: everything went out, the printer does not say. */
  status: 'confirmed' | 'sent' | 'uncertain' | 'failed' | 'cancelled';
  /** Labels finished for certain (the next one is the doubtful one when uncertain). */
  done: number;
  error?: PrintError;
}

const sleepFor = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const WRITE_TIMEOUT_MS = 10_000;
/** Extra patience beyond the longest expected print time. */
const ANSWER_GRACE_MS = 4000;
const SETTLE_MS = 500;

/** One connected printer: reads its replies and prints labels one at a time. */
export class PrinterSession {
  readonly health: Health = { battery: null, paper: null, cover: null, firmware: null };
  private rest = new Uint8Array();
  private answers = false; // it has said "finished" at least once on this connection
  private listeners = new Set<(e: PrinterEvent) => void>();

  constructor(
    readonly link: Link,
    readonly protocol: Protocol,
    private readonly onHealth: (h: Health) => void = () => undefined,
    private readonly sleep: (ms: number) => Promise<void> = sleepFor,
  ) {
    link.onData((bytes) => {
      const all = new Uint8Array(this.rest.length + bytes.length);
      all.set(this.rest);
      all.set(bytes, this.rest.length);
      const { events, rest } = protocol.parse(all);
      this.rest = rest.slice(-16);
      for (const e of events) this.handle(e);
    });
  }

  private handle(e: PrinterEvent) {
    if (e.type === 'battery') this.health.battery = e.percent;
    else if (e.type === 'paper') this.health.paper = e.ok;
    else if (e.type === 'cover') this.health.cover = e.open ? 'open' : 'closed';
    else if (e.type === 'firmware') this.health.firmware = e.value;
    if (e.type !== 'finished' && e.type !== 'refused') this.onHealth({ ...this.health });
    for (const fn of [...this.listeners]) fn(e);
  }

  /** Asks for battery, paper and firmware. Only while nothing is printing. */
  async refresh() {
    if (!this.link.hasReplies) return;
    for (const q of this.protocol.statusQueries()) {
      await this.write(q);
      await this.sleep(100);
    }
  }

  private async write(chunk: Uint8Array) {
    if (!this.link.connected) throw new PrintError('connection-lost');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.link.write(chunk),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new PrintError('write-timeout')), WRITE_TIMEOUT_MS))),
      ]);
    } catch (e) {
      throw e instanceof PrintError ? e : new PrintError('connection-lost', (e as Error)?.message);
    } finally {
      clearTimeout(timer);
    }
  }

  private problem(): PrintError | null {
    if (this.health.cover === 'open') return new PrintError('cover-open');
    if (this.health.paper === false) return new PrintError('no-paper');
    return null;
  }

  /** Waits for the printer's word on a label. Listening starts before the label is sent, so no reply is missed. */
  private watch() {
    let settle: (r: 'finished' | 'refused' | 'closed' | 'timeout') => void = () => undefined;
    const result = new Promise<'finished' | 'refused' | 'closed' | 'timeout'>((r) => (settle = r));
    const listener = (e: PrinterEvent) => (e.type === 'finished' || e.type === 'refused') && settle(e.type);
    this.listeners.add(listener);
    const off = this.link.onClose(() => settle('closed'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
      wait: (ms: number) => {
        timer = setTimeout(() => settle('timeout'), ms);
        return result;
      },
      stop: () => {
        clearTimeout(timer);
        off();
        this.listeners.delete(listener);
      },
    };
  }

  /**
   * Prints labels in order, each one finished before the next starts (sending too early makes some printers read
   * image bytes as commands).
   * A label whose image has started to leave is never sent again by this code: if the link drops then, only the user
   * can tell whether it came out ("uncertain"). Before that point nothing can have printed ("failed").
   */
  async print(pages: Bitmap[], settings: PrintSettings, opts: { cancelled?: () => boolean; progress?: (done: number, part: number) => void } = {}): Promise<Outcome> {
    const cancelled = opts.cancelled ?? (() => false);
    const progress = opts.progress ?? (() => undefined);
    let confirmed = 0;
    if (this.problem()) {
      // Maybe fixed since: ask again before refusing.
      this.health.paper = null;
      this.health.cover = null;
      await this.refresh().catch(() => undefined);
      await this.sleep(400);
    }
    for (let i = 0; i < pages.length; i++) {
      if (cancelled()) return { status: 'cancelled', done: i };
      const blocked = this.problem();
      if (blocked) return { status: 'failed', done: i, error: blocked };
      const page = pages[i]!;
      const answer = this.watch();
      let started = false;
      try {
        const steps = this.protocol.encode(page, settings);
        const total = steps.reduce((n, s) => n + s.bytes.length, 0);
        let sent = 0;
        for (const step of steps) {
          if (step.phase === 'data') started = true;
          for (let at = 0; at < step.bytes.length; at += this.link.chunkBytes) {
            const chunk = step.bytes.slice(at, at + this.link.chunkBytes);
            await this.write(chunk);
            sent += chunk.length;
            progress(i, sent / total);
            if (step.phase === 'data') await this.sleep(this.link.chunkDelayMs);
          }
          if (step.delayAfterMs) await this.sleep(step.delayAfterMs);
        }
        const expected = this.protocol.estimateMs(page);
        if (!this.link.hasReplies) {
          await this.sleep(expected);
          if (!this.link.connected) return { status: 'uncertain', done: i, error: new PrintError('connection-lost') };
        } else {
          const said = await answer.wait(expected + ANSWER_GRACE_MS);
          if (said === 'finished') {
            confirmed++;
            this.answers = true;
          } else if (said === 'refused') return { status: 'uncertain', done: i, error: new PrintError('refused') };
          else if (said === 'closed') return { status: 'uncertain', done: i, error: new PrintError('connection-lost') };
          else if (this.problem()) return { status: 'uncertain', done: i, error: this.problem()! };
          // It answered before and is now silent: something happened to this label.
          else if (this.answers) return { status: 'uncertain', done: i, error: new PrintError('no-answer') };
        }
      } catch (e) {
        return { status: started ? 'uncertain' : 'failed', done: i, error: e as PrintError };
      } finally {
        answer.stop();
      }
      progress(i + 1, 0);
      await this.sleep(SETTLE_MS);
    }
    return { status: confirmed === pages.length ? 'confirmed' : 'sent', done: pages.length };
  }
}
