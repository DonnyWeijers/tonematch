import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ascii, concat, crc16, crc32, fmtVer, u32 } from '../../src/devices/amplifi/bytes.ts';
import { bsp, bspParse, RsmcDecoder, rsmc, splitBsp } from '../../src/devices/amplifi/frames.ts';
import { setParamAllowed } from '../../src/devices/amplifi/constants.ts';
import { isAmpModel, suggestedAmp } from '../../src/devices/amplifi/models.ts';
import { fxIsDelay, fxPlan, fxSame } from '../../src/devices/amplifi/plan.ts';
import { decodePreset, Records, symNames, symValid, type Tone } from '../../src/devices/amplifi/records.ts';

test('checksums: CRC-16/CCITT-FALSE and CRC-32 check values', () => {
  assert.equal(crc16(ascii('123456789')), 0x29b1);
  assert.equal(crc32(ascii('123456789')), 0xcbf43926);
});

test('firmware version', () => assert.equal(fmtVer(0x02600000), '2.60.0'));

test('RSMC frames survive junk and arbitrary chunking; bad checksums are counted', () => {
  const a = rsmc(5, 7, 15, ascii('abcd'));
  const b = rsmc(6, 7, 15);
  const broken = rsmc(9, 9, 17, ascii('wxyz'));
  broken[13] ^= 1;
  const all = concat(new Uint8Array([0x13, 0x55, 0x00]), a, broken, b);
  const dec = new RsmcDecoder();
  const frames = [];
  for (let i = 0; i < all.length; i += 3) frames.push(...dec.push(all.subarray(i, i + 3)));
  assert.deepEqual(frames.map((f) => [f.seq, f.ack, f.nak, new TextDecoder().decode(f.p)]), [[5, 7, 15, 'abcd'], [6, 7, 15, '']]);
  assert.equal(dec.bad, 1);
});

test('BSP header round trip and splitting of padded frames', () => {
  assert.deepEqual(bspParse(bsp(1, 5, 0x03ed, 0x2002)), { type: 1, flags: 2, dst: 5, src: 0x2002, aux: 0x03ed });
  const f1 = concat(bsp(1, 5, 1, 2), ascii('hello'), new Uint8Array(3));
  const f2 = concat(bsp(2, 4, 1, 2), ascii('abcd'));
  assert.deepEqual(splitBsp(concat(f1, f2)).map((f) => f.length), [13, 12]);
});

test('records: skips the version word and reassembles split records', () => {
  const r = new Records();
  r.skip = 4;
  const data = concat(u32(1), u32(1), u32(3), ascii('abc'), u32(2), u32(0));
  const got = [...r.feed(data.subarray(0, 9)), ...r.feed(data.subarray(9))];
  assert.deepEqual(got.map((x) => [x.type, new TextDecoder().decode(x.data)]), [[1, 'abc'], [2, '']]);
});

// Symbol table and preset builders (the amp's formats)
const NAMES = ['Amp', 'GuitarProc', 'FX2', 'FX3', 'L6SineChorus', 'L6DigitalDelay', 'BassState', 'FX3EnableState', 'FX3MixState', 'PresetName'];
function table(names: string[]): Uint8Array {
  const blob = ascii(names.map((n) => n + '\0').join(''));
  const t = new Uint8Array(8 + names.length * 12 + blob.length);
  const d = new DataView(t.buffer);
  d.setUint32(0, names.length, true);
  d.setUint32(4, t.length, true);
  t.set(blob, 8 + names.length * 12);
  return t;
}
const rec = (key: number, type: number, v: Uint8Array = new Uint8Array(0)) => {
  const h = new Uint8Array(6);
  new DataView(h.buffer).setInt32(0, key, true);
  new DataView(h.buffer).setUint16(4, type, true);
  return concat(h, v);
};
const f32 = (v: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return b;
};
const id = (n: string) => NAMES.indexOf(n);

test('symbol table', () => {
  assert.ok(symValid(table(NAMES)));
  assert.deepEqual(symNames(table(NAMES)), NAMES);
  assert.ok(!symValid(table(NAMES).subarray(0, 40)));
});

test('preset decoding: name, blocks, models and parameters', () => {
  const name = ascii('Acoustic beauty\0');
  const body = concat(
    rec(id('PresetName'), 4, concat(u32(name.length), name)),
    rec(0x80000000 | 0, 2, u32(1)),
    rec(0x80000003 | 0, 2, u32(id('FX3'))),
    rec(0x80000005 | 0, 2, u32(id('L6DigitalDelay'))),
    rec(0x80000003 | 0, 2, u32(id('Amp'))),
    rec(id('BassState'), 3, f32(0.5)),
  );
  const t = decodePreset(body, NAMES);
  assert.equal(t.name, 'Acoustic beauty');
  assert.deepEqual(t.blocks.map((b) => [b.symbol, b.flow]), [['FX3', 'L6DigitalDelay'], ['Amp', null]]);
  assert.equal(t.blocks[1].params.BassState.f, 0.5);
});

