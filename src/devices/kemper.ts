// Kemper Profiler Stage over Web MIDI: ports, NRPN/SysEx parameter writes, rig names, rig scan and diagnosis.
// ToneMatch only writes to the rig you chose, after checking by its name that it is the active rig.

import { $, $btn, $in, $sel, esc, notifyTop, setStatus, sleep, store, waitFor } from '../lib/dom.ts';
import { parameter, query, settings, to14, verify, type Result, type Setting } from './kemper-check.ts';
import { clearReport, hasReport, showReport } from '../ui/verification.ts';
import { APP, IOS } from '../lib/env.ts';
import { on, vals } from '../state.ts';
import { G, SLOT, type SlotName } from '../tone/params.ts';
import type { Device } from './device.ts';

// No Web MIDI: iPhone/iPad (Safari has none, and every browser on iOS uses Safari), Firefox without permission.
// Searching, the suggested tone, "Onthoud voor artiest" and the tone analysis still work; only sending does not.
const NOMIDI = IOS
  ? 'Op iPhone en iPad kan geen enkele browser MIDI sturen: Safari heeft geen Web MIDI, en elke browser op iOS gebruikt Safari. Zoeken, de voorgestelde toon en de toonanalyse werken wel. Stel de knoppen met de hand in op de Stage, of stuur de toon vanaf een computer met Chrome of Edge.'
  : 'Deze browser heeft geen Web MIDI. Stuur de toon vanaf Chrome of Edge op een computer; zoeken en de voorgestelde toon werken hier wel.';

let access: MIDIAccess | null = null;
/** True after the chosen rig was loaded and checked: only then do live changes go out. */
let armed = false;
/** Rig changes the Stage reported on the selected input (program change, CC47, CC50-54), counted whether or not a
 *  rig is armed: a rig check whose question was out while one came in proves nothing. */
let rigChanges = 0;
/** Counts chosen MIDI ports that went away or were replaced: a rig question asked before one of these is void. */
let linkBreaks = 0;
/** The rig this app selected last, and until when the Stage's report of it (UI to MIDI) is its echo, not a change. */
let echo: { perf: number; slot: number; until: number } | null = null;
const ECHO_MS = 2500;
async function selectRig(perf: number, slot: number): Promise<void> {
  const c = 0xb0 | chn();
  echo = { perf, slot, until: Date.now() + ECHO_MS };
  out([c, 47, perf]);
  await sleep(80);
  out([c, 49 + slot, 1]);
}
/** Messages per input during a diagnosis. */
let seen: Record<string, number> = {};
let sysHook: ((d: Uint8Array, port: MIDIInput) => void) | null = null;
let rawLog: string[] | null = null;
let lastSendErr = '';

/** Effect slot chosen per movable group (drive, cmp, mod). */
const SC: Record<string, SlotName> = store.get('slots', { drive: 'A', cmp: 'B', mod: 'MOD' });
export const slotOf = (g: string): SlotName | undefined => SC[g] || G[g].slot;
export function setSlot(g: string, slot: SlotName): void {
  SC[g] = slot;
  store.set('slots', SC);
}
const pageOf = (g: string): number => G[g].pg || SLOT[slotOf(g) as SlotName];

const hex2 = (d: ArrayLike<number>): string => Array.from(d, (b) => b.toString(16).padStart(2, '0')).join(' ');

function fillPorts(): void {
  if (!access) return;
  // keep the earlier choice (statechange also fires when a port is opened)
  const po = $sel('outSel').value;
  const pi = $sel('inSel').value;
  const o = [...access.outputs.values()];
  const i = [...access.inputs.values()];
  setStatus(
    'midiStatus',
    o.length
      ? `Verbonden. Uitgangen: ${o.map((p) => p.name).join(', ')}. Ingangen: ${i.map((p) => p.name).join(', ') || 'geen'}.`
      : APP
        ? 'De app ziet geen enkel MIDI-apparaat. Controleer: (1) USB-kabel in de USB-poort van de Stage en de Stage aan (bij Lightning via de camera-adapter), (2) tik dan opnieuw op "Verbind MIDI", (3) helpt dat niet: sluit de app helemaal af en open de app opnieuw. Alleen DIN-MIDI? Dan heb je een USB-MIDI-interface nodig; kies die hier.'
        : 'De browser heeft MIDI, maar ziet geen enkel MIDI-apparaat. Controleer: (1) USB-kabel in de USB-poort van de Stage en de Stage aan, (2) sluit programma\'s die de poort kunnen vasthouden (Rig Manager, DAW, andere MIDI-apps) en klik dan opnieuw op "MIDI verbinden", (3) herstart Chrome na het aansluiten. Alleen DIN-MIDI? Dan heb je een USB-MIDI-interface nodig; kies die hier.',
    o.length ? 'ok' : 'err',
  );
  $('outSel').innerHTML = o.map((p) => `<option value="${esc(p.id)}">${esc(p.name || '?')}</option>`).join('') || '<option value="">geen</option>';
  $('inSel').innerHTML = '<option value="">geen</option>' + i.map((p) => `<option value="${esc(p.id)}">${esc(p.name || '?')}</option>`).join('');
  const k = o.find((p) => /kemper|profiler/i.test(p.name ?? ''));
  if (o.some((p) => p.id === po)) $sel('outSel').value = po;
  else if (k) $sel('outSel').value = k.id;
  const ki = i.find((p) => /kemper|profiler/i.test(p.name ?? ''));
  if (pi && i.some((p) => p.id === pi)) $sel('inSel').value = pi;
  else if (ki) $sel('inSel').value = ki.id;
  else if (i.length === 1) $sel('inSel').value = i[0].id;
  // what the Stage said about its position belongs to that input while it stays connected
  const cur = access.inputs.get($sel('inSel').value);
  if (!cur || cur.state !== 'connected' || cur.id !== posFrom) {
    act = { perf: null, slot: null };
    prePerf = null;
    posFrom = cur?.state === 'connected' ? cur.id : '';
  }
  // a chosen port that went away or was replaced: whatever was asked over it is no longer known to be answered by it
  const gone = (id: string, ports: MIDIInputMap | MIDIOutputMap): boolean => !!id && ports.get(id)?.state !== 'connected';
  if (gone(pi, access.inputs) || gone(po, access.outputs) || (pi && pi !== $sel('inSel').value) || (po && po !== $sel('outSel').value)) linkBreaks++;
  if (armed && (pi !== $sel('inSel').value || po !== $sel('outSel').value ||
      access.inputs.get(pi)?.state !== 'connected' || access.outputs.get(po)?.state !== 'connected')) warnChanged('MIDI-poort gewijzigd.');
  listen();
}

