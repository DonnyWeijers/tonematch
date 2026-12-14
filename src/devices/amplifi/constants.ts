/*! Line 6 AMPLIFi protocol: TypeScript port of the protocol in Amplifree (https://github.com/zz9pa/Amplifree),
 * Copyright 2026 Amplifree contributors, Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0).
 * See NOTICE.md and LICENSE in https://github.com/DonnyWeijers/tonematch. Changed: ported from Kotlin, and limited
 * to connecting, reading the live tone and setting live parameters. */

// Layers: Bluetooth SPP -> "IAP x" sync -> RSMC frames (CRC-16) -> BSP header -> one stream per service
// (editor 0x03ED, librarian 0x03EF) -> commands {id, length, arguments} and replies {type, length, data}.
// Safety: only the commands in COMMANDS_ALLOWED are ever sent (read + edit the live tone). Saving, loading presets,
// changing non-amp models and firmware/update commands do not exist in this code.

export const AF = {
  /** Serial Port Profile: the FX100's Bluetooth RFCOMM service. */
  SPP: '00001101-0000-1000-8000-00805f9b34fb',
  /** Service ids (BSP aux) of the editor and the librarian, and the host's source ids for them. */
  ED: 0x03ed,
  LIB: 0x03ef,
  SRC_ED: 0x2002,
  SRC_LIB: 0x2003,
  /** RSMC window: frames in flight before the amp must acknowledge. */
  WIN: 8,
  GET_VERSION: 1,
  GET_SYM_SIZE: 2,
  GET_SYM: 3,
  HANDSHAKE: 4,
  LIB_GET_PRESET: 0x0b,
  ED_LOAD_MODEL: 8,
  ED_SET_PARAM: 10,
  ED_DIRTY: 0x0f,
  ED_FBV: 0x10,
  /** Oldest firmware ToneMatch talks to: 1.0.4. */
  MIN_FW: 0x01000400,
} as const;

/** The only commands ToneMatch sends, per service. Anything else is refused before it reaches the amp. */
export const COMMANDS_ALLOWED: Readonly<Record<number, ReadonlySet<number>>> = {
  [AF.ED]: new Set([AF.GET_VERSION, AF.HANDSHAKE, AF.ED_LOAD_MODEL, AF.ED_SET_PARAM, AF.ED_DIRTY, AF.ED_FBV]),
  [AF.LIB]: new Set([AF.GET_VERSION, AF.GET_SYM_SIZE, AF.GET_SYM, AF.HANDSHAKE, AF.LIB_GET_PRESET]),
};

/** The parameters ED_SET_PARAM may set, checked at the command choke point as a second line of defence behind the
 *  plan (plan.ts): the amp's drive and EQ knobs, and the on/off and mix of FX1-4. On/off is 0 or 1, a knob or mix a
 *  finite number from 0 to 1. */
export function setParamAllowed(block: string, param: string, kind: 'b' | 'f', v: number | boolean): boolean {
  const knob = block === 'Amp' && /^(Drive|Gain|Bass|Mid|Middle|Treble|Presence)$/.test(param);
  const mix = block === 'GuitarProc' && /^FX[1-4]Mix$/.test(param);
  const enable = block === 'GuitarProc' && /^FX[1-4]Enable$/.test(param);
  if (kind === 'b') return enable && typeof v === 'boolean';
  return (knob || mix) && typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}
