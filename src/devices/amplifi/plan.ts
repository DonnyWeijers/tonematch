// What ToneMatch sets on the FX100: Amp knobs (0-10 becomes 0-1) and the mix and on/off of the delay (a delay or echo
// model in FX1-3) and the reverb (FX4) in GuitarProc. Only parameters the live tone really has, holding a number
// between 0 and 1, are sent; the rest is reported as skipped. No DOM, so it can be unit-tested.

import type { Settings } from '../../tone/data.ts';
import type { Param, Tone } from './records.ts';

export interface PlanItem {
  block: string;
  param: string;
  /** 'b' = on/off, 'f' = number 0-1. */
  kind: 'b' | 'f';
  v: number | boolean;
  label: string;
}

/** Model of a block in the tone, '–' when the block is missing or empty. */
export const fxBlock = (t: Tone | null, symbol: string): string => t?.blocks.find((b) => b.symbol === symbol)?.flow || '–';

/** Words of a model name: "L6DigitalDelay" -> l6, digital, delay. */
export const fxWords = (s: string): string[] =>
  String(s)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);

/** Whole words only: "L6SineChorus" contains the letters "echo" but is not a delay. */
export const fxIsDelay = (s: string): boolean => fxWords(s).some((w) => w === 'delay' || w === 'echo');

/** A preset stores "DriveState", the editor sets "Drive": accept either name. */
export function fxParam(t: Tone | null, block: string, name: string): Param | undefined {
  const b = t?.blocks.find((x) => x.symbol === block);
  return b && (b.params[name + 'State'] || b.params[name]);
}

/** The settings to send for the current knobs; `only` limits it to one ToneMatch key (live changes). */
/** A ToneMatch knob (0-10) as an FX100 value (0-1); null when the knob holds no finite number in that range, so a
 *  damaged saved tone never becomes NaN on the device. */
export function fxScaled(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10 ? Math.round(v * 100) / 1000 : null;
}

export function fxPlan(
  t: Tone | null,
  vals: Settings,
  on: Record<string, boolean>,
  only?: string,
): { plan: PlanItem[]; skip: string[] } {
  const plan: PlanItem[] = [];
  const skip: string[] = [];
  const amp = (key: string, candidates: string[], label: string) => {
    if (only && only !== key) return;
    const n = candidates.find((c) => fxParam(t, 'Amp', c));
    if (!n) {
      skip.push(label + ' (niet in dit versterkermodel)');
      return;
    }
    const p = fxParam(t, 'Amp', n) as Param;
    if (p.type !== 3 || !((p.f as number) >= 0 && (p.f as number) <= 1)) {
      skip.push(label + ' (onverwacht bereik)');
      return;
    }
    const v = fxScaled(vals[key]);
    if (v === null) {
      skip.push(label + ' (ongeldige waarde)');
      return;
    }
    plan.push({ block: 'Amp', param: n, kind: 'f', v, label });
  };
  amp('gain', ['Drive', 'Gain'], 'Drive'); // clean models such as Line6SuperClean call it Gain
  amp('bass', ['Bass'], 'Bass');
  amp('mid', ['Mid', 'Middle'], 'Mid');
  amp('treble', ['Treble'], 'Treble');
  amp('presence', ['Presence'], 'Presence');

  const fxSlot = (slot: string | null | undefined, key: string, group: string, label: string) => {
    if (only && only !== key) return;
    if (!slot) {
      skip.push(label + ' (geen ' + label.toLowerCase() + 'model op deze toon)');
      return;
    }
    const n = slot.slice(2);
    const enable = fxParam(t, 'GuitarProc', 'FX' + n + 'Enable');
    const mix = fxParam(t, 'GuitarProc', 'FX' + n + 'Mix');
    if (enable && enable.type === 1) {
      plan.push({ block: 'GuitarProc', param: 'FX' + n + 'Enable', kind: 'b', v: !!on[group], label: label + ' aan/uit' });
    }
    const v = fxScaled(vals[key]);
    if (mix && mix.type === 3 && (mix.f as number) >= 0 && (mix.f as number) <= 1 && v !== null) {
      plan.push({ block: 'GuitarProc', param: 'FX' + n + 'Mix', kind: 'f', v, label: label + ' mix' });
    } else skip.push(label + ' mix');
  };
  fxSlot(['FX1', 'FX2', 'FX3'].find((s) => fxIsDelay(fxBlock(t, s))), 'dly_mix', 'dly', 'Delay');
  fxSlot(fxBlock(t, 'FX4') !== '–' ? 'FX4' : null, 'rev_mix', 'rev', 'Reverb');
  return { plan, skip };
}

/** Missing, malformed and out-of-range values are never candidates for a rewrite. */
export function fxValue(t: Tone, it: PlanItem): number | boolean | null {
  const p = fxParam(t, it.block, it.param);
  if (it.kind === 'b') return p?.type === 1 && (p.i === 0 || p.i === 1) ? !!p.i : null;
  return p?.type === 3 && p.f !== undefined && p.f >= 0 && p.f <= 1 ? p.f : null;
}

export function fxEqual(a: number | boolean | null, b: number | boolean | null): boolean {
  return typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.006 : a === b;
}

export function fxSame(t: Tone, it: PlanItem): boolean {
  return fxEqual(fxValue(t, it), it.v);
}