// Listens on ALL inputs: whichever input you choose, the Kemper's answer gets in, and the app then selects the input
// that answered.
function listen(): void {
  access?.inputs.forEach((p) => {
    p.onmidimessage = (m) => onMsg(p, m);
  });
}

function onMsg(p: MIDIInput, m: MIDIMessageEvent): void {
  const d = m.data;
  if (!d) return;
  if (d[0] === 0xfe || d[0] === 0xf8) return; // ignore active sensing and MIDI clock
  seen[p.id] = (seen[p.id] || 0) + 1;
  const sel = p.id === $sel('inSel').value;
  if (sel) trackPos(d);
  if (rawLog && d[0] === 0xf0) rawLog.push(hex2(d));
  if (d[0] === 0xf0 && sysHook && (!pinned || p === pinned)) sysHook(d, p);
  if (sel && armed && (!pinned || p === pinned)) {
    const reply = parameter(d);
    if (reply) {
      const key = address(reply.page, reply.num);
      if (waiting && waiting.item.page === reply.page && waiting.item.num === reply.num) {
        observed.set(key, reply.value);
        waiting.finish(reply.value);
      } else if (observed.has(key) && observed.get(key) !== reply.value) {
        warnChanged('Een instelling op de Stage is gewijzigd.');
      }
    }
  }
  const cc = (d[0] & 0xf0) === 0xb0;
  const rigCC = cc && (d[1] === 47 || (d[1] >= 50 && d[1] <= 54 && d[2] > 0));
  // the Stage reporting the rig this app just selected (same performance, same slot) is its echo, not a change
  const own = !!echo && Date.now() < echo.until && cc &&
    ((d[1] === 47 && d[2] === echo.perf) || (d[1] >= 50 && d[1] <= 54 && d[1] - 49 === echo.slot));
  if (sel && ((d[0] & 0xf0) === 0xc0 || (rigCC && !own))) {
    rigChanges++;
    if (armed) {
      warnChanged('De rig op de Stage is gewijzigd.');
      setStatus('scanSt', 'De rig op de Stage is gewisseld. Live sturen staat uit tot je opnieuw "Laad gekozen rig" gebruikt.', 'err');
    }
  }
  $('mon').textContent = ('[' + p.name + '] ' + hex2(d) + '\n' + $('mon').textContent)
    .split('\n')
    .slice(0, 60)
    .join('\n');
}

function out(data: number[]): void {
  const p = access && access.outputs.get($sel('outSel').value);
  if (!p) throw new Error('Geen MIDI-uitgang gekozen');
  if (sending && (p !== pinnedOut || p.state !== 'connected' || pinned?.state !== 'connected')) {
    throw new Error('MIDI-verbinding gewijzigd.');
  }
  p.send(data);
}

const chn = (): number => Math.min(15, Math.max(0, (+$in('ch').value || 1) - 1));
function write(page: number, num: number, x: number): void {
  const hi = x >> 7;
  const lo = x & 127;
  if ($sel('proto').value === 'sysex') out([0xf0, 0x00, 0x20, 0x33, 0x02, 0x7f, 0x01, 0x00, page, num, hi, lo, 0xf7]);
  else {
    const c = 0xb0 | chn();
    out([c, 99, page]);
    out([c, 98, num]);
    out([c, 6, hi]);
    out([c, 38, lo]);
  }
}

// ---------- Rigs ----------

interface Rig {
  perf: number;
  slot: number;
  name: string;
}
let rigs: Rig[] = store.get('rigs', []);
let scanning = false;

// Ways to ask the active rig's name. Not every Stage/OS answers every question; the diagnosis finds the one that works.
const NAMEQ: Record<string, { t: string; b: number[] }> = {
  rig43: { t: 'rignaam ($43)', b: [0x43, 0, 0, 1] },
  slot47: { t: 'slotnaam ($47)', b: [0x47, 0, 0, 0, 0, 0, 1] },
  perf47: { t: 'performancenaam ($47)', b: [0x47, 0, 0, 0, 1, 0, 0] },
};
const HDR = [
  [2, 0x7f],
  [0, 0],
];
/** key 'pos' = recognise the rig by its position (performance/slot) */
type NameMethod = { key: string; h?: number };
let nameMethod: NameMethod = store.get('nameMethod', { key: 'rig43', h: 0 });
const buildReq = (key: string, h: number): number[] => [0xf0, 0, 0x20, 0x33, ...HDR[h], ...NAMEQ[key].b, 0xf7];

/** After a rig check got no answer in time, its reply may still come: replies carry no request id, so for this
 *  long nothing answers the next rig check, and a late reply is dropped. */
const LATE_REPLY_MS = 3000;
let checkQuietUntil = 0;
const swallow = (): void => {};
/** When the last rig question left and how many rig changes had been reported then: a confirmation counts from
 *  when it was asked (the Stage may have answered from an older state), and only if no change came in and the link
 *  held meanwhile. */
