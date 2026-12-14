// Line 6 AMPLIFi FX100 on the page: the Bluetooth log, the connection card, sending and live changes.

import { $, $btn, $in, $sel, notifyTop, setStatus, sleep } from '../../lib/dom.ts';
import { APP, FIREFOX, IOS, IPAD } from '../../lib/env.ts';
import { on, vals } from '../../state.ts';
import { G, type Group } from '../../tone/params.ts';
import type { Device } from '../device.ts';
import { fmtVer } from './bytes.ts';
import { clearReport, showReport, type CheckRow } from '../../ui/verification.ts';
import { sameSettings, sameTarget, verifyTone } from './verify.ts';
import type { Tone } from './records.ts';
import { fxBlock, fxPlan, fxSame, fxValue, fxEqual, type PlanItem } from './plan.ts';
import { suggestedAmp } from './models.ts';
import { Amplifi, type SetItem } from './session.ts';

const logLines: string[] = [];

function fxLog(text: string): void {
  logLines.push(new Date().toLocaleTimeString('nl-NL') + '  ' + text);
  if (logLines.length > 400) logLines.shift();
  $('fxLog').textContent = logLines.join('\n');
}

const fxSet = (text: string, kind: '' | 'ok' | 'err' = ''): void => setStatus('fxStatus', text, kind);

function noSendText(): string {
  // The app without the FX100 link (the App Store build): the values are set by hand.
  if (APP) {
    return 'Deze versie van de app maakt geen verbinding met de FX100. Neem de waarden zelf over op de FX100 of in de app van de fabrikant: Drive, de EQ en de mix van delay en reverb (ToneMatch 0-10 = de knopstand).';
  }
  if (IOS) {
    return (
      'Op iPhone en iPad kan geen enkele browser de FX100 bedienen: de browser kan geen Bluetooth-seriële verbinding openen (elke browser op iOS gebruikt de motor van Safari), en de FX100 praat daar alleen met apps. Zoeken, de voorgestelde toon en de toonanalyse werken wel. ' +
      (IPAD
        ? 'Tip: zet de AMPLIFi Remote-app in Split View naast ToneMatch en neem de waarden over (Drive, EQ, mix van delay en reverb; ToneMatch 0-10 = de knopstand in de app). '
        : 'Tip: neem de waarden over in de AMPLIFi Remote-app (Drive, EQ, mix van delay en reverb). ') +
      'Of stuur de toon vanaf een computer met Chrome of Edge.'
    );
  }
  return 'Deze browser kan geen Bluetooth-seriële verbinding openen (Web Serial). Gebruik Chrome of Edge 117 of nieuwer op een computer; zoeken en de voorgestelde toon werken hier wel.';
}

export const FX = new Amplifi({
  log: fxLog,
  status: fxSet,
  statusIsError: () => /err/.test($('fxStatus').className),
  ui: fxUi,
  event: fxEvent,
  noSerialText: noSendText,
  browserNotes: () =>
    FIREFOX
      ? [
          'Firefox: Bluetooth via Web Serial is in Firefox niet getest en Firefox toont alle seriële poorten. Werkt het niet, gebruik dan Chrome of Edge.',
        ]
      : [],
});

let sending = false;
let interrupted = false;
let active: PlanItem[] = [];
let monitored: { tone: Tone; plan: PlanItem[] } | null = null;
let pollTimer: ReturnType<typeof setTimeout> | undefined;

function stopMonitor(): void {
  clearTimeout(pollTimer);
  monitored = null;
}

function changed(message: string): void {
  interrupted = true;
  liveGen++;
  FX.cancelLive();
  clearReport();
  $in('live').checked = false;
  $in('fxChangeAmp').checked = false;
  previewAmp();
  fxLog(message);
  setStatus('sendStatus', message + ' Live bijsturen staat uit. Lees de toon opnieuw.', 'err');
}

function fxEvent(block: string, param: string, value: number | boolean): void {
  const name = param.replace(/State$/, '');
  const item = (monitored?.plan ?? active).find(it => it.block === block && it.param === name);
  if (item) {
    const expected = monitored ? fxValue(monitored.tone, item) : item.v;
    if (!fxEqual(expected, value)) changed('Op de FX100 gewijzigd: ' + item.label + '.');
    return;
  }
  liveEvent(block, name, value);
}

