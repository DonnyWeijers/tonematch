// A session with the FX100 over Web Serial (Bluetooth SPP): sync, open the editor and librarian streams, fetch the
// symbol table, handshake, read the live tone and set live parameters. Ported from Amplifree, see NOTICE.md.

import { sleep, waitFor } from '../../lib/dom.ts';
import { ascii, concat, crc32, fmtVer, hex, le32, pad4, u32, view } from './bytes.ts';
import { isAmpModel } from './models.ts';
import { AF, COMMANDS_ALLOWED, setParamAllowed } from './constants.ts';
import { bspParse, RsmcDecoder, rsmc, splitBsp, type RsmcFrame } from './frames.ts';
import { decodePreset, Records, symNames, symValid, type Param, type Rec, type Tone } from './records.ts';
import { AfStream, SEG } from './stream.ts';

/** What the session needs from the page: logging, the status line and a UI refresh. */
export interface SessionHooks {
  log(text: string): void;
  status(text: string, kind?: '' | 'ok' | 'err'): void;
  statusIsError(): boolean;
  ui(): void;
  event(block: string, param: string, value: number | boolean): void;
  /** Explanation shown when the browser has no Web Serial. */
  noSerialText(): string;
  /** Extra lines for the log about the browser (Firefox, ...). */
  browserNotes(): string[];
}

interface Service {
  aux: number;
  st: AfStream;
  rec: Records;
  lock: Promise<unknown>;
  waiter: ((r: Rec) => void) | null;
  /** Replies still due for commands that timed out. Replies come in order and carry no request id, so the next
   *  `owed` replies belong to those commands and are dropped; a new command waits until they have arrived. */
  owed: number;
  /** When the oldest of those replies became overdue: the link is given up LATE_MS later even when no new
   *  command comes along to notice. */
  owedSince: number;
  closed: boolean;
}

export interface SetItem {
  block: string;
  param: string;
  kind: 'b' | 'f';
  v: number | boolean;
  /** The page's live-editing generation the change was planned in. */
  gen?: number;
}

/** How long a command waits for the late replies of commands that timed out before it gives up on the link. */
const LATE_MS = 10000;
const OPEN_FAILED =
  'De Bluetooth-verbinding met de FX100 ging niet open. Meestal komt dat doordat (1) de FX100 nog verbonden is met een telefoon of iPad (de FX100 accepteert één bediening tegelijk): sluit daar de AMPLIFi Remote-app of zet Bluetooth op dat apparaat uit; of (2) de browser geen Bluetooth-toestemming heeft (Mac: Systeeminstellingen > Privacy en beveiliging > Bluetooth > Google Chrome aan). Zet daarna de FX100 uit en aan en probeer het opnieuw.';
const NO_ANSWER_CHECKS =
  'Controleer: (1) koos je in de lijst echt de FX100? (2) Is de FX100 nog verbonden met een telefoon of iPad met de AMPLIFi Remote-app? Verbreek die verbinding eerst. (3) Zet de FX100 uit en aan en probeer het opnieuw. Gebruik bij voorkeur Chrome of Edge.';

export class Amplifi {
  port: SerialPort | null = null;
  ready = false;
  running = false;
  tone: Tone | null = null;
  names: string[] = [];
  ids = new Map<string, number>();
  fw = 0;

  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private pending = new Map<string, SetItem>();
  private draining = false;
  get changing(): boolean { return this.draining || this.pending.size > 0; }
  private dec = new RsmcDecoder();
  private txSeq = 0;
  private rxSeq = 0;
  private peerAck = 0;
  private synced = false;
  private saw = false;
  private released = false;
  private lastRx = 0;
  private lastAckProgress = 0;
  private outQ: Promise<void> = Promise.resolve();
  /** Payloads waiting in outQ. */
  private queued = 0;
  private ed: Service | null = null;
  private lib: Service | null = null;
  private rxBytes = 0;
  private rxHead: Uint8Array = new Uint8Array(0);
  private keep: ReturnType<typeof setInterval> | undefined;
  private loggedAmp: string | null | undefined;
  private readonly hooks: SessionHooks;