let asked = { at: 0, changes: 0, breaks: 0 };

/** Reply: the same address back, function code without the 4 (43 -> 03, 47 -> 07). `check`: a rig check, which
 *  must never take the late answer to an earlier one. */
async function askString(req: number[], ms = 900, check = false): Promise<{ text: string; port: MIDIInput } | null> {
  const fn = req[6] & 0x0f;
  const addr = req.slice(7, req.length - 1);
  if (check && checkQuietUntil > Date.now()) await sleep(checkQuietUntil - Date.now());
  return new Promise((resolve) => {
    // a timeout or failure clears only this request's handler, never one a later request installed
    const t = setTimeout(() => {
      if (sysHook === hook) sysHook = null;
      // any question may still be answered late, also a diagnosis probe: the next rig check waits it out
      checkQuietUntil = Date.now() + LATE_REPLY_MS;
      if (!sysHook) sysHook = swallow;
      setTimeout(() => { if (sysHook === swallow) sysHook = null; }, LATE_REPLY_MS);
      resolve(null);
    }, ms);
    const hook = (d: Uint8Array, p: MIDIInput): void => {
      if (d[1] === 0 && d[2] === 0x20 && d[3] === 0x33 && d[6] === fn && addr.every((b, k) => d[7 + k] === b)) {
        clearTimeout(t);
        sysHook = null;
        const st = 7 + addr.length;
        const e = d.indexOf(0, st);
        resolve({ text: String.fromCharCode(...d.slice(st, e < 0 ? d.length - 1 : e)), port: p });
      }
    };
    sysHook = hook;
    asked = { at: Date.now(), changes: rigChanges, breaks: linkBreaks };
    try {
      out(req);
    } catch (e) {
      const err = e as Error;
      lastSendErr = err.name + ': ' + err.message;
      clearTimeout(t);
      if (sysHook === hook) sysHook = null;
      resolve(null);
    }
  });
}

// Position from what the Stage reports itself: CC47 = performance (may only be a preselect), CC50-54 = slot loaded
let prePerf: number | null = null;
let posFrom = '';
let act: { perf: number | null; slot: number | null } = { perf: null, slot: null };
const posLabel = (pf: number, sl: number): string => `Performance ${pf + 1}, slot ${sl}`;
/** The Stage reported a rig change by itself at least once (UI to MIDI is on). */
let sawRigMsg = false;
function trackPos(d: Uint8Array): void {
  if ((d[0] & 0xf0) !== 0xb0) return;
  if (d[1] === 47 && d[2] < 125) prePerf = d[2];
  if (d[1] >= 50 && d[1] <= 54 && d[2] > 0 && prePerf != null) {
    act = { perf: prePerf, slot: d[1] - 49 };
    sawRigMsg = true;
    notifyTop();
  }
}

/** The rig ToneMatch last confirmed, when, and how (shown to the user). Live writes re-check it (#40). */
let confirmed: { name: string; at: number; level: string; input: MIDIInput | undefined; output: string } | null = null;
/** Position and performance-name checks cannot tell the slot from the name: they need the Stage's own slot message. */
const needsSlotMessage = (): boolean => nameMethod.key === 'pos' || nameMethod.key === 'perf47';

/** How the active rig is confirmed, in words. */
function confirmLevel(name: string, current: boolean): string {
  if (nameMethod.key === 'pos') return 'positie, gemeld door de Stage';
  if (nameMethod.key === 'perf47') return current ? 'performancenaam (slot niet te controleren)' : 'performancenaam en slotbericht van de Stage';
  const how = nameMethod.key === 'slot47' ? 'slotnaam' : 'rignaam';
  return rigs.filter((r) => r.name === name).length > 1 ? how + ', maar die naam komt vaker voor: geef de rig een unieke naam' : how;
}

async function getRigName(): Promise<string | null> {
  if (nameMethod.key === 'pos') {
    asked = { at: Date.now(), changes: rigChanges, breaks: linkBreaks };
    return act.perf != null ? posLabel(act.perf, act.slot as number) : null;
  }
  const r = await askString(buildReq(nameMethod.key, nameMethod.h ?? 0), 900, true);
  // a scan takes the input that answers; a pinned check (load, live, send) never changes the chosen input
  if (r && r.port && !pinned && r.port.id !== $sel('inSel').value) $sel('inSel').value = r.port.id;
  if (r && rigChanges !== asked.changes) throw new Error(RIG_CHANGED);
  if (r && linkBreaks !== asked.breaks) throw new Error(LINK_BROKEN);
  return r ? r.text : null;
}
const RIG_CHANGED = 'De Stage meldde een rigwissel terwijl de app de rig controleerde. Er is niets verstuurd.';
const CHECK_BUSY = 'De vorige rigcontrole loopt nog. Probeer het zo opnieuw.';
const LINK_BROKEN = 'De MIDI-verbinding viel weg terwijl de app de rig controleerde. Er is niets verstuurd.';