// Live editing guard (#39). Outside a full send, live knob changes are planned against a tone that is confirmed by
// reading it again: before a write when the last confirmation is older than CONFIRM_MS, and every IDLE_MS while
// nothing happens. Another tone name, block model or FX layout (a delay moved to another slot) stops live editing
// before anything is written. A parameter event for a setting ToneMatch writes, with a value it did not send, stops
// it too. While a full send runs, its own checks apply and the guard sends nothing.
const CONFIRM_MS = 1500;
const IDLE_MS = 5000;
let guard: { tone: Tone; at: number } | null = null;
let confirming = false;
const heldKeys = new Set<string>();
/** Values sent live in the last ECHO_MS per "block.param", newest last: an event echoing one of them is
 *  ToneMatch's own change. */
const ECHO_MS = 3000;
const sentLive = new Map<string, { v: number | boolean; at: number }[]>();
/** The value ToneMatch last sent live per "block.param": what the FX100 should hold now. */
const lastLive = new Map<string, number | boolean>();
/** The knob a queued live change came from, to hold it again when it is no longer confirmed when its turn comes. */
const liveKnobOf = new Map<string, string>();

/** A manual "Lees toon" is running: the live guard waits for the tone it reads. */
let rereading = false;
const liveOn = (): boolean => $in('live').checked && !sending && !interrupted && !rereading && FX.ready;
/** Live-editing generation: every change is planned in one, and goes out only while it is still current. A new
 *  read of the tone, an interruption, live off and a send each start a new one, also for a change already inside
 *  the session waiting for a late reply. */
let liveGen = 0;

function resetGuard(): void {
  liveGen++;
  guard = null;
  heldKeys.clear();
  sentLive.clear();
  lastLive.clear();
  liveKnobOf.clear();
  FX.cancelLive();
}

/** The value the FX100 held before each change in flight, to restore when the FX100 refuses it. */
const prevLive = new Map<string, number | boolean | undefined>();

/** Called as a live change leaves: only from then on is its echo ToneMatch's own. */
function remember(it: SetItem): void {
  const key = it.block + '.' + it.param;
  const now = Date.now();
  const list = (sentLive.get(key) ?? []).filter((x) => now - x.at < ECHO_MS);
  list.push({ v: it.v, at: now });
  sentLive.set(key, list);
  prevLive.set(key, lastLive.get(key));
  lastLive.set(key, it.v);
}

/** A live change the FX100 refused or did not confirm is not what it holds. */
function liveDone(it: SetItem, sent: boolean, ok: boolean): void {
  if (!sent || ok || it.gen !== liveGen) return;
  const key = it.block + '.' + it.param;
  sentLive.set(key, (sentLive.get(key) ?? []).filter((x) => x.v !== it.v));
  if (lastLive.get(key) === it.v) {
    const prev = prevLive.get(key);
    if (prev === undefined) lastLive.delete(key);
    else lastLive.set(key, prev);
  }
}

/** Right before a queued live change goes out: the tone must still be the one confirmed less than CONFIRM_MS ago.
 *  If the confirmation is older (a slow answer held the queue), the change is held and confirmed again first. */
function stillConfirmed(it: SetItem): boolean {
  if (it.gen !== liveGen || !liveOn() || !guard) return false;
  if (Date.now() - guard.at <= CONFIRM_MS) {
    remember(it);
    return true;
  }
  const knob = liveKnobOf.get(it.block + '.' + it.param);
  if (knob) {
    heldKeys.add(knob);
    setTimeout(() => void flushLive(), 0);
  }
  return false;
}