// The tone of a real FX100 (first hardware test): chorus in FX2, delay in FX3, Line6SuperClean calls Drive "Gain"
const REAL: Tone = {
  name: 'Acoustic beauty',
  blocks: [
    { symbol: 'GuitarProc', flow: 'ToneMatchGuitarFlow', params: Object.fromEntries(['FX2', 'FX3', 'FX4'].flatMap((s) => [[s + 'EnableState', { type: 1, i: 1 }], [s + 'MixState', { type: 3, f: 0.3 }]])) },
    { symbol: 'FX2', flow: 'L6SineChorus', params: {} },
    { symbol: 'FX3', flow: 'L6DigitalDelay', params: {} },
    { symbol: 'FX4', flow: 'MediumHall', params: {} },
    { symbol: 'Amp', flow: 'Line6SuperClean', params: { BassState: { type: 3, f: 0.59 }, MidState: { type: 3, f: 0.47 }, GainState: { type: 3, f: 0.06 } } },
  ],
};

test('delay models by whole word: a chorus is not an echo', () => {
  for (const m of ['L6DigitalDelay', 'TapeEcho', 'MultiHeadDelay', 'L6PingPongDelay']) assert.ok(fxIsDelay(m), m);
  for (const m of ['L6SineChorus', 'StereoSquareChorus', 'MediumHall']) assert.ok(!fxIsDelay(m), m);
});

test('plan for the real tone: delay goes to FX3, missing knobs are reported', () => {
  const vals = { gain: 5, bass: 6, mid: 4, treble: 5, presence: 5, dly_mix: 2, rev_mix: 3 };
  const { plan, skip } = fxPlan(REAL, vals, { dly: true, rev: false });
  assert.deepEqual(plan.map((p) => `${p.block}.${p.param}=${p.v}`), [
    'Amp.Gain=0.5', 'Amp.Bass=0.6', 'Amp.Mid=0.4', 'GuitarProc.FX3Enable=true', 'GuitarProc.FX3Mix=0.2', 'GuitarProc.FX4Enable=false', 'GuitarProc.FX4Mix=0.3',
  ]);
  assert.deepEqual(skip, ['Treble (niet in dit versterkermodel)', 'Presence (niet in dit versterkermodel)']);
  assert.deepEqual(fxPlan(REAL, vals, {}, 'dly_mix').plan.map((p) => p.param), ['FX3Enable', 'FX3Mix']);
  assert.ok(fxSame(REAL, plan[1]) === false && fxSame(REAL, { ...plan[1], v: 0.59 }));
});

test('plan never yields a non-finite value: damaged knob values are skipped', () => {
  const vals = { gain: NaN, bass: Infinity, mid: '4' as unknown as number, treble: -1, presence: 11, dly_mix: undefined as unknown as number, rev_mix: 3 };
  const { plan, skip } = fxPlan(REAL, vals, { dly: true, rev: true });
  for (const p of plan) if (p.kind === 'f') assert.ok(Number.isFinite(p.v) && (p.v as number) >= 0 && (p.v as number) <= 1, p.param);
  assert.deepEqual(plan.filter((p) => p.kind === 'f').map((p) => p.param), ['FX4Mix']);
  assert.ok(skip.includes('Drive (ongeldige waarde)') && skip.includes('Bass (ongeldige waarde)') && skip.includes('Delay mix'));
});

test('set-parameter allow-list at the command choke point: amp knobs and FX1-4 mix and on/off only', () => {
  for (const [b, p] of [['Amp', 'Drive'], ['Amp', 'Gain'], ['Amp', 'Middle'], ['Amp', 'Presence'], ['GuitarProc', 'FX3Mix']] as const) {
    assert.ok(setParamAllowed(b, p, 'f', 0.5), b + '.' + p);
  }
  assert.ok(setParamAllowed('GuitarProc', 'FX4Enable', 'b', true));
  for (const [b, p, k, v] of [
    ['Amp', 'Volume', 'f', 0.5], ['Cab', 'Drive', 'f', 0.5], ['FX2', 'Time', 'f', 0.5], ['GuitarProc', 'FX5Mix', 'f', 0.5],
    ['GuitarProc', 'FX1Enable', 'f', 1], ['GuitarProc', 'FX1Mix', 'b', true], ['Amp', 'Drive', 'f', NaN],
    ['Amp', 'Drive', 'f', 1.5], ['Amp', 'Drive', 'f', -0.1], ['Amp', 'DriveState', 'f', 0.5],
  ] as const) assert.ok(!setParamAllowed(b, p, k, v), `${b}.${p} ${k} ${v}`);
});

test('suggested FX100 amps must be known, present and matched to the category', () => {
  const ids = new Map([['Line6Insane', 0], ['Line6SuperClean', 2], ['FX3', 4]]);
  assert.equal(suggestedAmp('clean', ids), 'Line6SuperClean');
  assert.equal(suggestedAmp('high_gain', ids), 'Line6Insane');
  ids.set('TreadplateDual', 5);
  assert.equal(suggestedAmp('high_gain', ids), 'TreadplateDual');
  assert.equal(suggestedAmp('lead', ids), undefined);
  assert.equal(suggestedAmp('constructor', ids), undefined);
  assert.equal(isAmpModel('FX3'), false);
  assert.equal(isAmpModel('L6DigitalDelay'), false);
});