/** Loads the rig you chose and checks it by its name. */
async function prepareTarget(): Promise<string> {
  const v = $sel('rigSel').value;
  if (!v) throw new Error('Kies eerst de rig die je wilt bewerken.');
  if (!access || !access.inputs.size) {
    throw new Error(
      'Er is geen enkele MIDI-ingang, dus de app kan niet controleren welke rig actief is. Gebruik "Diagnose" bij Verbinding.',
    );
  }
  armed = false;
  // The rig list stays usable while a rig loads: a rig, port or channel chosen meanwhile is not the one checked here.
  const choice = (): string => ['rigSel', 'inSel', 'outSel', 'ch', 'proto'].map((id) => $in(id).value).join('|');
  const chosen = choice();
  // only the selected input may confirm the rig: another device answering with the same name proves nothing
  const input = access.inputs.get($sel('inSel').value);
  if (!input) throw new Error('Kies de MIDI-ingang van de Stage, of gebruik "Diagnose" bij Verbinding.');
  let want: string | null | undefined = null;
  if (v !== 'current') {
    const [pf, sl] = v.split(':').map(Number);
    want = rigs.find((r) => r.perf === pf && r.slot === sl)?.name;
    // The position must come from the Stage itself: forget what it said before (also a performance it announced
    // without a slot), then select.
    if (needsSlotMessage()) {
      act = { perf: null, slot: null };
      prePerf = null;
    }
    await selectRig(pf, sl);
    await sleep(700);
    if (needsSlotMessage() && (act.perf !== pf || act.slot !== sl)) {
      throw new Error(
        'De Stage meldde niet dat hij ' + posLabel(pf, sl) + ' laadde, dus de rig is niet te controleren. Zet op de Stage UI to MIDI aan. Er is niets verstuurd.',
      );
    }
    if (nameMethod.key === 'pos') want = posLabel(pf, sl);
  }
  const was = pinned;
  pinned = input;
  let n: string | null;
  try {
    n = await getRigName();
  } finally {
    pinned = was;
  }
  if (n == null && nameMethod.key === 'pos') {
    throw new Error(
      'De app weet nog niet welke rig actief is. Kies een rig uit de lijst, of wissel eenmaal van rig op de Stage zelf (met UI to MIDI aan).',
    );
  }
  if (n == null) {
    throw new Error(
      'Geen antwoord van de Kemper, dus de actieve rig is niet te controleren. Er is niets verstuurd. Gebruik "Diagnose" bij Verbinding om te zien waar het misgaat.',
    );
  }
  if (want != null && n !== want) throw new Error('De actieve rig is "' + n + '", niet "' + want + '". Er is niets verstuurd.');
  if (choice() !== chosen) {
    throw new Error('De rig of MIDI-poort is gewijzigd terwijl de rig laadde. Er is niets verstuurd. Klik opnieuw op "Laad gekozen rig".');
  }
  if (needsSlotMessage() && v !== 'current' && (act.perf !== +v.split(':')[0] || act.slot !== +v.split(':')[1])) {
    throw new Error('De Stage meldde een andere positie terwijl de app de rig controleerde. Er is niets verstuurd.');
  }
  confirmed = {
    name: n, at: asked.at, level: confirmLevel(n, v === 'current'),
    input, output: $sel('outSel').value,
  };
  armed = true;
  return n;
}

// Live writes (#40): the Stage only reports a rig change with UI to MIDI on, so a footswitch change could otherwise
// go unnoticed. A live write waits until the active rig was confirmed less than CONFIRM_MS ago; if not, the rig name
// is asked first, on the input the rig was confirmed on, and another name or no answer stops live editing. Writes
// that arrive meanwhile are held, the newest value per parameter. With the position or performance-name methods the
// app cannot ask the Stage which slot is active, so live editing is not offered there.
// Writes also go out at most every LIVE_GAP_MS, the newest value per parameter (#29): a knob drag gives a value per
// pixel, and a write for each would flood the Stage's MIDI input. The last value of a drag always goes out.
const CONFIRM_MS = 2000;
const LIVE_GAP_MS = 40;
const heldWrites = new Map<number, { page: number; num: number; x: number }>();
let confirmingLive = false;
let lastLiveFlush = 0;
let liveTimer: ReturnType<typeof setTimeout> | undefined;
const LIVE_NEEDS_NAME = 'Live sturen kan alleen als de app de rignaam kan uitlezen. Zonder rignaam stuur je met "Stuur naar rig": dat controleert eerst de positie.';

function liveWrite(page: number, num: number, x: number): void {
  if (!armed || busy || !$in('live').checked) return;
  if (needsSlotMessage()) {
    $in('live').checked = false;
    heldWrites.clear();
    setStatus('scanSt', LIVE_NEEDS_NAME, 'err');
    return;
  }
  heldWrites.set(address(page, num), { page, num, x });
  if (liveTimer) return; // the next flush takes the newest value
  liveTimer = setTimeout(() => {
    liveTimer = undefined;
    void flushLiveWrites();
  }, Math.max(0, lastLiveFlush + LIVE_GAP_MS - Date.now()));
}

async function flushLiveWrites(): Promise<void> {
  if (confirmingLive) return; // the running check sends the held writes
  if (!heldWrites.size) return;
  if (!confirmed || Date.now() - confirmed.at > CONFIRM_MS) {
    confirmingLive = true;
    let ok = false;
    try {
      ok = await reconfirm();
    } finally {
      confirmingLive = false;
    }
    if (!ok) {
      heldWrites.clear();
      return;
    }
  }
  // live editing may have been switched off, or a send or scan started, while the Stage answered
  if (!armed || busy || !$in('live').checked) {
    heldWrites.clear();
    return;
  }
  const writes = [...heldWrites.values()];
  heldWrites.clear();
  lastLiveFlush = Date.now();
  try {
    for (const w of writes) write(w.page, w.num, w.x);
  } catch (e) {
    warnChanged('Live sturen gestopt: ' + (e as Error).message);
  }
}

async function reconfirm(): Promise<boolean> {
  const c = confirmed;
  if (!c) return false;
  // only the Stage the rig was confirmed on may answer, on the same output
  if (!c.input || c.input.state !== 'connected' || $sel('outSel').value !== c.output) {
    warnChanged('De MIDI-verbinding met de Stage is veranderd.');
    return false;
  }
  pinned = c.input;
  let n: string | null;
  try {
    n = await getRigName();
  } catch (e) {
    warnChanged((e as Error).message);
    return false;
  } finally {
    if (!sending) pinned = undefined;
  }
  if (!armed || busy) return false;
  if (n !== c.name) {
    warnChanged(n == null ? 'De Stage antwoordde niet op de controle van de rig.' : 'De actieve rig is nu "' + n + '", niet "' + c.name + '".');
    return false;
  }
  c.at = asked.at;
  return true;
}