  constructor(hooks: SessionHooks) {
    this.hooks = hooks;
  }

  async connect(): Promise<void> {
    const serial = navigator.serial;
    if (!serial) throw new Error(this.hooks.noSerialText());
    this.hooks.status('Kies de FX100 in de lijst van de browser…');
    try {
      this.port = await serial.requestPort({
        filters: [{ bluetoothServiceClassId: AF.SPP }],
        allowedBluetoothServiceClassIds: [AF.SPP],
      });
    } catch (e) {
      const err = e as Error;
      throw new Error(
        err.name === 'NotFoundError'
          ? 'Geen apparaat gekozen. Staat de FX100 aan en is hij gekoppeld in de Bluetooth-instellingen van de computer?'
          : err.message,
      );
    }
    this.hooks.ui();
    this.hooks.status('Verbinding openen…');
    const info: SerialPortInfo = this.port.getInfo?.() || {};
    this.hooks.log(
      'Gekozen poort: ' +
        (Object.keys(info).length
          ? Object.entries(info)
              .map(([k, v]) => k + '=' + (typeof v === 'number' ? '0x' + v.toString(16) : v))
              .join(', ')
          : 'geen details van de browser'),
    );
    if (info.bluetoothServiceClassId == null && info.usbVendorId != null) {
      this.hooks.log('Let op: dit is een USB-poort, niet de Bluetooth-verbinding van de FX100.');
    }
    for (const note of this.hooks.browserNotes()) this.hooks.log(note);
    try {
      await this.port.open({ baudRate: 115200 }); // required, but means nothing over Bluetooth
    } catch (e) {
      const err = e as Error;
      this.hooks.log('Openen mislukt: ' + err.name + ': ' + err.message);
      throw new Error(OPEN_FAILED);
    }
    this.writer = (this.port.writable as WritableStream<Uint8Array>).getWriter();
    this.dec = new RsmcDecoder();
    this.txSeq = 0;
    this.rxSeq = 0;
    this.peerAck = 0;
    this.synced = false;
    this.running = true;
    this.saw = false;
    this.released = false;
    this.lastRx = Date.now();
    this.lastAckProgress = Date.now();
    this.outQ = Promise.resolve();
    this.ed = null;
    this.lib = null;
    this.rxBytes = 0;
    this.rxHead = new Uint8Array(0);
    void this.readLoop();
    this.hooks.log('Poort geopend');
    // An earlier session may still be half open: end it first, then sync again
    this.raw(ascii('IAP x STOP'));
    await sleep(500);
    this.raw(ascii('IAP x OK'));
    await sleep(300);
    this.raw(ascii('IAP x START'));
    await sleep(600);
    this.hooks.status('Synchroniseren…');
    if (!(await this.sync())) {
      const txt = new TextDecoder('latin1').decode(this.rxHead).replace(/[^\x20-\x7e]/g, '.');
      this.hooks.log(
        this.rxBytes
          ? `Ontvangen: ${this.rxBytes} bytes, maar geen geldig AMPLIFi-bericht (${this.dec.bad} met een foute controlesom). Eerste bytes: ${hex(this.rxHead)} | ${txt}`
          : 'Ontvangen: niets. De gekozen poort gaf geen enkel antwoord.',
      );
      throw new Error(
        (this.rxBytes ? 'Er komt wel iets binnen, maar het is geen antwoord van een AMPLIFi. ' : 'De FX100 antwoordt niet. ') +
          NO_ANSWER_CHECKS,
      );
    }
    this.keep = setInterval(() => this.keepAlive(), 1000);
    await this.session();
  }

  private raw(b: Uint8Array): void {
    if (this.writer) {
      this.writer.write(b).catch((e: Error) => {
        if (this.running) this.fail('Schrijven naar de FX100 mislukt: ' + e.message);
      });
    }
  }

  private hb(): void {
    this.raw(rsmc(this.txSeq, this.rxSeq, (this.rxSeq + AF.WIN) & 255));
  }