function liveEvent(block: string, param: string, value: number | boolean): void {
  const base = guard?.tone ?? FX.tone;
  if (!liveOn() || !base) return;
  const item = fxPlan(base, vals, on).plan.find((it) => it.block === block && it.param === param);
  if (!item) return;
  const key = block + '.' + param;
  const now = Date.now();
  // own changes: what was sent in the last few seconds (events can lag), and the value the FX100 should hold now
  const recent = (sentLive.get(key) ?? []).filter((x) => now - x.at < ECHO_MS).map((x) => x.v);
  const known = [...recent, lastLive.has(key) ? (lastLive.get(key) as number | boolean) : fxValue(base, item)];
  if (!known.some((v) => fxEqual(v, value))) changed('Op de FX100 gewijzigd: ' + item.label + '.');
}

/** Reads the live tone and compares it with the one the knobs were planned against. The confirmation counts from
 *  when the read was asked: the amp may have taken the tone long before its answer arrived. */
async function confirmTone(): Promise<boolean> {
  const base = guard?.tone ?? FX.tone;
  if (!base) return false;
  confirming = true;
  const gen = liveGen;
  try {
    const asked = Date.now();
    const now = await FX.snapshot();
    if (!liveOn() || gen !== liveGen) return false;
    if (!sameTarget(base, now)) {
      changed('Andere toon, ander model of andere effectvolgorde op de FX100.');
      return false;
    }
    if (Date.now() - asked > CONFIRM_MS) {
      changed('De FX100 antwoordde te traag om de toon te controleren.');
      return false;
    }
    guard = { tone: now, at: asked };
    return true;
  } catch {
    if (liveOn()) changed('De FX100 kon niet opnieuw worden gelezen.');
    return false;
  } finally {
    confirming = false;
  }
}

async function flushLive(): Promise<void> {
  if (confirming) return; // the running confirmation sends the held keys
  if (!guard || Date.now() - guard.at > CONFIRM_MS) {
    if (!(await confirmTone())) {
      heldKeys.clear();
      return;
    }
  }
  if (!liveOn() || !guard) {
    heldKeys.clear();
    return;
  }
  for (const key of heldKeys) {
    for (const it of fxPlan(guard.tone, vals, on, key).plan) {
      liveKnobOf.set(it.block + '.' + it.param, key);
      FX.queue({ ...it, gen: liveGen });
    }
  }
  heldKeys.clear();
}

/** Idle check while live editing is on; nothing while a send, a confirmation or a live write is busy, or while the
 *  full-send monitor runs (it reads the tone itself). */
function guardTick(): void {
  if (!liveOn() || monitored || confirming || FX.changing) return;
  if (guard && Date.now() - guard.at < IDLE_MS) return;
  void confirmTone().then((ok) => {
    // knob changes made while this check ran were held for it
    if (!heldKeys.size) return;
    if (ok) void flushLive();
    else heldKeys.clear();
  });
}

// Firmware may omit parameter events. Only poll while the last full-send report is current.
async function monitor(): Promise<void> {
  const snapshot = monitored;
  if (!snapshot || !FX.ready) return;
  try {
    const current = await FX.snapshot();
    if (monitored !== snapshot) return;
    if (!sameSettings(snapshot.tone, current, snapshot.plan)) {
      changed('De toon of instellingen op de FX100 zijn gewijzigd.');
      return;
    }
    pollTimer = setTimeout(monitor, 8000);
  } catch {
    if (monitored === snapshot) changed('De FX100 kon niet opnieuw worden gecontroleerd.');
  }
}

function ensureActive(): void {
  if (interrupted || !FX.ready) throw new Error('Controle onderbroken. Lees de toon opnieuw.');
}

function display(v: number | boolean | null): string | null {
  return v === null ? null : typeof v === 'boolean' ? (v ? 'Aan' : 'Uit') : v.toFixed(3);
}

export function previewAmp(reset = false): void {
  const change = $in('fxChangeAmp');
  const current = fxBlock(FX.tone, 'Amp');
  const target = FX.ready && current !== '–' ? suggestedAmp($sel('cat').value, FX.ids) : undefined;
  change.disabled = !target || current === target || sending;
  if (reset || !target || current === target) change.checked = false;
  $('fxPreview').textContent = !FX.ready ? 'Verbind de FX100 om het model te zien.'
    : !target ? 'Geen passend model gevonden. Behoud ' + current + '.'
    : current === target ? 'Huidig model: ' + current + '. Geen wissel nodig.'
    : change.checked ? 'Bij sturen: ' + current + ' → ' + target + '. Zet het volume eerst laag.'
    : 'Behoud ' + current + '. Voorstel: ' + target + '.';
}