/** A send, scan, diagnosis or rig choice starts only when a live rig check is done: they share one reply handler.
 *  False if it is still running after 3 s: then the action does not start. */
const liveCheckDone = (): Promise<boolean> => waitFor(() => !confirmingLive, 3000);

let busy = false;
let sending = false;
let pinned: MIDIInput | undefined;
let pinnedOut: MIDIOutput | undefined;
let waiting: { item: Setting; finish: (value: number) => void } | undefined;
const observed = new Map<number, number>();
const address = (page: number, num: number) => page * 128 + num;

function invalidateCheck(): void {
  if (sending) armed = false;
  if (hasReport()) clearCheck();
}

function clearCheck(): void {
  observed.clear();
  clearReport();
  if (!sending) setStatus('sendStatus', '');
}

function warnChanged(message: string): void {
  armed = false;
  $in('live').checked = false;
  clearCheck();
  setStatus('sendStatus', message + ' Controleer de rig opnieuw.', 'err');
  notifyTop();
}

function readValue(item: Setting): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting = undefined;
      resolve(null);
    }, 350);
    waiting = { item, finish(value) {
      clearTimeout(timer);
      waiting = undefined;
      resolve(value);
    }};
    try {
      out(query(item));
    } catch (e) {
      clearTimeout(timer);
      waiting = undefined;
      reject(e);
    }
  });
}

function showResults(results: Result[], target: string): void {
  const ok = results.filter(r => r.actual === r.expected).length;
  const unknown = results.filter(r => r.actual === null).length;
  const wrong = results.length - ok - unknown;
  const retries = results.filter(r => r.retried).length;
  showReport(results.map(r => ({
    label: r.label, expected: String(r.expected), actual: r.actual === null ? null : String(r.actual),
    matches: r.actual === r.expected, retried: r.retried,
  })), 'Ruwe MIDI-waarden (0–16383), schakelaars 0 of 1. Een streepje betekent dat er geen antwoord kwam.');
  setStatus('sendStatus', 'Verstuurd naar "' + target + '". ' + ok + '/' + results.length + ' bevestigd.' +
    (wrong ? ' Afwijkend: ' + wrong + '.' : '') + (unknown ? ' Onbevestigd: ' + unknown + '.' : '') +
    (retries ? ' Eenmaal opnieuw gestuurd: ' + retries + '.' : '') + ' Opslaan doe je op de Stage.',
    wrong ? 'err' : unknown ? '' : 'ok');
}

async function sendAll(): Promise<void> {
  if (busy) return;
  busy = sending = true;
  armed = false;
  heldWrites.clear();
  clearCheck();
  const controls = ['devSel', 'rigSel', 'inSel', 'outSel', 'proto', 'ch', 'sendBtn', 'midiBtn', 'testBtn', 'scanBtn', 'selBtn', 'cat', 'gtr', 'live', 'saveBtn'];
  const restore = controls.map(id => {
    const input = $in(id);
    const was = input.disabled;
    input.disabled = true;
    return () => { input.disabled = was; };
  });
  const locked = [$('groups'), $('catChips'), $('gtrChips'), $('goBtn').closest('section')!, $('rigList')];
  for (const element of locked) element.inert = true;
  // the target, ports and tone of the click: taken before waiting, since a port change can still move the
  // (locked) port choices while the send waits for a running live check
  const route = () => ['devSel', 'rigSel', 'inSel', 'outSel', 'proto', 'ch'].map(id => $in(id).value).join('|');
  const original = route();
  const output = access?.outputs.get($sel('outSel').value);
  const input = access?.inputs.get($sel('inSel').value);
  const plan = settings(pageOf, vals, on);
  try {
    if (!(await liveCheckDone())) throw new Error(CHECK_BUSY);
    pinnedOut = output;
    pinned = input;
    if (!output || !input) throw new Error('Kies de MIDI-ingang en -uitgang van de Stage.');
    const guard = () => {
      if (!armed || original !== route() || access?.inputs.get($sel('inSel').value) !== input ||
          access?.outputs.get($sel('outSel').value) !== output || input.state !== 'connected' || output.state !== 'connected') {
        throw new Error('Rig of MIDI-verbinding gewijzigd. Sturen gestopt.');
      }
    };
    if (input.state !== 'connected' || output.state !== 'connected') throw new Error('Geen MIDI-verbinding.');
    setStatus('sendStatus', 'Rig controleren…');
    const target = await prepareTarget();
    if (!target.trim()) throw new Error('De Stage gaf een lege rignaam terug.');
    const checkRig = async () => {
      guard();
      const name = await getRigName();
      guard();
      if (name !== target) throw new Error('De actieve rig is gewijzigd of niet meer te controleren.');
      if (confirmed) confirmed.at = asked.at;
    };
    for (const item of plan) {
      guard();
      observed.set(address(item.page, item.num), item.expected);
      write(item.page, item.num, item.expected);
      await sleep(15);
    }
    await checkRig();
    const results: Result[] = [];
    const read = async (item: Setting) => {
      guard();
      if (!access?.sysexEnabled) return null;
      const value = await readValue(item);
      guard();
      return value;
    };
    const retry = async (item: Setting) => {
      await checkRig();
      guard();
      observed.set(address(item.page, item.num), item.expected);
      write(item.page, item.num, item.expected);
      await sleep(50);
    };
    for (const item of plan) {
      setStatus('sendStatus', 'Teruglezen ' + (results.length + 1) + '/' + plan.length + ' · ' + item.label);
      const r = await verify(item, { read, retry, canRetry: nameMethod.key === 'rig43' || nameMethod.key === 'slot47' });
      if (r.actual === null) observed.delete(address(r.page, r.num));
      else observed.set(address(r.page, r.num), r.actual);
      results.push(r);
    }
    await checkRig();
    showResults(results, target);
  } catch (e) {
    warnChanged((e as Error).message);
  } finally {
    pinned = undefined;
    pinnedOut = undefined;
    sending = busy = false;
    for (const element of locked) element.inert = false;
    for (const reset of restore) reset();
  }
}