  /** The FX100 does not restart at 0: take over its counters. It only talks after we send something. */
  private async sync(ms = 4000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      this.saw = false;
      this.hb();
      if (await waitFor(() => this.saw, 400)) {
        this.txSeq = this.peerAck;
        this.synced = true;
        this.hooks.log(`Gesynchroniseerd (tx ${this.txSeq}, rx ${this.rxSeq})`);
        return true;
      }
    }
    return false;
  }

  private async readLoop(): Promise<void> {
    const r = (this.port?.readable as ReadableStream<Uint8Array>).getReader();
    this.reader = r;
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (!value) continue;
        this.rxBytes += value.length;
        if (this.rxHead.length < 48) this.rxHead = concat(this.rxHead, value.subarray(0, 48 - this.rxHead.length));
        for (const f of this.dec.push(value)) this.onFrame(f);
      }
    } catch (e) {
      if (this.running) this.hooks.log('Lezen mislukt: ' + (e as Error).message);
    } finally {
      try {
        r.releaseLock();
      } catch {
        /* already released */
      }
      this.released = true;
    }
    if (this.running) this.fail('De verbinding met de FX100 is verbroken.');
  }

  private onFrame(f: RsmcFrame): void {
    this.lastRx = Date.now();
    if (f.ack !== this.peerAck || ((this.txSeq - f.ack) & 255) === 0) this.lastAckProgress = Date.now();
    this.peerAck = f.ack;
    if (!this.synced) this.rxSeq = f.seq;
    else if (f.p.length && f.seq === ((this.rxSeq + 1) & 255)) {
      this.rxSeq = f.seq;
      this.dispatch(f.p);
    } // a repeat or a gap: acknowledge again and the FX100 sends again
    this.hb(); // the amp only speaks when spoken to: answer every frame
    this.saw = true;
  }

  private dispatch(p: Uint8Array): void {
    const touched = new Set<Service>();
    for (const fr of splitBsp(p)) {
      const h = bspParse(fr);
      if (!h) continue;
      const svc = h.aux === AF.SRC_ED ? this.ed : h.aux === AF.SRC_LIB ? this.lib : null;
      if (!svc) continue;
      const r = svc.st.onFrame(fr);
      if (!r) continue;
      if (h.type === 1 && r.flags & SEG.CLOSED && !svc.closed) {
        svc.closed = true;
        this.hooks.log((svc === this.ed ? 'Editor' : 'Bibliotheek') + 'stroom gesloten door de FX100');
      }
      if (svc.st.broken) svc.closed = true;
      if (!r.bytes || !r.bytes.length) continue;
      touched.add(svc);
      for (const rec of svc.rec.feed(r.bytes)) this.route(svc, rec);
      if (svc.rec.broken) svc.closed = true;
    }
    for (const svc of touched) if (svc.st.needsAck()) this.enqueue(svc.st.ackSeg()); // otherwise the FX100 stops after 4 KB
  }

  private route(svc: Service, rec: Rec): void {
    if (rec.type === 1) {
      if (svc.owed > 0) {
        svc.owed--;
        this.hooks.log('Laat antwoord van de FX100 genegeerd (hoort bij een eerdere opdracht).');
        return;
      }
      if (svc.waiter) {
        const w = svc.waiter;
        svc.waiter = null;
        w(rec);
      }
      return;
    }
    if (svc === this.ed && (rec.type === 2 || rec.type === 4) && rec.data.length >= 16) {
      const d = view(rec.data);
      const block = this.names[d.getInt32(0, true)];
      const param = this.names[d.getInt32(4, true)];
      const type = d.getInt32(8, true);
      if (!block || !param || (type !== 3 && type !== 4)) return;
      const value = type === 3 ? !!d.getInt32(12, true) : d.getFloat32(12, true);
      this.hooks.event(block, param, value);
    }
  }

  private enqueue(p: Uint8Array): void {
    this.queued++;
    this.outQ = this.outQ.then(() => this.sendPayload(p)).catch(() => {}).finally(() => { this.queued--; });
  }

  /** Nothing waits in the send queue and the RSMC window has room: a payload enqueued now leaves at once. */
  private canSendNow(): boolean {
    return this.queued === 0 && ((this.txSeq - this.peerAck) & 255) < AF.WIN - 1;
  }

  /** Never more than the window of 8 frames beyond the last acknowledgement. */
  private async sendPayload(p: Uint8Array): Promise<void> {
    if (!(await waitFor(() => ((this.txSeq - this.peerAck) & 255) < AF.WIN - 1 || !this.running, 3000))) {
      this.fail('De FX100 bevestigt niets meer.');
      return;
    }
    if (!this.running) return;
    this.txSeq = (this.txSeq + 1) & 255;
    this.raw(rsmc(this.txSeq, this.rxSeq, (this.rxSeq + AF.WIN) & 255, pad4(p)));
  }

  private async streamWrite(svc: Service, data: Uint8Array, ms = 10000): Promise<boolean> {
    let off = 0;
    const end = Date.now() + ms;
    while (off < data.length) {
      if (!this.running) return false;
      const n = Math.min(data.length - off, svc.st.credit(), svc.st.maxSeg());
      if (n > 0) {
        this.enqueue(svc.st.dataSeg(data.subarray(off, off + n)));
        off += n;
        continue;
      }
      if (Date.now() > end) {
        this.hooks.log('De FX100 geeft geen ruimte om te sturen');
        return false;
      }
      await sleep(10);
    }
    return true;
  }

  /** ED_SET_PARAM arguments {block, param, type, value}: only what setParamAllowed() lists. */
  private setAllowed(svc: Service, args: Uint8Array): boolean {
    if (svc !== this.ed || args.length !== 16) return false;
    const d = view(args);
    const block = this.names[d.getInt32(0, true)] ?? '';
    const param = this.names[d.getInt32(4, true)] ?? '';
    const type = d.getInt32(8, true);
    if (type === 3) {
      const raw = d.getInt32(12, true);
      return (raw === 0 || raw === 1) && setParamAllowed(block, param, 'b', raw === 1);
    }
    return type === 4 && setParamAllowed(block, param, 'f', d.getFloat32(12, true));
  }

  /** One command at a time per service; replies arrive in order. Resolves null on a timeout. `ready`: asked right
   *  before the bytes leave, after every wait (late replies, room to send); false rejects without sending. */
  private call(
    svc: Service | null, cmd: number, args: Uint8Array = new Uint8Array(0), ms = 4000, ready?: () => boolean,
  ): Promise<Rec | null> {
    if (!svc) return Promise.reject(new Error('Niet verbonden met de FX100.'));
    if (!COMMANDS_ALLOWED[svc.aux]?.has(cmd)) {
      return Promise.reject(
        new Error('Opdracht ' + cmd + ' is geblokkeerd: ToneMatch stuurt alleen lees- en live-opdrachten.'),
      );
    }
    if (cmd === AF.ED_LOAD_MODEL && (svc !== this.ed || args.length !== 8 ||
        le32(args) !== this.ids.get('Amp') || !isAmpModel(this.names[le32(args, 4)] ?? ''))) {
      return Promise.reject(new Error('Alleen een bekend versterkermodel in Amp is toegestaan.'));
    }
    if (cmd === AF.ED_SET_PARAM && !this.setAllowed(svc, args)) {
      return Promise.reject(new Error('Deze instelling stuurt ToneMatch niet: alleen Drive, EQ en de mix en aan/uit van FX1-4.'));
    }
    const run = svc.lock.then(async () => {
      if (svc.closed || !this.running) return null;
      if (svc.owed > 0) {
        // Wait for the late replies; one that takes this long means the FX100 is stuck: start over.
        if (!(await waitFor(() => svc.owed === 0 || !this.running, LATE_MS))) {
          this.fail('De FX100 antwoordt te laat. Verbind opnieuw.');
          return null;
        }
        if (!this.running) return null;
      }
      const msg = concat(u32(cmd), u32(args.length), args);
      if (ready) {
        // every wait comes before the check: room in the stream, then an empty send queue and room in the RSMC
        // window, so that nothing holds the bytes between the check and the moment they leave
        if (!(await waitFor(() => !this.running || svc.st.credit() >= msg.length, 10000))) {
          throw new Error('De FX100 geeft geen ruimte om te sturen; niet verstuurd.');
        }
        if (!(await waitFor(() => !this.running || this.canSendNow(), 3000))) {
          throw new Error('De FX100 bevestigt niets; niet verstuurd.');
        }
        if (!this.running) return null;
        if (!ready()) throw new Error('niet verstuurd: de toon is niet meer bevestigd.');
      }
      let w!: (r: Rec) => void;
      const got = new Promise<Rec>((resolve) => {
        w = resolve;
      });
      svc.waiter = w;
      if (!(await this.streamWrite(svc, msg))) {
        svc.waiter = null;
        return null;
      }
      const r = await Promise.race([got, sleep(ms).then(() => null)]);
      if (!r) {
        svc.waiter = null;
        if (svc.owed++ === 0) svc.owedSince = Date.now();
      }
      return r;
    });
    svc.lock = run.catch(() => {});
    return run;
  }

  private async session(): Promise<void> {
    const mk = (aux: number): Service => ({
      aux,
      st: new AfStream(aux),
      rec: new Records(),
      lock: Promise.resolve(),
      waiter: null,
      owed: 0,
      owedSince: 0,
      closed: false,
    });
    const ed = (this.ed = mk(AF.ED));
    const lib = (this.lib = mk(AF.LIB));
    lib.rec.skip = 4; // the librarian starts with a 4-byte version word
    this.hooks.status('Sessie openen…');
    this.enqueue(ed.st.connectSeg());
    this.enqueue(lib.st.connectSeg());
    if (!(await waitFor(() => ed.st.connected && lib.st.connected, 4000))) {
      throw new Error('De FX100 nam de verbinding niet aan. Zet hem uit en aan en probeer het opnieuw.');
    }
    if (!(await this.streamWrite(lib, new Uint8Array([1, 0, 0, 0]))) || !(await waitFor(() => lib.rec.skip === 0, 4000))) {
      throw new Error('De presetdienst van de FX100 antwoordt niet.');
    }
    if (!(await this.call(lib, AF.GET_VERSION))) throw new Error('De FX100 antwoordt niet.');
    this.hooks.status('Symbolentabel ophalen…');
    const sz = await this.call(lib, AF.GET_SYM_SIZE);
    const want = sz && sz.data.length >= 4 ? le32(sz.data) : 0;
    if (want < 64 || want > 500000) throw new Error('De FX100 gaf de grootte van zijn symbolentabel niet door.');
    const tr = await this.call(lib, AF.GET_SYM, undefined, 60000);
    if (!tr) throw new Error('Het ophalen van de symbolentabel duurde te lang.');
    const raw = tr.data.length === want + 4 ? tr.data.slice(4) : tr.data; // the reply may start with a result word
    if (!symValid(raw)) {
      throw new Error(`Ongeldige symbolentabel ontvangen (${tr.data.length} bytes, verwacht ${want}).`);
    }
    this.names = symNames(raw);
    this.ids = new Map(this.names.map((n, i) => [n, i]));
    this.loggedAmp = undefined;
    this.hooks.log(
      'Parameters met drive/gain in de naam: ' +
        (this.names
          .filter((n) => /drive|gain/i.test(n) && /State$/.test(n))
          .map((n) => n.replace(/State$/, ''))
          .join(', ') || 'geen'),
    );
    if (!this.ids.has('Amp') || !this.ids.has('GuitarProc')) {
      throw new Error('Dit lijkt geen AMPLIFi: de symbolentabel kent geen Amp en GuitarProc.');
    }
    const crc = u32(crc32(raw));
    const lh = await this.call(lib, AF.HANDSHAKE, crc);
    if (!lh || le32(lh.data) !== 0) {
      throw new Error('De FX100 weigerde de handshake' + (lh ? ' (' + le32(lh.data) + ')' : '') + '.');
    }
    const ev = await this.call(ed, AF.GET_VERSION);
    if (!ev || ev.data.length < 4) throw new Error('De editordienst van de FX100 antwoordt niet.');
    this.fw = le32(ev.data) >>> 0;
    this.hooks.log('Firmware ' + fmtVer(this.fw) + ', ' + this.names.length + ' symbolen');
    if (this.fw < AF.MIN_FW) {
      throw new Error('Firmware ' + fmtVer(this.fw) + ' is te oud. Werk de FX100 eerst bij met Line 6 Updater.');
    }
    const eh = await this.call(ed, AF.HANDSHAKE, crc);
    if (!eh || le32(eh.data) !== 0) throw new Error('De editordienst van de FX100 weigerde de handshake.');
    // read-only, as the official app does when it starts
    await this.call(ed, AF.ED_DIRTY);
    await this.call(ed, AF.ED_FBV);
    this.ready = true;
    await this.readLive();
  }

  /** Reads the live tone (preset -1). */
  async snapshot(): Promise<Tone> {
    if (!this.ready) throw new Error('Niet verbonden met de FX100.');
    const r = await this.call(this.lib, AF.LIB_GET_PRESET, u32(-1), 10000);
    if (!r || le32(r.data) !== 0 || r.data.length <= 4) throw new Error('De live toon van de FX100 kon niet gelezen worden.');
    return decodePreset(r.data.slice(4), this.names);
  }

  async readLive(): Promise<Tone> {
    const tone = await this.snapshot();
    this.tone = tone;
    this.hooks.log(
      'Live toon "' + tone.name + '": ' + tone.blocks.map((b) => b.symbol + (b.flow ? ' ' + b.flow : '')).join(', '),
    );
    const amp = tone.blocks.find((b) => b.symbol === 'Amp');
    const fmt = (p: Param) =>
      p.type === 3 ? (+(p.f as number)).toFixed(2) : p.type === 1 ? (p.i ? 'aan' : 'uit') : String(p.i);
    if (amp && amp.flow !== this.loggedAmp) {
      this.loggedAmp = amp.flow;
      this.hooks.log(
        'Amp-parameters (' +
          (amp.flow || '?') +
          '): ' +
          (Object.entries(amp.params)
            .map(([k, p]) => k.replace(/State$/, '') + ' ' + fmt(p))
            .join(', ') || 'geen'),
      );
    }
    this.hooks.ui();
    return tone;
  }

  /** Change only the live Amp. Never write parameters using the old model's layout. */
  async loadAmp(model: string): Promise<Tone> {
    const block = this.ids.get('Amp');
    const id = this.ids.get(model);
    const amp = this.tone?.blocks.find((b) => b.symbol === 'Amp');
    if (!this.ready || !amp || block == null || id == null || !isAmpModel(model)) {
      throw new Error('Versterkermodel niet beschikbaar op deze FX100.');
    }
    if (this.draining) throw new Error('Wacht tot de laatste knopwijziging is verwerkt en probeer opnieuw.');
    this.hooks.log('Live versterker: ' + amp.flow + ' → ' + model);
    this.tone = null;
    const r = await this.call(this.ed, AF.ED_LOAD_MODEL, concat(u32(block), u32(id)), 5000);
    if (!r || r.data.length < 4 || le32(r.data) !== 0) {
      throw new Error('Modelwissel niet bevestigd. Lees de toon opnieuw.');
    }
    await sleep(350);
    const back = await this.readLive();
    if (back.blocks.find((b) => b.symbol === 'Amp')?.flow !== model) {
      throw new Error('Ander model teruggelezen. Geen knopwaarden verstuurd.');
    }
    return back;
  }

  /** SetDspModelParam {block, parameter, type, value}: type 3 = on/off, 4 = number. */
  async setParam(block: string, param: string, kind: 'b' | 'f', v: number | boolean, ready?: () => boolean): Promise<boolean> {
    const s = this.ids.get(block);
    const p = this.ids.get(param);
    if (s == null || p == null) {
      this.hooks.log('Onbekend op deze FX100: ' + block + '.' + param);
      return false;
    }
    const a = new Uint8Array(16);
    const d = view(a);
    d.setInt32(0, s, true);
    d.setInt32(4, p, true);
    if (kind === 'b') {
      d.setInt32(8, 3, true);
      d.setInt32(12, v ? 1 : 0, true);
    } else {
      d.setInt32(8, 4, true);
      d.setFloat32(12, v as number, true);
    }
    let r: Rec | null;
    try {
      r = await this.call(this.ed, AF.ED_SET_PARAM, a, 2500, ready);
    } catch (e) {
      this.hooks.log(`${block}.${param}: ${(e as Error).message}`);
      return false;
    }
    const ok = !!r && le32(r.data) === 0;
    this.hooks.log(
      `${block}.${param} = ${kind === 'b' ? (v ? 'aan' : 'uit') : (v as number).toFixed(3)}: ${ok ? 'ok' : r ? 'geweigerd (' + le32(r.data) + ')' : 'geen antwoord'}`,
    );
    return ok;
  }

  /** Asked right before each queued live change leaves, after any wait for late replies or room to send; false
   *  drops it. The page uses it to check that the tone is still the confirmed one at that moment. */
  liveCheck: ((it: SetItem) => boolean) | null = null;
  /** After each queued live change: whether it left (liveCheck said yes) and whether the FX100 confirmed it. */
  liveDone: ((it: SetItem, sent: boolean, ok: boolean) => void) | null = null;

  /** Drops live changes that were not sent yet. */
  cancelLive(): void {
    this.pending.clear();
  }

  /** Live changes: only the newest value per knob is sent. */
  queue(it: SetItem): void {
    this.pending.set(it.block + '.' + it.param, it);
    if (!this.draining) void this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.pending.size && this.ready) {
        const [k, it] = this.pending.entries().next().value as [string, SetItem];
        this.pending.delete(k);
        const check = this.liveCheck;
        let sent = !check;
        const ok = await this.setParam(it.block, it.param, it.kind, it.v, check ? () => (sent = check(it)) : undefined);
        this.liveDone?.(it, sent, ok);
      }
    } finally {
      this.draining = false;
    }
  }

  private keepAlive(): void {
    if (!this.running) return;
    for (const s of [this.ed, this.lib]) {
      if (s && s.st.connected && !s.closed) this.enqueue(s.st.heartbeatSeg()); // the FX100 closes a silent stream
    }
    for (const s of [this.ed, this.lib]) {
      if (s && s.owed > 0 && Date.now() - s.owedSince > LATE_MS) {
        this.fail('De FX100 antwoordt te laat. Verbind opnieuw.');
        return;
      }
    }
    const quiet = Date.now() - this.lastRx;
    if (quiet > 2500) this.hb();
    if (quiet > 10000 || (((this.txSeq - this.peerAck) & 255) > 0 && Date.now() - this.lastAckProgress > 10000)) {
      this.fail('De FX100 antwoordt niet meer.');
    } else if (this.ready && (this.ed?.closed || this.lib?.closed)) this.fail('De FX100 sloot de verbinding. Verbind opnieuw.');
  }

  private fail(msg: string): void {
    if (!this.running && !this.port) return;
    this.hooks.log(msg);
    this.hooks.status(msg, 'err');
    void this.disconnect();
  }

  async disconnect(): Promise<void> {
    const was = this.running;
    this.running = false;
    this.ready = false;
    clearInterval(this.keep);
    this.pending.clear();
    if (was && this.writer) {
      try {
        await Promise.race([this.writer.write(ascii('IAP x STOP')), sleep(300)]);
      } catch {
        /* the link is already gone */
      }
    }
    try {
      await this.reader?.cancel();
    } catch {
      /* already cancelled */
    }
    await waitFor(() => this.released || !this.reader, 1000);
    try {
      this.writer?.releaseLock();
    } catch {
      /* already released */
    }
    try {
      await this.port?.close();
    } catch {
      /* already closed */
    }
    this.port = null;
    this.writer = null;
    this.reader = null;
    if (was && !this.hooks.statusIsError()) this.hooks.status('Verbinding verbroken.');
    this.hooks.log('Verbinding gesloten');
    this.hooks.ui();
  }
}