function fxUi(): void {
  if (!FX.ready && monitored) clearReport();
  previewAmp();
  $('fxBtn').textContent = FX.port ? 'Verbreek' : 'Verbind via Bluetooth';
  $btn('fxReadBtn').disabled = sending || !FX.ready;
  const t = FX.tone;
  $('fxInfo').textContent = FX.ready
    ? `Firmware ${fmtVer(FX.fw)}` +
      (t
        ? ` · live toon "${t.name || 'naamloos'}" · Amp ${fxBlock(t, 'Amp')} · FX1-4: ${['FX1', 'FX2', 'FX3', 'FX4'].map((s) => fxBlock(t, s)).join(', ')}`
        : '')
    : '';
  if (FX.ready && !/err/.test($('fxStatus').className)) fxSet('Verbonden. Wijzigingen gaan naar de live toon van de FX100.', 'ok');
  notifyTop();
}

/** Sends one knob (live), after the guard has confirmed the tone. */
function fxLive(key: string): void {
  if (!liveOn() || !FX.tone) return;
  heldKeys.add(key);
  void flushLive();
}

async function fxSend(): Promise<void> {
  const st = 'sendStatus';
  if (!FX.ready) {
    setStatus(st, 'Verbind eerst de FX100 (Stap 1, Verbind via Bluetooth).', 'err');
    return;
  }
  if (sending) return;
  if (FX.changing) {
    setStatus(st, 'Wacht tot de laatste knopwijziging is verwerkt en probeer opnieuw.', 'err');
    return;
  }
  clearReport();
  interrupted = false;
  resetGuard();
  const locked = [$('groups'), $('catChips'), $('gtrChips'), $('goBtn').closest('section')!];
  for (const element of locked) element.inert = true;
  for (const id of ['cat', 'gtr', 'live', 'saveBtn']) $in(id).disabled = true;
  const target = $in('fxChangeAmp').checked ? suggestedAmp($sel('cat').value, FX.ids) : undefined;
  const original = fxBlock(FX.tone, 'Amp');
  const values = { ...vals };
  const enabled = { ...on };
  sending = true;
  $btn('sendBtn').disabled = true;
  $sel('devSel').disabled = true;
  $btn('fxBtn').disabled = true;
  $btn('fxReadBtn').disabled = true;
  $in('fxChangeAmp').disabled = true;
  $(st).className = 'status';
  try {
    $(st).textContent = 'Live toon lezen…';
    // When the tone was last read, as in confirmTone: each write needs a read asked less than CONFIRM_MS before it
    // leaves. A write that waited longer (a late reply to an earlier write, a slow link) reads the tone again first.
    let fresh = Date.now();
    let t = await FX.readLive();
    if (target && fxBlock(t, 'Amp') !== target) {
      if (fxBlock(t, 'Amp') !== original) throw new Error('De versterker is gewijzigd. Controleer het voorstel opnieuw.');
      $(st).textContent = 'Versterker wisselen naar ' + target + '…';
      fresh = Date.now();
      t = await FX.loadAmp(target);
    }
    const { plan, skip } = fxPlan(t, values, enabled);
    if (!plan.length) {
      throw new Error('niets te sturen: de live toon heeft geen Amp-, delay- of reverbinstellingen die ToneMatch herkent.');
    }
    active = plan;
    const refused = new Set<PlanItem>();
    const ready = () => !interrupted && FX.ready && Date.now() - fresh <= CONFIRM_MS;
    const refresh = async () => {
      const asked = Date.now();
      const now = await FX.snapshot();
      ensureActive();
      if (!sameTarget(t, now)) throw new Error('Andere toon, ander model of andere effectvolgorde op de FX100. Sturen gestopt.');
      if (Date.now() - asked > CONFIRM_MS) throw new Error('De FX100 antwoordde te traag om de toon te controleren.');
      fresh = asked;
    };
    const send = async (it: PlanItem) => {
      ensureActive();
      if (!ready()) await refresh();
      let held = false;
      let ok = await FX.setParam(it.block, it.param, it.kind, it.v, () => ready() || !(held = true));
      if (held) {
        // it waited too long to leave: confirm the tone again, then once more
        ensureActive();
        await refresh();
        held = false;
        ok = await FX.setParam(it.block, it.param, it.kind, it.v, () => ready() || !(held = true));
        if (held) throw new Error('De FX100 antwoordt te traag. Sturen gestopt.');
      }
      ensureActive();
      return ok;
    };
    for (const [i, it] of plan.entries()) {
      $(st).textContent = `Sturen ${i + 1}/${plan.length}: ${it.label}…`;
      if (!(await send(it))) refused.add(it);
    }
    $(st).textContent = 'Teruglezen ter controle…';
    let readAt = 0;
    const { back, retried } = await verifyTone(t, plan, refused, async () => {
      await sleep(300);
      ensureActive();
      readAt = Date.now();
      const tone = await FX.readLive();
      ensureActive();
      fresh = readAt;
      return tone;
    }, send);
    ensureActive();
    const wrong = plan.filter(it => !fxSame(back, it)).map(it => it.label);
    const rows: CheckRow[] = plan.map(it => ({
      label: it.label, expected: display(it.v)!, actual: display(fxValue(back, it)),
      matches: fxSame(back, it), retried: retried.has(it),
      note: refused.has(it) ? 'Schrijfopdracht niet bevestigd' : undefined,
    }));
    if (target) rows.unshift({ label: 'Versterkermodel', expected: target, actual: fxBlock(back, 'Amp'), matches: true });
    for (const label of skip) rows.push({ label, expected: '—', actual: null, matches: false, note: 'Overgeslagen' });
    showReport(rows, 'FX100-waarden (0–1) en schakelaars. Een streepje betekent dat de waarde niet beschikbaar is.', stopMonitor);
    monitored = { tone: back, plan };
    guard = { tone: back, at: readAt }; // from when the last read was asked, as in confirmTone
    pollTimer = setTimeout(monitor, 8000);
    setStatus(
      st,
      (target ? 'Model bevestigd: ' + target + '. ' : '') +
        `${plan.length - wrong.length} van ${plan.length} instellingen staan op de FX100 (teruggelezen).` +
        (wrong.length ? ' Niet bevestigd: ' + wrong.join(', ') + '.' : '') +
        (retried.size ? ' Eenmaal opnieuw gestuurd: ' + retried.size + '.' : '') +
        (refused.size ? ' Schrijfopdracht niet bevestigd: ' + [...refused].map(it => it.label).join(', ') + '.' : '') +
        (skip.length ? ' Overgeslagen: ' + skip.join(', ') + '.' : '') +
        ' Alleen de live toon is veranderd: opslaan doe je op de FX100.',
      wrong.length || refused.size ? 'err' : 'ok',
    );
  } catch (e) {
    interrupted = true;
    $in('live').checked = false;
    setStatus(st, 'Mislukt: ' + (e as Error).message, 'err');
  } finally {
    active = [];
    sending = false;
    for (const element of locked) element.inert = false;
    for (const id of ['cat', 'gtr', 'live', 'saveBtn']) $in(id).disabled = false;
    $sel('devSel').disabled = false;
    fx100.buttons(fx100.canSend());
    previewAmp(true);
    $btn('sendBtn').disabled = !fx100.canSend();
  }
}