/** Fills the rig choice; nothing is chosen automatically. */
export function fillRigSel(): void {
  const prev = $sel('rigSel').value;
  $('rigSel').innerHTML =
    '<option value="">— kies een rig —</option><option value="current">Huidige rig op de Stage</option>' +
    rigs.map((x) => `<option value="${x.perf}:${x.slot}">${esc(x.name)} (P${x.perf + 1}-${x.slot})</option>`).join('');
  if ([...$sel('rigSel').options].some((o) => o.value === prev)) $sel('rigSel').value = prev;
}

function renderRigs(): void {
  $('rigCount').textContent = rigs.length ? rigs.length + ' rigs opgeslagen' : 'Nog niet gescand.';
  $('rigList').innerHTML = rigs
    .map(
      (x) =>
        `<div class="rigrow"><span style="width:54px">P${x.perf + 1}-${x.slot}</span><span style="flex:1">${esc(x.name)}</span><button class="alt" data-p="${x.perf}:${x.slot}">Kies</button></div>`,
    )
    .join('');
  $('rigList')
    .querySelectorAll<HTMLButtonElement>('[data-p]')
    .forEach((b) => {
      b.onclick = () => {
        $sel('rigSel').value = b.dataset.p as string;
        armed = false;
        invalidateCheck();
        setStatus(
          'scanSt',
          'Gekozen om te bewerken: ' + (b.parentNode as HTMLElement).children[1].textContent + '. Klik op "Laad gekozen rig".',
        );
      };
    });
  fillRigSel();
}

async function scan(): Promise<void> {
  if (scanning) {
    scanning = false;
    return;
  }
  const st = 'scanSt';
  if (!access || !access.inputs.size) {
    setStatus(
      st,
      'Verbind eerst MIDI. Er is nog geen MIDI-ingang zichtbaar, dus de Kemper kan niet antwoorden. Gebruik "Diagnose" bij Verbinding.',
      'err',
    );
    return;
  }
  const from = Math.max(0, +$in('pFrom').value - 1);
  const to = Math.max(from, +$in('pTo').value - 1);
  if (nameMethod.key === 'pos') {
    rigs = [];
    for (let pf = from; pf <= to; pf++) for (let sl = 1; sl <= 5; sl++) rigs.push({ perf: pf, slot: sl, name: posLabel(pf, sl) });
    store.set('rigs', rigs);
    renderRigs();
    setStatus(st, 'Je Stage geeft geen rignamen terug, dus de rigs staan op nummer in de lijst (er is niet gewisseld).', 'ok');
    return;
  }
  armed = false;
  scanning = true;
  rigs = [];
  $(st).className = 'status';
  $('scanBtn').textContent = 'Stop scan';
  try {
    for (let pf = from; pf <= to && scanning; pf++) {
      for (let sl = 1; sl <= 5 && scanning; sl++) {
        await selectRig(pf, sl);
        await sleep(450);
        let n = await getRigName();
        if (n != null && rigs.length && n === rigs[rigs.length - 1].name) {
          await sleep(400);
          n = await getRigName();
        }
        if (n == null) throw new Error('Geen antwoord van de Kemper. Controleer de ingang, SysEx en Performance mode.');
        rigs.push({ perf: pf, slot: sl, name: n });
        $(st).textContent = `Performance ${pf + 1}, slot ${sl}: ${n}`;
      }
    }
    $(st).className = 'status ok';
  } catch (e) {
    setStatus(st, (e as Error).message, 'err');
  }
  scanning = false;
  $('scanBtn').textContent = 'Scan rigs';
  store.set('rigs', rigs);
  renderRigs();
}

// ---------- Diagnosis: walks through every possible cause and says what is wrong ----------


/** What to check when the Stage gives no answer or no port: shown by the diagnosis. */
function checklist(add: (ok: boolean | null, text: string) => void): void {
  const here = APP ? 'de app' : 'Chrome';
  add(null, `RICHTINGTEST: zet de Stage in Performance mode en draai aan een knop of wissel van rig op de Stage zelf, met de MIDI-monitor open. Verschijnt er niets, dan komt er via USB niets van de Stage naar ${here}. Scan daarna rigs van performance 0 tot en met 0: wisselt de Stage van rig, dan werkt de richting ${here} naar Stage wel.`);
  add(null, 'CHECKLIST:\n  1. Profiler OS 10.2 of nieuwer op de Stage (System > OS-versie). Daaronder kan de USB-poort geen MIDI.\n  2. Kabel in de USB-B-poort (vierkante, "computer"-poort), niet in de platte USB-A-poort.\n  3. Rig Manager, DAW en andere MIDI-apps helemaal sluiten (ook in het systeemvak). Op Windows kan maar één programma tegelijk de Kemper-poort gebruiken. Daarna ' + (APP ? 'de app helemaal afsluiten en opnieuw openen' : 'Chrome herstarten') + '.\n  4. Op de Stage bij System > MIDI Settings: Device ID op Omni of 1.\n  5. Werkt het via een MIDI-interface (DIN)? Dan moeten zowel MIDI IN als MIDI OUT van de Stage aangesloten zijn.');
}

