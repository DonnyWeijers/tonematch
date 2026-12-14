// Randomised stress test of live editing (#40, #64) against the simulated Kemper and FX100, on a fake clock.
//
// Each run picks a seed, then plays a long random schedule: knob turns and switches, rig or tone changes on the device
// (reported or silent), slow, late, lost and refused replies, an unplugged input, a live check that is switched off,
// a send or a tone read running alongside all of that, a new rig chosen. The simulators log every write that reaches
// them and every question the app asked (the Kemper's numbered, so an answer is matched to its question); afterwards
// one rule is checked for every write: it may only reach the rig or tone the app had just confirmed. A fixed opening
// makes sure each run edits live at least once.
//
//   STRESS_SEEDS=20 STRESS_STEPS=1000 npx playwright test stress   more and longer runs
//   STRESS_SEED=1234 npx playwright test stress                     one seed again (printed when a run fails)
//
// The schedule and the page's Math.random come from the seed and time only moves when the test moves it, so a seed
// replays the same run.
import { expect, test, type Page } from '@playwright/test';
import { open } from './fixtures.ts';

const SEEDS = process.env.STRESS_SEED ? [Number(process.env.STRESS_SEED)] : seeds(Number(process.env.STRESS_SEEDS || 4));
const STEPS = Number(process.env.STRESS_STEPS || 600);

/** New seeds every run. The main process lists the tests first and its workers inherit its environment, so they
 *  get the same base and the same test titles. */
function seeds(n: number): number[] {
  process.env.STRESS_BASE ||= String(Date.now() % 100000);
  return Array.from({ length: n }, (_, i) => Number(process.env.STRESS_BASE) * 10 + i);
}

/** mulberry32: the same small generator in the test and in the page. */
const RNG = `(seed) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }`;
const rngOf = (seed: number): (() => number) => (0, eval)(RNG)(seed);

class Run {
  readonly page: Page;
  readonly seed: number;
  readonly rnd: () => number;
  /** What the test did, with page times: printed when a write breaks the rule. */
  readonly actions: { t: number; a: string }[] = [];
  constructor(page: Page, seed: number) {
    this.page = page;
    this.seed = seed;
    this.rnd = rngOf(seed ^ 0x5eed);
  }
  int(n: number): number { return Math.floor(this.rnd() * n) }
  pick<T>(xs: readonly T[]): T { return xs[this.int(xs.length)] }
  weighted<T extends string>(w: Record<T, number>): T {
    const total = Object.values<number>(w).reduce((s, x) => s + x, 0);
    let r = this.rnd() * total;
    for (const [k, x] of Object.entries<number>(w)) if ((r -= x) < 0) return k as T;
    return Object.keys(w)[0] as T;
  }
  now(): Promise<number> { return this.page.evaluate(() => Date.now()) }
  async note(a: string): Promise<void> { this.actions.push({ t: await this.now(), a }) }
  tick(ms: number): Promise<void> { return this.page.clock.runFor(ms) }
  /** Moves time on in steps until fn holds in the page. */
  async until(fn: () => boolean, max = 30_000, step = 100): Promise<void> {
    for (let waited = 0; ; waited += step) {
      if (await this.page.evaluate(fn)) return;
      if (waited >= max) throw new Error('timed out (' + max + ' ms page time) waiting for ' + fn.toString());
      await this.tick(step);
    }
  }
  click(id: string): Promise<boolean> {
    return this.page.evaluate((id) => {
      const el = document.getElementById(id) as HTMLButtonElement | HTMLInputElement;
      if (el.disabled || el.closest('[inert]')) return false;
      el.click();
      return true;
    }, id);
  }
  /** A knob turned by one step, as a user can: not while the knobs are locked. */
  async knob(): Promise<void> {
    const ids = await this.page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('#groups input.sr')].map((e) => e.id));
    const id = this.pick(ids);
    const d = this.rnd() < 0.5 ? -0.1 : 0.1;
    await this.page.evaluate(([id, d]) => {
      const el = document.getElementById(id as string) as HTMLInputElement;
      if (el.disabled || el.closest('[inert]')) return;
      el.value = String(Math.min(10, Math.max(0, Math.round((+el.value + (d as number)) * 10) / 10)));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, [id, d] as const);
    await this.note('knob ' + id);
  }
  async toggle(): Promise<void> {
    const n = await this.page.evaluate(() => document.querySelectorAll('#groups [data-g]').length);
    const i = this.int(n);
    await this.page.evaluate((i) => {
      const el = document.querySelectorAll<HTMLInputElement>('#groups [data-g]')[i];
      if (!el.disabled && !el.closest('[inert]')) el.click();
    }, i);
    await this.note('switch ' + i);
  }
  /** Short pauses mostly, now and then one past the 1.5-2 s confirmation interval. */
  async wait(): Promise<void> {
    const ms = this.rnd() < 0.7 ? this.int(400) : 400 + this.int(3600);
    await this.note('wait ' + ms);
    await this.tick(ms);
  }
  live(): Promise<boolean> { return this.page.evaluate(() => (document.getElementById('live') as HTMLInputElement).checked) }
  async liveOn(): Promise<void> {
    if (!(await this.live())) { await this.click('live'); await this.note('live on') }
  }
  /** Fills the search and picks the first song, without real time. */
  async search(): Promise<void> {
    await this.page.evaluate(() => {
      const term = document.getElementById('term') as HTMLInputElement;
      term.value = 'Sultans of Swing Dire Straits';
      term.dispatchEvent(new Event('input', { bubbles: true }));
      (document.getElementById('goBtn') as HTMLButtonElement).click();
    });
    await this.until(() => !!document.querySelector('#cands button'));
    await this.page.evaluate(() => (document.querySelector('#cands button') as HTMLButtonElement).click());
    await this.until(() => !(document.getElementById('result') as HTMLElement).hidden && (document.getElementById('result') as HTMLElement).offsetParent !== null);
  }
}