// The FX100 only has these ToneMatch knobs (Definition, Clarity, cab, drive and modulation blocks do not exist there)
const FXKEEP: Record<string, string[]> = { amp: ['gain'], eq: ['bass', 'mid', 'treble', 'presence'], dly: ['dly_mix'], rev: ['rev_mix'] };
const FXT: Record<string, string> = { amp: 'Versterker (Amp)', dly: 'Delay (FX1-3)', rev: 'Reverb (FX4)' };
const FXG: Record<string, Group> = Object.fromEntries(
  Object.entries(FXKEEP).map(([g, keys]) => [
    g,
    {
      ...G[g],
      t: FXT[g] || G[g].t,
      p: Object.fromEntries(keys.map((k) => [k, k === 'gain' ? [G[g].p[k][0], 'Drive', G[g].p[k][2]] : G[g].p[k]])),
    } as Group,
  ]),
);

export const fx100: Device = {
  id: 'fx100',
  name: 'Line 6 AMPLIFi FX100',
  short: 'FX100',
  sendTo: 'FX100',
  pill: 'Bluetooth',
  sendLabel: 'Stuur naar FX100',
  statusId: 'fxStatus',
  audioMatch: /amplifi|fx ?100|line ?6/i,
  audioHint: 'Dit lijkt niet de FX100: kies de AMPLIFi FX100 in de lijst (USB-kabel).',
  canSend: () => !!navigator.serial,
  noSendText,
  noteText: () =>
    'Het versterkermodel blijft standaard gelijk. Kies cab en effecten zelf op de FX100. ToneMatch zet Drive, de EQ en de mix en aan/uit van de delay (een delay- of echomodel in FX1-3) en de reverb (FX4) op de live toon, en leest die daarna terug ter controle. Opslaan doe je op de FX100 zelf.',
  groups: () => FXG,
  recText: (g, t) => (g === 'amp' ? t.replace(/^Zoek een /, 'Kies op de FX100 een ').replace(/profiel/g, 'versterkermodel') : t),
  send: fxSend,
  invalidateCheck: () => {
    if (sending) interrupted = true;
    if (monitored) clearReport();
  },
  liveKnob: (_g, key) => fxLive(key),
  liveSwitch: (g) => fxLive(g === 'dly' ? 'dly_mix' : 'rev_mix'),
  onLiveToggle: () => {
    if (interrupted && $in('live').checked) {
      $in('live').checked = false;
      setStatus('sendStatus', 'Klik op “Lees toon” voordat je live bijstuurt.', 'err');
    }
    if (!$in('live').checked) resetGuard();
  },
  targetLabel: () => (FX.tone ? 'Live: ' + (FX.tone.name || 'naamloos') : 'Geen toon gelezen'),
  targetReady: () => FX.ready,
  errorLed: () => true,
  buttons: (ok) => {
    $btn('fxBtn').disabled = !ok;
    $btn('fxReadBtn').disabled = !(ok && FX.ready);
  },
  release: async () => {
    if (monitored) clearReport();
    if (FX.port) await FX.disconnect();
  },
};