async function diagnose(): Promise<void> {
  const st = 'midiStatus';
  const L: string[] = [];
  const add = (ok: boolean | null, t: string) => {
    L.push((ok === true ? '✔ ' : ok === false ? '✖ ' : '• ') + t);
    $('diag').textContent = L.join('\n');
  };
  ($('diagBox') as HTMLDetailsElement).open = true;
  $btn('testBtn').disabled = true;
  setStatus(st, 'Diagnose loopt…');
  try {
    if (!window.isSecureContext) {
      add(false, 'Pagina draait niet in een veilige context. Open het bestand direct in Chrome/Edge (dubbelklik of sleep het in Chrome), of via https/localhost.');
    }
    if (window.top !== window) {
      add(null, 'De pagina draait in een ingesloten venster (iframe, bijvoorbeeld een voorbeeldweergave). Daar blokkeert de browser vaak MIDI. Open het HTML-bestand los in Chrome.');
    }
    if (!navigator.requestMIDIAccess) {
      add(false, NOMIDI);
      return;
    }
    try {
      const p = await navigator.permissions.query({ name: 'midi', sysex: true } as PermissionDescriptor);
      add(
        p.state === 'granted' ? true : p.state === 'denied' ? false : null,
        `SysEx-toestemming: ${p.state}${p.state === 'denied' ? ' (klik op het slotje links van de adresbalk > MIDI-apparaten > Toestaan, en herlaad)' : ''}`,
      );
    } catch {
      /* permission query not supported */
    }
    if (!access) {
      try {
        access = await navigator.requestMIDIAccess({ sysex: true });
        access.onstatechange = fillPorts;
        fillPorts();
      } catch (e) {
        add(false, 'MIDI-toegang geweigerd: ' + (e as Error).message);
        return;
      }
    }
    const a = access;
    const o = [...a.outputs.values()];
    const i = [...a.inputs.values()];
    add(o.length > 0, 'Uitgangen: ' + (o.map((p) => p.name).join(', ') || 'geen'));
    add(i.length > 0, 'Ingangen: ' + (i.map((p) => p.name).join(', ') || 'geen'));
    if (!o.length || !i.length) {
      add(false, 'Geen Kemper-poort zichtbaar. Zie de checklist hieronder (OS-versie, USB-B-poort, Rig Manager sluiten).');
      checklist(add);
      return;
    }
    if (!o.some((p) => /kemper|profiler/i.test(p.name ?? ''))) {
      add(null, 'Geen poort met "Kemper" of "Profiler" in de naam. Via USB verschijnt de Stage pas als MIDI-apparaat vanaf Profiler OS 10.2.');
    }
    add(
      null,
      'Systeem: ' +
        (navigator.userAgentData?.platform || navigator.platform) +
        ', ' +
        (navigator.userAgentData?.brands
          ?.map((b) => b.brand + ' ' + b.version)
          .filter((x) => !/Not/.test(x))
          .join(', ') || navigator.userAgent.slice(0, 60)),
    );
    for (const port of [...o, ...i] as MIDIPort[]) {
      const kind = port.type === 'output' ? 'uitgang' : 'ingang';
      try {
        await port.open();
        add(port.connection === 'open', `Poort "${port.name}" (${kind}) openen: ${port.connection}, apparaat ${port.state}`);
      } catch (e) {
        const err = e as Error;
        add(false, `Poort "${port.name}" (${kind}) kan NIET geopend worden: ${err.name} ${err.message}. Meestal houdt een ander programma (Rig Manager, DAW) de poort vast.`);
      }
    }
    listen();
    lastSendErr = '';
    add(a.sysexEnabled !== false, 'SysEx in deze verbinding: ' + (a.sysexEnabled ? 'aan' : 'UIT (klik op het slotje in de adresbalk en sta MIDI/SysEx toe)'));
    seen = {};
    let hit: { key: string; h: number; n: string } | null = null;
    rawLog = [];
    outer: for (const key of Object.keys(NAMEQ)) {
      for (const h of [0, 1]) {
        const r = await askString(buildReq(key, h), 1000);
        add(r != null, `${NAMEQ[key].t}, header ${hex2(HDR[h])}: ${r ? 'antwoord "' + r.text + '" op "' + r.port.name + '"' : 'geen antwoord'}`);
        if (r) {
          $sel('inSel').value = r.port.id;
          hit = { key, h, n: r.text };
          break outer;
        }
      }
    }
    const raw = rawLog;
    rawLog = null;
    add(null, 'SysEx ontvangen tijdens de test: ' + (raw.length ? '\n    ' + raw.slice(0, 12).join('\n    ') : 'geen'));
    if (lastSendErr) add(false, 'Versturen gaf een fout: ' + lastSendErr);
    const other = Object.entries(seen)
      .map(([id, c]) => `${a.inputs.get(id)?.name || id}: ${c}`)
      .join(', ');
    add(null, 'Ontvangen berichten tijdens de test (zonder clock/active sensing): ' + (other || 'geen enkel bericht'));
    if (hit) {
      nameMethod = { key: hit.key, h: hit.h };
      store.set('nameMethod', nameMethod);
      setStatus(st, `Verbinding in twee richtingen werkt. Actieve rig: "${hit.n}" (via ${NAMEQ[hit.key].t}).`, 'ok');
      add(sawRigMsg || null, sawRigMsg
        ? 'Rigwissels: de Stage meldt ze zelf (UI to MIDI staat aan).'
        : 'Rigwissels: nog geen melding van de Stage gezien. Zet op de Stage UI to MIDI aan, dan ziet ToneMatch ook een wissel met een voetschakelaar meteen. Zonder die melding vraagt ToneMatch bij live sturen elke 2 seconden de rignaam opnieuw.');
      return;
    }
    // the fallback needs the Stage to send something back; with nothing at all it would only fail later
    if (other) {
      nameMethod = { key: 'pos' };
      store.set('nameMethod', nameMethod);
      add(true, 'TERUGVAL INGESTELD: je Stage stuurt wel MIDI terug maar geen rignaam. De app herkent de actieve rig nu aan performance en slot. Zet op de Stage UI to MIDI aan, dan ziet de app ook als je zelf van rig wisselt. Klik bij Rig kiezen op Scan rigs voor de lijst op nummer.');
      setStatus(st, 'Verbinding werkt in twee richtingen. Rignamen zijn niet uit te lezen, dus de app werkt met performance en slot.', 'ok');
      return;
    }
    setStatus(st, 'Er komt helemaal niets terug van de Stage. Zie de checklist in de diagnose.', 'err');
    checklist(add);
  } catch (e) {
    setStatus(st, (e as Error).message, 'err');
  } finally {
    $btn('testBtn').disabled = false;
  }
}