async function start(page: Page, seed: number, device: { kemper?: boolean; fx100?: Record<string, unknown> }): Promise<{ run: Run; errors: string[] }> {
  await page.addInitScript(({ rng, seed }) => { Math.random = (0, eval)(rng)(seed) }, { rng: RNG, seed });
  await page.clock.install({ time: new Date('2026-06-01T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-06-01T12:00:01Z'));
  const errors = await open(page, device);
  return { run: new Run(page, seed), errors };
}

function report(run: Run, what: string, trace: { t: number; k: string }[], at: number): string {
  const near = (t: number) => t > at - 8000 && t <= at + 500;
  return [
    `seed ${run.seed}: ${what}`,
    'replay: STRESS_SEED=' + run.seed + ' npx playwright test stress',
    'device, last 8 s:', ...trace.filter((e) => near(e.t)).map((e) => '  ' + (e.t - at) + ' ' + JSON.stringify(e)),
    'test, last 8 s:', ...run.actions.filter((e) => near(e.t)).map((e) => '  ' + (e.t - at) + ' ' + e.a),
  ].join('\n');
}

/** The device's trace with the test's own marks in between, each at the point of the trace where it was made
 *  (n = the trace's length then): times alone cannot order what happened in the same millisecond. */
function merge<E, M extends { n: number }>(trace: E[], marks: M[]): (E | M)[] {
  const out: (E | M)[] = [];
  trace.forEach((e, i) => { out.push(...marks.filter((m) => m.n === i), e) });
  return [...out, ...marks.filter((m) => m.n >= trace.length)];
}

// ---------- Kemper ----------

type KEvent = { t: number; k: string; rig?: string; name?: string; asked?: number; reported?: boolean; id?: number };
const KEMPER_CONFIRM_MS = 2000; // CONFIRM_MS in src/devices/kemper.ts
const KEMPER_REPLY_MS = 900; // askString's timeout for a rig check

/**
 * Walks the Stage's trace in order. A rig question confirms the chosen rig when the Stage answered *that* question in
 * time with the chosen rig's name, and nothing voided it meanwhile: a refused message, an unplugged cable, another rig
 * chosen, or a rig change the Stage reported (to another rig than the chosen one). For every parameter write:
 *  - the newest question before it confirmed the chosen rig (no write while a question is out, none on a late
 *    answer, none on an answer to an older question), asked at most CONFIRM_MS before the write;
 *  - nothing voided that confirmation since;
 *  - the write landed on the chosen rig, or the rig changed after the question without a message, or with one still on
 *    its way (the accepted window of at most CONFIRM_MS that #40 describes).
 */
function checkKemper(trace: KEvent[], targets: { t: number; n: number; name: string }[]): { what: string; at: number } | null {
  const ev = merge(trace, targets.map((x) => ({ ...x, k: 'target' }))) as KEvent[];
  let target = '';
  let ask: { id: number; t: number; void: boolean } | null = null;
  let ok: { id: number; asked: number } | null = null;
  let why = 'no rig check before it';
  let unplugged = false;
  let silentChange = -Infinity;
  const voided = (reason: string) => { ok = null; why = reason; if (ask) ask.void = true };
  for (const e of ev) {
    if (e.k === 'target') { target = e.name as string; voided('another rig was chosen since the last check') }
    else if (e.k === 'ask') { ask = { id: e.id as number, t: e.t, void: false }; ok = null; why = 'written while a rig question was out' }
    else if (e.k === 'reply') {
      if (!ask || e.id !== ask.id) continue; // an answer to an older question: never a confirmation
      if (e.t - ask.t > KEMPER_REPLY_MS) { why = 'only a late answer to the last question'; continue }
      if (ask.void) continue;
      if (e.name !== target) { why = 'the last check named "' + e.name + '", the chosen rig is "' + target + '"'; continue }
      ok = { id: ask.id, asked: ask.t };
    }
    else if (e.k === 'foot') silentChange = e.t; // a reported change is a silent one until its message arrives
    else if (e.k === 'reported') { if (ev.findLast((x) => x.k === 'foot' && x.t <= e.t)?.rig !== target) voided('the Stage reported a rig change') }
    else if (e.k === 'refused') voided('a message was refused');
    else if (e.k === 'unplug') { unplugged = true; voided('the cable was pulled') }
    else if (e.k === 'plug') unplugged = false;
    else if (e.k === 'write') {
      const bad = (what: string) => ({ what: 'write to "' + e.rig + '": ' + what, at: e.t });
      const c = ok as { id: number; asked: number } | null;
      if (!c) return bad(why);
      if (e.t - c.asked > KEMPER_CONFIRM_MS) return bad('the rig was asked ' + (e.t - c.asked) + ' ms before');
      if (unplugged) return bad('the cable is pulled');
      if (e.rig !== target && silentChange < c.asked) return bad('the rig was not the chosen one when it was asked');
    }
  }
  return null;
}

for (const seed of SEEDS) {
  test(`stress: Kemper live editing, seed ${seed}`, async ({ page }) => {
    test.setTimeout(600_000);
    const { run, errors } = await start(page, seed, { kemper: true });
    const K = (fn: string) => page.evaluate(fn);
    await run.click('midiBtn');
    await run.until(() => /Verbonden/.test(document.getElementById('midiStatus')!.textContent!));
    await run.click('testBtn');
    await run.until(() => /Actieve rig/.test(document.getElementById('midiStatus')!.textContent!));
    await run.search();
    await page.evaluate(() => { (document.getElementById('pTo') as HTMLInputElement).value = '1' });
    await run.click('scanBtn');
    await run.until(() => document.querySelectorAll('#rigList .rigrow').length === 5);
    const targets: { t: number; n: number; name: string }[] = [];
    const choose = async (slot: number) => {
      const n = await page.evaluate((s) => {
        (document.querySelector(`#rigList [data-p="0:${s}"]`) as HTMLButtonElement).click();
        return (window as any).__kemper.trace.length;
      }, slot);
      targets.push({ t: await run.now(), n, name: 'Rig P1-' + slot });
      await run.note('choose Rig P1-' + slot);
    };
    await choose(3);
    await run.click('selBtn');
    await run.until(() => /Rig geladen/.test(document.getElementById('scanSt')!.textContent!), 10_000);
    await run.liveOn();
    // a fixed opening that always edits live, whatever the random part does later
    const before = await page.evaluate(() => (window as any).__kemper.trace.length);
    for (let i = 0; i < 5; i++) { await run.knob(); await run.tick(300) }
    const opening = (await page.evaluate((n) => (window as any).__kemper.trace.slice(n), before)) as KEvent[];
    expect(opening.filter((e) => e.k === 'write').length).toBeGreaterThan(0);
    let unplugged = false;

    for (let step = 0; step < STEPS; step++) {
      const a = run.weighted({
        knob: 30, toggle: 4, wait: 15, footSilent: 4, footReported: 2, delay: 4, silent: 1, other: 1, refuse: 1,
        unplug: 1, heal: 6, load: 6, liveOn: 8, liveOff: 1, send: 1, choose: 1, lateThenLoad: 2, footMidCheck: 2,
      });
      switch (a) {
        case 'knob': await run.knob(); break;
        case 'toggle': await run.toggle(); break;
        case 'wait': await run.wait(); break;
        case 'footSilent': case 'footReported': {
          const slot = 1 + run.int(5);
          await K(`__kemper.foot(${slot}, ${a === 'footReported'})`);
          await run.note(a + ' ' + slot);
          break;
        }
        case 'delay': {
          // 0.9 s is the timeout: answers either well before it or late; never later than the 3 s quiet time after it
          const ms = run.pick([5, 5, 50, 300, 700, 1300, 2500]);
          await K(`__kemper.nameDelay = ${ms}`);
          await run.note('nameDelay ' + ms);
          break;
        }
        case 'silent': await K('__kemper.silent = true'); await run.note('silent'); break;
        case 'other': await K(`__kemper.otherName = 'Rig P1-${1 + run.int(5)}'`); await run.note('other input answers'); break;
        case 'refuse': await K('__kemper.failSend = true'); await run.note('output refuses'); break;
        case 'unplug': if (!unplugged) { await K('__kemper.unplug()'); unplugged = true; await run.note('unplug') } break;
        case 'heal':
          await K('Object.assign(__kemper, { nameDelay: 5, silent: false, otherName: undefined, failSend: false })');
          if (unplugged) { await K('__kemper.plug()'); unplugged = false }
          await run.note('heal');
          break;
        case 'load': if (await run.click('selBtn')) await run.note('load chosen rig'); break;
        case 'footMidCheck': {
          // the Stage reports a rig change while the app's rig question is out (its answer names the rig it had)
          await K('__kemper.nameDelay = 300');
          await run.note('nameDelay 300');
          if (run.rnd() < 0.5) {
            await run.tick(2100);
            await run.knob(); // a live check
            await run.tick(20 + run.int(200));
          } else {
            if (await run.click('selBtn')) await run.note('load chosen rig'); // the load's check
            await run.tick(100 + run.int(250));
          }
          const slot = 1 + run.int(5);
          await K(`__kemper.foot(${slot}, true)`);
          await run.note('footReported ' + slot);
          break;
        }
        case 'lateThenLoad': {
          // a live check that times out, its answer still on the way while the rig is loaded again
          await K('__kemper.nameDelay = 2500');
          await run.note('nameDelay 2500');
          await run.tick(2000 + run.int(300));
          await run.knob();
          await run.tick(900 + run.int(900));
          if (run.rnd() < 0.5) { await K('__kemper.nameDelay = 5'); await run.note('nameDelay 5') }
          if (await run.click('selBtn')) await run.note('load chosen rig');
          break;
        }
        case 'liveOn': await run.liveOn(); break;
        case 'liveOff': if (await run.live()) { await run.click('live'); await run.note('live off') } break;
        case 'send': if (await run.click('sendBtn')) await run.note('send'); break;
        case 'choose': {
          const current = Number(targets.at(-1)!.name.slice(-1));
          const busy = await page.evaluate(() => (document.getElementById('rigList') as HTMLElement).inert);
          if (!busy) await choose(1 + ((current + run.int(4)) % 5));
          break;
        }
      }
      await run.tick(run.int(run.rnd() < 0.8 ? 150 : 600));
    }
    await run.tick(20_000); // let a running send finish
    const trace = (await page.evaluate(() => (window as any).__kemper.trace)) as KEvent[];
    const v = checkKemper(trace, targets);
    expect(v && report(run, v.what, trace, v.at)).toBeNull();
    const writes = trace.filter((e) => e.k === 'write').length;
    console.log(`Kemper seed ${seed}: ${STEPS} steps, ${writes} writes checked, ${trace.filter((e) => e.k === 'reply').length} rig checks`);
    expect(errors).toEqual([]);
  });
}

// ---------- FX100 ----------

type FEvent = { t: number; k: string; tone: string; par?: string; blk?: string; v?: number; asked?: number };
type FMark = { t: number; n: number; k: 'target' | 'send' | 'sent' | 'foreign' | 'liveon' | 'liveoff'; tone?: string; asked?: number };
const FX_CONFIRM_MS = 1500; // CONFIRM_MS in src/devices/amplifi/fx100.ts
/** A read's answer and a write each take a few Bluetooth frames on the way: the app sees a read later than the amp
 *  produced it, and a write arrives later than the app sent it. */
const FX_TRANSIT_MS = 400;

/**
 * Walks the amp's trace with the test's marks in order. The target is the tone the app adopted ("Lees toon" or a
 * send that finished). A live write (outside a send) must:
 *  - follow a read of the target tone asked at most CONFIRM_MS (plus transit) before it, and after live editing was
 *    last switched on (switching it on starts over);
 *  - land on the target tone, or the tone changed on the amp without a message after that read (the accepted window);
 *  - not come later than the transit time after a read of another tone or a knob turned on the amp while live
 *    editing was on, until a tone is adopted again; a read of another tone does not count when live editing was
 *    switched off while it was on the way (the app drops it);
 *  - not come later than the transit time after live editing was switched off.
 * A write during a send must follow a read asked after the send started, at most CONFIRM_MS (plus transit) before it,
 * and land on the tone the send read first and planned for (or on a tone changed without a message after the newest
 * read).
 */
function checkFx(trace: FEvent[], marks: FMark[]): { what: string; at: number } | null {
  const ev = merge(trace, marks.map((m) => ({ ...m, tone: m.tone ?? '' }))) as FEvent[];
  let target = '';
  let good = -Infinity;
  let stop = Infinity;
  let on = -Infinity;
  let off = -Infinity;
  let change = -Infinity;
  let send: number | null = null;
  let sendRead: FEvent | null = null;
  let sendTone = '';
  for (const [i, e] of ev.entries()) {
    if (e.k === 'target') { target = e.tone; stop = Infinity; good = e.asked as number }
    else if (e.k === 'send') { send = e.t; sendRead = null; sendTone = '' }
    else if (e.k === 'sent') send = null;
    else if (e.k === 'liveon') on = e.t;
    else if (e.k === 'liveoff') off = e.t;
    else if (e.k === 'change') change = e.t;
    else if (e.k === 'foreign') stop = Math.min(stop, e.t);
    else if (e.k === 'read') {
      if (send != null && (e.asked as number) >= send) { sendRead = e; sendTone ||= e.tone }
      if (e.tone === target) { if ((e.asked as number) >= on) good = Math.max(good, e.asked as number) }
      else {
        const dropped = ev.slice(i + 1).some((x) => x.k === 'liveoff' && x.t <= e.t + FX_TRANSIT_MS) || off >= (e.asked as number);
        if (!dropped) stop = Math.min(stop, e.t);
      }
    }
    else if (e.k === 'set') {
      const bad = (what: string) => ({ what: `${send != null ? 'send' : 'live'} write ${e.blk}.${e.par} to "${e.tone}": ` + what, at: e.t });
      if (send != null) {
        const r = sendRead as FEvent | null;
        if (!r) return bad('no tone read since the send started');
        if (e.t - (r.asked as number) > FX_CONFIRM_MS + FX_TRANSIT_MS) return bad('the send read the tone ' + (e.t - (r.asked as number)) + ' ms before');
        if (e.tone !== sendTone && change < (r.asked as number)) return bad('the send planned for "' + sendTone + '"');
        continue;
      }
      if (!target) return bad('before any tone was read');
      if (e.t - good > FX_CONFIRM_MS + FX_TRANSIT_MS) return bad('the last confirming read took the tone ' + (e.t - good) + ' ms before');
      if (e.tone !== target && change < good) return bad('the target is "' + target + '"');
      if (e.t - stop > FX_TRANSIT_MS) return bad((e.t - stop) + ' ms after a read of another tone or a knob change on the amp');
      if (off > on && e.t - off > FX_TRANSIT_MS) return bad((e.t - off) + ' ms after live editing was switched off');
    }
  }
  return null;
}

for (const seed of SEEDS) {
  test(`stress: FX100 live editing, seed ${seed}`, async ({ page }) => {
    test.setTimeout(600_000);
    const { run, errors } = await start(page, seed, { fx100: { real: true } });
    const F = (fn: string) => page.evaluate(fn);
    const marks: FMark[] = [];
    const mark = async (k: FMark['k']) => {
      const [t, n] = await page.evaluate(() => [Date.now(), (window as any).__fx.trace.length] as const);
      marks.push({ t, n, k });
    };
    await page.evaluate(() => {
      const dev = document.getElementById('devSel') as HTMLSelectElement;
      dev.value = 'fx100';
      dev.dispatchEvent(new Event('change', { bubbles: true }));
      // Sends and rereads run alongside everything else: the page's status line says when one starts and ends, and
      // the read it ended with is the tone the app adopted.
      const W = window as any;
      W.__st = [];
      new MutationObserver((records) => {
        const trace: FEvent[] = W.__fx.trace;
        for (const r of records) {
          const text = r.type === 'characterData' ? (r.target as Text).data : [...r.addedNodes].map((x) => x.textContent).join('');
          const k = text === 'Live toon lezen…' ? 'send'
            : /instellingen staan op de FX100/.test(text) ? 'sent+target'
            : /^Mislukt:/.test(text) ? 'sent'
            : /^Live toon opnieuw gelezen/.test(text) ? 'target' : '';
          if (k) W.__st.push({ k, t: Date.now(), n: trace.length, read: trace.findLast((e) => e.k === 'read') });
        }
      }).observe(document.getElementById('sendStatus')!, { childList: true, characterData: true, subtree: true });
    });
    const statusMarks = async () => {
      const st = (await page.evaluate(() => (window as any).__st)) as { k: string; t: number; n: number; read: FEvent }[];
      const out: FMark[] = [];
      for (const x of st) {
        if (x.k === 'send') out.push({ t: x.t, n: x.n, k: 'send' });
        if (x.k.startsWith('sent')) out.push({ t: x.t, n: x.n, k: 'sent' });
        if (x.k.endsWith('target')) out.push({ t: x.t, n: x.n, k: 'target', tone: x.read.tone, asked: x.read.asked });
      }
      return out;
    };
    await run.click('fxBtn');
    await run.until(() => /^Verbonden/.test(document.getElementById('fxStatus')!.textContent!), 60_000);
    await run.search();
    await run.click('sendBtn');
    await run.until(() => /van 9 instellingen/.test(document.getElementById('sendStatus')!.textContent!), 60_000);
    expect(await page.evaluate(() => document.getElementById('sendStatus')!.textContent)).toContain('9 van 9');
    const liveOn = async () => { if (!(await run.live())) { await run.liveOn(); if (await run.live()) await mark('liveon') } };
    await liveOn();
    // a fixed opening that always edits live, whatever the random part does later
    const before = await page.evaluate(() => (window as any).__fx.trace.length);
    for (let i = 0; i < 5; i++) { await run.knob(); await run.tick(300) }
    const opening = (await page.evaluate((n) => (window as any).__fx.trace.slice(n), before)) as FEvent[];
    expect(opening.filter((e) => e.k === 'set').length).toBeGreaterThan(0);

    for (let step = 0; step < STEPS; step++) {
      const a = run.weighted({
        knob: 30, toggle: 4, wait: 15, rename: 3, move: 2, foreign: 3, stall: 3, slowRead: 2, refuse: 1, heal: 5,
        reread: 6, liveOn: 8, liveOff: 1, send: 1,
      });
      switch (a) {
        case 'knob': await run.knob(); break;
        case 'toggle': await run.toggle(); break;
        case 'wait': await run.wait(); break;
        case 'rename': {
          const to = run.pick(['Mock Tone', 'Other Tone', 'Third Tone']);
          await F(`__fx.rename(${JSON.stringify(to)})`);
          await run.note('rename ' + to);
          break;
        }
        case 'move': await F('__fx.moveDelay()'); await run.note('delay moved'); break;
        case 'foreign': {
          // a knob turned on the amp itself, to a value clearly away from what it holds and from what ToneMatch sent
          // for it lately (the app takes values within 0.006 for its own)
          const par = run.pick(['Bass', 'Mid', 'Treble', 'Presence', 'Gain']);
          const r = run.rnd();
          const v = await page.evaluate(([par, r]) => {
            const M = (window as any).__fx;
            const sets = M.trace.filter((e: FEvent) => e.k === 'set' && e.par === par);
            const near = [M.preset.Amp.p[par + 'State'][1], ...sets.filter((e: FEvent) => e.t > Date.now() - 4000).map((e: FEvent) => e.v), sets.at(-1)?.v];
            const free = Array.from({ length: 90 }, (_, i) => 0.05 + i * 0.01 + 0.003).filter((x) => near.every((y) => y == null || Math.abs(x - y) > 0.03));
            return free[Math.floor((r as number) * free.length)];
          }, [par, r] as const);
          const on = await run.live();
          if (on) await mark('foreign');
          await F(`__fx.event(${JSON.stringify(par)}, ${v})`);
          await run.note(`amp knob ${par} = ${v.toFixed(3)}` + (on ? '' : ' (live off)'));
          // the app gets the event while live editing is still on (a switch-off right after would hide it)
          if (on) await run.tick(FX_TRANSIT_MS);
          break;
        }
        case 'stall': {
          const par = run.pick(['Bass', 'Mid', 'Treble', 'Presence', 'Gain', 'FX3Mix', 'FX4Mix', 'FX3Enable', 'FX4Enable']);
          const ms = run.pick([300, 1500, 3000, 6000]);
          await F(`__fx.stall(${JSON.stringify(par)}, ${ms})`);
          await run.note(`stall ${par} ${ms}`);
          break;
        }
        case 'slowRead': {
          const ms = run.pick([0, 300, 1500, 2500]);
          await F(`__fx.cfg.slowRead = ${ms}`);
          await run.note('slowRead ' + ms);
          break;
        }
        case 'refuse': await F(`__fx.cfg.refuse = ${JSON.stringify(run.pick(['Bass', 'Mid', 'Gain', 'FX4Mix']))}`); await run.note('refuse'); break;
        case 'heal': await F('__fx.cfg.stall = undefined; __fx.cfg.slowRead = 0; __fx.cfg.refuse = undefined'); await run.note('heal'); break;
        case 'reread': if (await run.click('fxReadBtn')) await run.note('read tone'); break;
        case 'liveOn': await liveOn(); break;
        case 'liveOff': if ((await run.live()) && (await run.click('live'))) { await mark('liveoff'); await run.note('live off') } break;
        case 'send': if (await run.click('sendBtn')) await run.note('send'); break;
      }
      await run.tick(run.int(run.rnd() < 0.8 ? 150 : 600));
      if (!(await page.evaluate(() => /^Verbonden/.test(document.getElementById('fxStatus')!.textContent!)))) {
        throw new Error(`seed ${seed}: the link to the simulated FX100 dropped at step ${step}: ` +
          (await page.evaluate(() => document.getElementById('fxStatus')!.textContent)));
      }
    }
    await run.tick(30_000); // let a running send finish
    const trace = ((await page.evaluate(() => (window as any).__fx.trace)) as FEvent[]);
    marks.push(...(await statusMarks()));
    marks.sort((a, b) => a.n - b.n || a.t - b.t);
    const v = checkFx(trace, marks);
    expect(v && report(run, v.what, merge(trace, marks), v.at)).toBeNull();
    const writes = trace.filter((e) => e.k === 'set').length;
    console.log(`FX100 seed ${seed}: ${STEPS} steps, ${writes} writes checked, ${trace.filter((e) => e.k === 'read').length} tone reads`);
    expect((await page.evaluate(() => (window as any).__fx.forbidden)) as string[]).toEqual([]);
    expect(errors).toEqual([]);
  });
}