export function initFx100(): void {
  if (APP) {
    $('fxNote').textContent =
      'Koppel de FX100 in Instellingen > Bluetooth en sluit de AMPLIFi Remote-app helemaal: de FX100 accepteert één bediening tegelijk. ToneMatch past alleen de live toon aan: opslaan doe je op de FX100 zelf.';
  }
  $in('fxChangeAmp').onchange = () => previewAmp();
  FX.liveCheck = stillConfirmed;
  FX.liveDone = liveDone;
  setInterval(guardTick, 1000);
  $('fxBtn').onclick = async () => {
    if (FX.port) {
      await FX.disconnect();
      return;
    }
    $btn('fxBtn').disabled = true;
    try {
      await FX.connect();
      interrupted = false;
      resetGuard();
    } catch (e) {
      const msg = (e as Error).message;
      fxLog('Mislukt: ' + msg);
      fxSet(msg, 'err');
      await FX.disconnect();
    } finally {
      $btn('fxBtn').disabled = !fx100.canSend();
      fxUi();
    }
  };
  $('fxReadBtn').onclick = async () => {
    if (sending || !FX.ready) return;
    clearReport();
    $btn('fxReadBtn').disabled = true;
    $btn('sendBtn').disabled = true;
    // no live confirmation or change while the new tone is read: they belong to the tone before it
    rereading = true;
    resetGuard();
    try {
      await FX.readLive();
      interrupted = false;
      resetGuard();
      setStatus('sendStatus', 'Live toon opnieuw gelezen.', 'ok');
    } catch (e) {
      changed((e as Error).message);
    } finally {
      rereading = false;
      $btn('fxReadBtn').disabled = !FX.ready;
      $btn('sendBtn').disabled = !fx100.canSend();
    }
  };
}