export const kemper: Device = {
  id: 'kemper',
  name: 'Kemper Profiler Stage',
  short: 'Stage',
  sendTo: 'Kemper',
  pill: 'MIDI',
  sendLabel: 'Stuur naar rig',
  statusId: 'midiStatus',
  audioMatch: /kemper|profiler/i,
  audioHint: 'Dit lijkt niet de Kemper: kies de Kemper/Profiler in de lijst (zichtbaar vanaf OS 9, USB-B-kabel).',
  canSend: () => !!navigator.requestMIDIAccess,
  noSendText: () => NOMIDI,
  noteText: () =>
    'Let op: amp-, cab- en effecttype kies je zelf op de Stage (of via de rig). De app stuurt de parameters en aan/uit van die effecten; de tips per blok zeggen welk type of welke range past.',
  groups: () => G,
  recText: (_g, t) => t,
  send: sendAll,
  invalidateCheck,
  liveKnob: (g, k) => {
    if (!armed || busy) return;
    try {
      liveWrite(pageOf(g), G[g].p[k][0], to14(vals[k]));
    } catch {
      /* not a valid value: nothing is sent */
    }
  },
  liveSwitch: (g, isOn) => {
    if (!armed || busy) return;
    liveWrite(pageOf(g), G[g].sw || 3, isOn ? 1 : 0);
  },
  onLiveToggle: () => {
    if (!$in('live').checked) {
      heldWrites.clear();
      return;
    }
    if (needsSlotMessage()) {
      $in('live').checked = false;
      setStatus('scanSt', LIVE_NEEDS_NAME, 'err');
      return;
    }
    if (!armed) {
      setStatus('scanSt', 'Live sturen werkt pas nadat je "Laad gekozen rig" of "Stuur naar gekozen rig" hebt gebruikt.', 'err');
    }
  },
  targetLabel: () => {
    const o = $sel('rigSel').selectedOptions[0];
    return o && o.value ? (o.textContent ?? '') : 'Geen rig gekozen';
  },
  targetReady: () => armed,
  errorLed: () => !!access,
  buttons: (ok) => {
    for (const id of ['midiBtn', 'testBtn', 'scanBtn', 'selBtn']) $btn(id).disabled = !ok;
  },
  release: async () => { armed = false; invalidateCheck(); },
};

// Diagnosis, scan, rig selection and read-back share one SysEx reply handler.
function exclusive(action: () => Promise<void>): () => Promise<void> {
  return async () => {
    if (busy) {
      if (action === scan && scanning) scanning = false;
      return;
    }
    busy = true;
    armed = false;
    heldWrites.clear();
    invalidateCheck();
    $btn('sendBtn').disabled = true;
    $sel('devSel').disabled = true;
    try {
      if (!(await liveCheckDone())) {
        setStatus('midiStatus', CHECK_BUSY, 'err');
        return;
      }
      await action();
    } finally {
      busy = false;
      $btn('sendBtn').disabled = !kemper.canSend();
      $sel('devSel').disabled = false;
    }
  };
}

export function initKemper(): void {
  if (APP) {
    setStatus(
      'midiStatus',
      'Nog niet verbonden. Sluit de Stage met een USB-kabel aan op de iPhone of iPad (USB-C, of bij Lightning de camera-adapter) en tik op Verbind MIDI.',
    );
  }
  for (const id of ['rigSel', 'inSel', 'outSel', 'ch', 'proto']) {
    $(id).addEventListener('change', () => { armed = false; invalidateCheck(); });
  }
  $('inSel').addEventListener('change', () => { act = { perf: null, slot: null }; prePerf = null; posFrom = $sel('inSel').value; });
  $('midiBtn').onclick = exclusive(async () => {
    try {
      access = await navigator.requestMIDIAccess({ sysex: true });
      access.onstatechange = fillPorts;
      fillPorts();
      // with no output, fillPorts' own status says what to check: "Verbonden" would hide it
      if (access.outputs.size) setStatus('midiStatus', 'Verbonden. Kies de Kemper-uitgang.', 'ok');
    } catch (e) {
      setStatus('midiStatus', 'MIDI geweigerd of niet beschikbaar: ' + (e as Error).message, 'err');
    }
  });
  $('selBtn').onclick = exclusive(async () => {
    try {
      const n = await prepareTarget();
      setStatus('scanSt', 'Rig geladen en gecontroleerd: "' + n + '" (via ' + confirmed?.level + '). Er is nog niets overschreven.', 'ok');
    } catch (e) {
      setStatus('scanSt', (e as Error).message, 'err');
    }
  });
  $in('ch').value = String(store.get('ch', 1));
  $sel('proto').value = store.get('proto', 'nrpn');
  $('ch').onchange = () => store.set('ch', +$in('ch').value);
  $('proto').onchange = () => store.set('proto', $sel('proto').value);
  $('scanBtn').onclick = exclusive(scan);
  renderRigs();
  $('testBtn').onclick = exclusive(diagnose);
}
