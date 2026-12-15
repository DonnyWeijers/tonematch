// The general flow and the Kemper path (Chromium, simulated Kemper).
import { expect, test } from '@playwright/test';
import { open, search, text } from './fixtures.ts';

const nrpn = (page: number, num: number, v: number) => {
  const x = Math.round((v / 10) * 16383);
  return [[0xb0, 99, page], [0xb0, 98, num], [0xb0, 6, x >> 7], [0xb0, 38, x & 127]];
};
const sent = (page: import('@playwright/test').Page) => page.evaluate(() => (window as any).__kemper.sent as number[][]);

test('fonts: part of the page, loading it asks no other server', async ({ page }) => {
  const hosts = new Set<string>();
  page.on('request', (r) => { if (/^https?:/.test(r.url())) hosts.add(new URL(r.url()).host) });
  const errors = await open(page);
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    const specs = ['400 14px Inter', '700 20px "Space Grotesk"', '500 12px "JetBrains Mono"'];
    await Promise.all(specs.map((f) => document.fonts.load(f)));
    return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/"/g, '')).sort();
  });
  expect(loaded).toEqual(['Inter', 'JetBrains Mono', 'Space Grotesk']);
  expect([...hosts]).toEqual(['tonematch.test']);
  expect(errors).toEqual([]);
});

test('search, suggestion, guitars, remembered tone and version', async ({ page }) => {
  const errors = await open(page);
  const version = await page.locator('meta[name="version"]').getAttribute('content');
  await expect(text(page, 'ver')).toHaveText('ToneMatch v' + version);
  await expect(text(page, 'ver')).toHaveAttribute('href', 'https://github.com/DonnyWeijers/tonematch/releases/tag/v' + version);
  await search(page);
  await expect(text(page, 'song')).toHaveText('Sultans of Swing – Dire Straits');
  await expect(text(page, 'desc')).toContainText('Artiest-voorstel (strak en helder)');
  await expect(page.locator('#catChips .chip.on')).toHaveText('Clean');
  await expect(page.locator('.dial')).toHaveCount(34);
  await expect(text(page, 'o_gain')).toHaveText('1.4'); // clean 2.0, humbuckers -0.6
  await page.click('#gtrChips .chip:has-text("fel brugelement")');
  await expect(text(page, 'o_gain')).toHaveText('2.6');
  await expect(text(page, 'gtrNote')).toContainText('Single coils, fel brugelement:');
  expect(await page.evaluate(() => localStorage.getItem('gtr'))).toBe('"sc_bright"');
  await page.click('#catChips .chip:has-text("High gain")');
  await expect(text(page, 'o_gain')).toHaveText('9.1');
  await page.click('#saveBtn');
  await expect(text(page, 'sendStatus')).toHaveText('Opgeslagen voor Dire Straits met deze gitaar.');
  await search(page);
  await expect(text(page, 'desc')).toHaveText('Je opgeslagen instelling voor deze artiest met deze gitaar.');
  await expect(text(page, 'o_gain')).toHaveText('9.1');
  expect(errors).toEqual([]);
});

test('knobs: a turn follows the pointer on either side, a drag through the centre goes up and down', async ({ page }) => {
  const errors = await open(page);
  await search(page);
  const dial = page.locator('.dial[data-k="gain"]');
  const gain = text(page, 'o_gain');
  await expect(gain).toHaveText('1.4');
  await dial.scrollIntoViewIfNeeded();
  const box = (await dial.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const r = box.width * 0.4;
  // Moves the pointer around the knob: degrees clockwise from the 3 o'clock position.
  const arc = async (from: number, to: number) => {
    const at = (deg: number) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)] as const;
    await page.mouse.move(...at(from));
    await page.mouse.down();
    const steps = Math.abs(to - from) / 6;
    for (let i = 1; i <= steps; i++) await page.mouse.move(...at(from + ((to - from) * i) / steps));
    await page.mouse.up();
  };
  await arc(0, 54); // right side, moving down: clockwise, so more (this used to turn the knob down)
  await expect(gain).toHaveText('3.4');
  await arc(180, 234); // left side, moving up: clockwise as well
  await expect(gain).toHaveText('5.4');
  await arc(-90, -144); // over the top to the left: anticlockwise, so less
  await expect(gain).toHaveText('3.4');
  await arc(0, -270); // far past the lower end stop...
  await expect(gain).toHaveText('0.0');
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx, cy - 20, { steps: 4 }); // from the centre straight up: the up/down drag, 0.05 per pixel
  await page.mouse.up();
  await expect(gain).toHaveText('1.0');
  expect(errors).toEqual([]);
});

test('demo: starting it during a scan of a real Stage leaves nothing of the real connection', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  await page.click('#midiBtn');
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  await expect(page.locator('#scanBtn')).toHaveText('Stop scan');
  await page.click('#demo'); // a fresh page: the scan and the real MIDI access end with the old one
  await expect(page.locator('#demo')).toBeChecked();
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  await expect(page.locator('#outSel option')).toHaveText(['Kemper Profiler Stage (demo)']);
  expect(await page.evaluate(() => (window as any).__kemper.sent.length)).toBe(0);
  expect(errors).toEqual([]);
});

test('Kemper: diagnose, scan, load the chosen rig, send and live', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  await page.click('#midiBtn');
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Verbinding in twee richtingen werkt. Actieve rig: "Clean Rig"');
  await search(page);
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  await expect(page.locator('#rigList .rigrow')).toHaveCount(5, { timeout: 15_000 });
  await page.click('#rigList [data-p="0:3"]');
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toHaveText('Rig geladen en gecontroleerd: "Rig P1-3" (via rignaam). Er is nog niets overschreven.');
  await expect(text(page, 'rigPillT')).toHaveText('Rig P1-3 (P1-3)');
  const before = (await sent(page)).length;
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('Verstuurd naar "Rig P1-3"');
  await expect(text(page, 'sendStatus')).toContainText('39/39 bevestigd');
  const out = (await sent(page)).slice(before).filter((m) => m[0] === 0xb0);
  expect(out.slice(0, 2)).toEqual([[0xb0, 47, 0], [0xb0, 52, 1]]); // selects the chosen rig again first
  expect(out).toHaveLength(2 + 34 * 4 + 5 * 4); // then 34 knobs + 5 effect switches, 4 CCs each
  expect(JSON.stringify(out)).toContain(JSON.stringify(nrpn(10, 4, 1.4)).slice(1, -1)); // amp gain
  await page.check('#live');
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => JSON.stringify((await sent(page)).slice(-4))).toBe(JSON.stringify(nrpn(10, 4, 1.5)));
  expect(errors).toEqual([]);
});

test('Kemper live: a rig change on the Stage without any MIDI message stops live editing before the next write', async ({ page }) => {
  await open(page, { kemper: true });
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await expect(text(page, 'diag')).toContainText('Rigwissels: nog geen melding van de Stage gezien');
  await search(page);
  await page.selectOption('#rigSel', 'current');
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toContainText('Rig geladen en gecontroleerd: "Clean Rig"');
  await page.check('#live');
  await page.evaluate(() => ((window as any).__kemper.rig = 'Footswitch Rig')); // UI to MIDI off: no message
  await page.waitForTimeout(2200); // past the confirmation interval
  const before = (await sent(page)).length;
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await expect(text(page, 'sendStatus')).toContainText('De actieve rig is nu "Footswitch Rig", niet "Clean Rig".');
  await expect(page.locator('#live')).not.toBeChecked();
  const after = (await sent(page)).slice(before);
  expect(after.every((m) => m[0] === 0xf0 && m[6] === 0x43)).toBe(true); // only the rig-name question
});

test('Kemper diagnosis: a Stage that answers nothing gets the checklist, not the position fallback', async ({ page }) => {
  test.setTimeout(60_000);
  const errors = await open(page, { kemper: true });
  await page.click('#midiBtn');
  await page.evaluate(() => ((window as any).__kemper.mute = true));
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toHaveText('Er komt helemaal niets terug van de Stage. Zie de checklist in de diagnose.', { timeout: 30_000 });
  await expect(text(page, 'diag')).toContainText('CHECKLIST');
  await expect(text(page, 'diag')).toContainText('RICHTINGTEST');
  await expect(text(page, 'diag')).not.toContainText('TERUGVAL');
  expect((await page.evaluate(() => localStorage.getItem('nameMethod'))) ?? '').not.toContain('pos');
  expect(errors).toEqual([]);
});

test('Kemper diagnosis: MIDI comes back but no rig name: the position fallback', async ({ page }) => {
  test.setTimeout(60_000);
  const errors = await open(page, { kemper: true });
  await page.click('#midiBtn');
  await page.evaluate(() => ((window as any).__kemper.silent = true)); // no rig name
  await page.click('#testBtn');
  await expect(text(page, 'diag')).toContainText('rignaam ($43)');
  await page.evaluate(() => (window as any).__kemper.say([0xb0, 47, 0])); // but the Stage does send MIDI
  await expect(text(page, 'midiStatus')).toHaveText('Verbinding werkt in twee richtingen. Rignamen zijn niet uit te lezen, dus de app werkt met performance en slot.', { timeout: 30_000 });
  await expect(text(page, 'diag')).toContainText('TERUGVAL INGESTELD');
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('nameMethod')))!)).toEqual({ key: 'pos' });
  expect(errors).toEqual([]);
});

/** Kemper connected, the current rig loaded and checked by name, live editing on. */
async function liveOnCurrentRig(page: import('@playwright/test').Page): Promise<void> {
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.selectOption('#rigSel', 'current');
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toContainText('Rig geladen en gecontroleerd: "Clean Rig"');
  await page.check('#live');
}
const nrpnSent = (m: number[]) => m[0] === 0xb0 && [99, 98, 6, 38].includes(m[1]);

test('Kemper live: only the input the rig was confirmed on may answer the rig check', async ({ page }) => {
  await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  // the Stage changed rig and stays silent; another device answers with the old name
  await page.evaluate(() => Object.assign((window as any).__kemper, { rig: 'Footswitch Rig', silent: true, otherName: 'Clean Rig' }));
  await page.waitForTimeout(2200);
  const before = (await sent(page)).length;
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await expect(text(page, 'sendStatus')).toContainText('De Stage antwoordde niet op de controle van de rig.');
  await expect(page.locator('#live')).not.toBeChecked();
  expect((await sent(page)).slice(before).filter(nrpnSent)).toEqual([]);
});

test('Kemper live: switching live editing off while the rig check runs sends nothing', async ({ page }) => {
  await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  await page.waitForTimeout(2200);
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 600));
  const before = (await sent(page)).length;
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await page.uncheck('#live');
  await page.waitForTimeout(900); // the Stage has answered
  expect((await sent(page)).slice(before).filter(nrpnSent)).toEqual([]);
});

test('Kemper live: a send waits for a running rig check, so their answers cannot mix', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  await page.waitForTimeout(2200);
  await page.evaluate(() => Object.assign((window as any).__kemper, { nameDelay: 600, asked: [], answered: [] }));
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('39/39 bevestigd', { timeout: 15_000 });
  const t = await page.evaluate(() => ({ asked: (window as any).__kemper.asked, answered: (window as any).__kemper.answered }));
  expect(t.asked.length).toBeGreaterThan(1);
  expect(t.asked[1]).toBeGreaterThanOrEqual(t.answered[0]); // the send asked only after the live check had its answer
  expect(errors).toEqual([]);
});

test('Kemper live: a fast knob drag sends a few writes, the last one with the final value', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  const t0 = await page.evaluate(() => Date.now());
  // 40 steps in about 200 ms, as a finger or mouse drag gives them
  await page.evaluate(async () => {
    const i = document.getElementById('k_gain') as HTMLInputElement;
    for (let n = 0; n < 40; n++) {
      i.value = (2 + n / 10).toFixed(1);
      i.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 5));
    }
  });
  const final = Number(await page.locator('#k_gain').inputValue());
  const want = nrpn(10, 4, final);
  const target = want[2][2] * 128 + want[3][2];
  type W = { k: string; t: number; pg?: number; num?: number; v?: number };
  const gain = async () => ((await page.evaluate(() => (window as any).__kemper.trace)) as W[]).filter((e) => e.k === 'write' && e.t >= t0 && e.pg === 10 && e.num === 4);
  await expect.poll(async () => (await gain()).at(-1)?.v).toBe(target);
  await page.waitForTimeout(300); // nothing older arrives after the final value
  const writes = await gain();
  expect(writes.at(-1)?.v).toBe(target);
  expect(writes.length).toBeGreaterThan(1); // the drag is heard while it happens
  expect(writes.length).toBeLessThanOrEqual(10); // not one write per step: at most one per 40 ms
  for (let i = 1; i < writes.length; i++) expect(writes[i].t - writes[i - 1].t).toBeGreaterThanOrEqual(30);
  expect(errors).toEqual([]);
});

test('Kemper live: a refused MIDI message stops live editing', async ({ page }) => {
  await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  await page.evaluate(() => ((window as any).__kemper.failSend = true));
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await expect(text(page, 'sendStatus')).toContainText('Live sturen gestopt: MIDI-uitgang weigert');
  await expect(page.locator('#live')).not.toBeChecked();
});

test('Kemper: loading a rig takes the rig name only from the selected input, not from another device', async ({ page }) => {
  await open(page, { kemper: true });
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.selectOption('#rigSel', 'current');
  await page.evaluate(() => Object.assign((window as any).__kemper, { silent: true, otherName: 'Clean Rig' }));
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toContainText('Geen antwoord van de Kemper');
  await expect(page.locator('#inSel')).toHaveValue('in1');
});

test('Kemper: a rig chosen in the list while another rig loads is not armed with the old one', async ({ page }) => {
  // found by the stress test (seeds 447271, 447272)
  await open(page, { kemper: true });
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  await expect(page.locator('#rigList .rigrow')).toHaveCount(5, { timeout: 15_000 });
  await page.click('#rigList [data-p="0:3"]');
  await page.click('#selBtn');
  await page.click('#rigList [data-p="0:1"]'); // while Rig P1-3 loads (about 0.8 s)
  await expect(text(page, 'scanSt')).toContainText('De rig of MIDI-poort is gewijzigd terwijl de rig laadde. Er is niets verstuurd.');
  await expect(text(page, 'rigPillT')).toHaveText('Rig P1-1 (P1-1)');
  await page.check('#live');
  const before = (await sent(page)).length;
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(500);
  expect((await sent(page)).slice(before).filter(nrpnSent)).toEqual([]); // nothing to Rig P1-3, the rig no longer chosen
});

test('Kemper: a late answer to a timed-out rig check does not confirm the next one', async ({ page }) => {
  await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  await page.waitForTimeout(2200);
  await page.evaluate(() => Object.assign((window as any).__kemper, { nameDelay: 1300, asked: [], answered: [] })); // after the 0.9 s timeout
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp'); // the live check asks; its answer "Clean Rig" will come too late
  await page.waitForTimeout(100);
  // meanwhile a footswitch changed the rig; the Stage answers the next check within the timeout
  await page.evaluate(() => Object.assign((window as any).__kemper, { rig: 'Footswitch Rig', nameDelay: 700 }));
  await page.click('#selBtn'); // "Huidige rig": runs as soon as the live check gave up, and must not take "Clean Rig"
  await expect(text(page, 'scanSt')).toContainText('Rig geladen en gecontroleerd: "Footswitch Rig"', { timeout: 10_000 });
});

test('Kemper: a send started during a live rig check locks its target at once', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  await page.waitForTimeout(2200);
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 600));
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await page.click('#sendBtn');
  // right away, while the live check still waits for its answer
  const locked = await page.evaluate(() => ['rigSel', 'devSel', 'inSel', 'outSel'].map((id) => (document.getElementById(id) as HTMLSelectElement).disabled));
  expect(locked).toEqual([true, true, true, true]);
  await expect(text(page, 'sendStatus')).toContainText('39/39 bevestigd', { timeout: 15_000 });
  expect(errors).toEqual([]);
});

/** Kemper connected, rigs scanned (P1-1 to P1-5), Rig P1-3 chosen; not loaded yet. */
async function chosenRig(page: import('@playwright/test').Page): Promise<void> {
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  await expect(page.locator('#rigList .rigrow')).toHaveCount(5, { timeout: 15_000 });
  await page.click('#rigList [data-p="0:3"]');
}

test('Kemper: a rig change the Stage reports while the rig check is out stops the send before any write', async ({ page }) => {
  // Codex review of #64, finding 1
  await open(page, { kemper: true });
  await chosenRig(page);
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 700));
  const before = (await sent(page)).length;
  await page.click('#sendBtn'); // selects P1-3, asks its name about 0.8 s later; the answer comes 0.7 s after that
  await page.waitForTimeout(1100);
  await page.evaluate(() => (window as any).__kemper.foot(4, true)); // footswitch, reported (UI to MIDI on)
  await expect(text(page, 'sendStatus')).toContainText('De Stage meldde een rigwissel terwijl de app de rig controleerde', { timeout: 5000 });
  expect((await sent(page)).slice(before).filter(nrpnSent)).toEqual([]);
});

test('Kemper: an answer that arrives after the cable was pulled and plugged back in confirms nothing', async ({ page }) => {
  // found by the reworked stress test (seed 900051)
  await open(page, { kemper: true });
  await chosenRig(page);
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 700));
  const before = (await sent(page)).length;
  await page.click('#sendBtn'); // selects P1-3, asks its name about 0.8 s later; the answer comes 0.7 s after that
  await page.waitForTimeout(1000);
  await page.evaluate(() => { const K = (window as any).__kemper; K.unplug(); K.plug() });
  await expect(text(page, 'sendStatus')).toContainText('De MIDI-verbinding viel weg terwijl de app de rig controleerde', { timeout: 5000 });
  expect((await sent(page)).slice(before).filter(nrpnSent)).toEqual([]);
});

test('Kemper live: a confirmation counts from when the rig name was asked, not from the answer', async ({ page }) => {
  // Codex review of #64, finding 8
  await open(page, { kemper: true });
  await liveOnCurrentRig(page);
  await page.waitForTimeout(2200);
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 700));
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp'); // asks; the answer "Clean Rig" comes 0.7 s later, then the write
  await expect.poll(async () => (await sent(page)).filter(nrpnSent).length, { timeout: 3000 }).toBeGreaterThan(0);
  await page.evaluate(() => ((window as any).__kemper.rig = 'Footswitch Rig')); // silent rig change
  await page.waitForTimeout(1500); // 2.2 s after the question, 1.5 s after the answer
  const before = (await sent(page)).length;
  await page.keyboard.press('ArrowUp');
  await expect(text(page, 'sendStatus')).toContainText('De actieve rig is nu "Footswitch Rig"', { timeout: 3000 });
  expect((await sent(page)).slice(before).filter(nrpnSent)).toEqual([]);
});

test('Kemper: an input chosen while a rig loads is not switched back by the load', async ({ page }) => {
  // Codex review of #64, finding 6
  await open(page, { kemper: true });
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.selectOption('#rigSel', 'current');
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 600));
  await page.click('#selBtn');
  await page.selectOption('#inSel', 'in2'); // while the Stage's answer is on its way
  await expect(text(page, 'scanSt')).toContainText('De rig of MIDI-poort is gewijzigd terwijl de rig laadde', { timeout: 5000 });
  await expect(page.locator('#inSel')).toHaveValue('in2');
});

test('Kemper: a late answer to a diagnosis probe does not confirm the next rig check', async ({ page }) => {
  // Codex review of #64, finding 5
  await open(page, { kemper: true });
  await page.click('#midiBtn');
  await search(page);
  await page.evaluate(() => ((window as any).__kemper.nameDelay = 1500)); // after each probe's 1 s timeout
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"', { timeout: 10_000 });
  // the second probe's answer is still on its way; meanwhile a footswitch changed the rig and the Stage goes quiet
  await page.evaluate(() => Object.assign((window as any).__kemper, { rig: 'Footswitch Rig', silent: true }));
  await page.selectOption('#rigSel', 'current');
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toContainText('Geen antwoord van de Kemper', { timeout: 10_000 });
});

test('Kemper position mode: no live editing, because the app cannot ask the Stage which slot is active', async ({ page }) => {
  await open(page, { kemper: true, storage: { nameMethod: { key: 'pos' } } });
  await page.click('#midiBtn');
  await page.evaluate(() => ((window as any).__kemper.echo = true));
  await search(page);
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  await page.click('#rigList [data-p="0:3"]');
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toContainText('Rig geladen en gecontroleerd: "Performance 1, slot 3"');
  await page.click('#live'); // the page switches it straight off again
  await expect(page.locator('#live')).not.toBeChecked();
  await expect(text(page, 'scanSt')).toContainText('Live sturen kan alleen als de app de rignaam kan uitlezen');
});

test('Kemper position mode: an old performance message and a slot message alone do not confirm the rig', async ({ page }) => {
  await open(page, { kemper: true, storage: { nameMethod: { key: 'pos' } } });
  await page.click('#midiBtn');
  await search(page);
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  await page.click('#rigList [data-p="0:3"]');
  // earlier the Stage announced performance 1; now it stays where it is and reports only a slot
  await page.evaluate(() => {
    const k = (window as any).__kemper;
    k.say([0xb0, 47, 0]);
    Object.assign(k, { ignoreSelect: true, echoSlotOnly: true });
  });
  await page.waitForTimeout(100);
  await page.click('#selBtn');
  await expect(text(page, 'scanSt')).toContainText('De Stage meldde niet dat hij Performance 1, slot 3 laadde');
});

for (const [echo, expected] of [
  [false, 'De Stage meldde niet dat hij Performance 1, slot 3 laadde'],
  [true, 'Rig geladen en gecontroleerd: "Performance 1, slot 3" (via positie, gemeld door de Stage)'],
] as const) {
  test('Kemper position mode: the switch must be reported by the Stage ' + (echo ? '(UI to MIDI on)' : '(nothing written without it)'), async ({ page }) => {
    await open(page, { kemper: true, storage: { nameMethod: { key: 'pos' } } });
    await page.click('#midiBtn');
    await page.evaluate((e) => Object.assign((window as any).__kemper, e ? { echo: true } : { ignoreSelect: true }), echo);
    await search(page);
    await page.click('#rigCount');
    await page.fill('#pTo', '1');
    await page.click('#scanBtn');
    await page.click('#rigList [data-p="0:3"]');
    await page.click('#selBtn');
    await expect(text(page, 'scanSt')).toContainText(expected);
    if (!echo) {
      await page.click('#sendBtn');
      await expect(text(page, 'sendStatus')).toContainText('De Stage meldde niet');
      const data = (await sent(page)).filter((m) => (m[0] === 0xb0 && [99, 98, 6, 38].includes(m[1])) || (m[0] === 0xf0 && m[6] === 1));
      expect(data).toEqual([]); // no parameter was written
    }
  });
}

for (const [mode, summary, count] of [
  ['retry', '39/39 bevestigd. Eenmaal opnieuw gestuurd: 1', 40],
  ['wrong', '38/39 bevestigd. Afwijkend: 1', 40],
  ['timeout', '38/39 bevestigd. Onbevestigd: 1', 39],
  ['rig', 'actieve rig is gewijzigd', 39],
  ['disconnect', 'MIDI-verbinding gewijzigd', 39],
] as const) {
  test('Kemper read-back: ' + mode, async ({ page }) => {
    const errors = await open(page, { kemper: true });
    await page.click('#midiBtn');
    await search(page);
    await page.selectOption('#rigSel', 'current');
    await page.selectOption('#proto', 'sysex');
    await page.evaluate(m => { (window as any).__kemper.mode = m; }, mode);
    await page.click('#sendBtn');
    await expect(text(page, 'sendStatus')).toContainText(summary, { timeout: 10_000 });
    expect((await sent(page)).filter(m => m[0] === 240 && m[6] === 1)).toHaveLength(count);
    if (mode === 'rig' || mode === 'disconnect') {
      await expect(page.locator('#verificationReport')).toBeHidden();
    } else {
      await expect(page.locator('#checkRows tr')).toHaveCount(39);
      if (mode === 'retry') {
        await page.evaluate(() => (window as any).__kemper.turn());
        await expect(text(page, 'sendStatus')).toContainText('op de Stage is gewijzigd');
        await expect(page.locator('#verificationReport')).toBeHidden();
      }
    }
    expect(errors).toEqual([]);
  });
}

test('a stored guitar that no longer exists falls back to the default', async ({ page }) => {
  const errors = await open(page, { storage: { gtr: 'sg' } });
  await expect(page.locator('#gtr')).toHaveValue('hb');
  await search(page);
  await expect(text(page, 'song')).toContainText('Sultans of Swing');
  await expect(page.locator('#gtrNote')).toContainText('Humbuckers:');
  await expect(page.locator('#goBtn')).toBeEnabled();
  expect(errors).toEqual([]);
});

test('a MIDI port name with markup is shown as text', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  const name = '<img src=x onerror="window.__injected=1"> A & B';
  await page.evaluate((n) => { (window as any).__kemper.other.name = n }, name);
  await page.click('#midiBtn');
  await expect(page.locator('#inSel option', { hasText: 'A & B' })).toHaveText(name);
  await expect(page.locator('#inSel img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__injected)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('sources are credited, and a failed tag lookup is asked again instead of remembered', async ({ page }) => {
  const errors = await open(page);
  let fail = true;
  let asked = 0;
  await page.route('https://musicbrainz.org/ws/2/artist/**', (r) => {
    asked++;
    return fail ? r.fulfill({ status: 503, json: {} }) : r.fulfill({ json: { artists: [{ tags: [{ name: 'rock', count: 9 }] }] } });
  });
  await search(page);
  const note = page.locator('#srcNote');
  await expect(note).toContainText('Genre-tags waren niet bereikbaar');
  await expect(note.getByRole('link', { name: 'Bekijk in Apple Music' })).toHaveAttribute('href', /^https:\/\/music\.apple\.com\/search\?term=Sultans/);
  expect(asked).toBe(2); // one retry
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('recentTracks') || '[]')[0].tags)).toBeUndefined();
  fail = false;
  await page.locator('#history summary').click();
  await page.locator('#recent .chip').first().click();
  await expect(note).toContainText('Genre-tags: MusicBrainz (CC BY-NC-SA 3.0)');
  expect(asked).toBe(3);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('recentTracks') || '[]')[0].tags)).toBe('rock');
  await page.locator('#recent .chip').first().click();
  await expect(text(page, 'aiStatus')).toContainText('Klaar');
  expect(asked).toBe(3); // remembered now
  expect(errors).toEqual([]);
});

test('the wheel turns only the knob that has focus', async ({ page }) => {
  await open(page);
  await search(page);
  const gain = page.locator('.dial[data-k="gain"]');
  const value = page.locator('#o_gain');
  await gain.scrollIntoViewIfNeeded();
  const start = await value.textContent();
  await gain.hover();
  const before = await page.evaluate(() => scrollY);
  expect(before).toBeGreaterThan(100);
  await page.mouse.wheel(0, -100);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(before); // not focused: the page scrolls
  await expect(value).toHaveText(start as string); // and the knob stays
  await page.focus('#k_gain');
  await gain.hover();
  await page.mouse.wheel(0, -100);
  await expect(value).toHaveText((Number(start) + 0.5).toFixed(1));
  await page.mouse.wheel(0, 40); // small movements add up to steps of 0.1
  await expect(value).toHaveText((Number(start) + 0.3).toFixed(1));
});

test('no device: generic knobs to set by hand, and the tone stays when a device is chosen later', async ({ page }) => {
  const errors = await open(page, { kemper: true });
  await expect(page.locator('#devSel')).toHaveValue('kemper'); // this browser can send to the Kemper
  await page.selectOption('#devSel', 'manual');
  await expect(text(page, 'brandSub')).toHaveText('voor elke versterker');
  await expect(text(page, 'midiStatus')).toContainText('Geen apparaat gekozen');
  for (const id of ['midiBtn', 'fxBtn', 'sendBtn', 'rigSel', 'pillMidi']) await expect(page.locator('#' + id)).toBeHidden();
  await search(page);
  await expect(page.locator('.dial')).toHaveCount(9);
  await expect(text(page, 'aiStatus')).toHaveText('Klaar. Pas aan waar nodig en neem de waarden over op je versterker.');
  await expect(text(page, 'fx')).toContainText('Neem deze waarden met de hand over');
  await expect(page.locator('#grp_amp .rec')).toHaveText(/^Kies een clean versterker/);
  expect(await page.locator('#result').innerText()).not.toMatch(/Kemper|Stage|FX100|profiel/); // visible text only
  await page.focus('#k_gain');
  await page.keyboard.press('PageUp');
  await expect(page.locator('#o_gain')).toHaveText('2.4'); // 2.0 for the artist, -0.6 for humbuckers, +1
  await page.selectOption('#devSel', 'kemper');
  await expect(page.locator('#o_gain')).toHaveText('2.4'); // 2.0 for the artist, -0.6 for humbuckers, +1
  await expect(text(page, 'midiStatus')).toHaveText('Nog niet verbonden. Gebruik Chrome of Edge.');
  await expect(page.locator('#midiBtn')).toBeVisible();
  await expect(page.locator('#sendBtn')).toBeEnabled();
  expect(errors).toEqual([]);
});

test('my guitars: earlier guitars and their tones carry over; add, rename, trim and delete', async ({ page }) => {
  const errors = await open(page, {
    storage: { gtr: 'lp', artists: { 'dire straits|lp': { category: 'lead', params: { gain: 7 } }, 'dire straits|tele': { category: 'clean', params: { gain: 3 } } } },
  });
  page.on('dialog', (d) => d.accept());
  await expect(page.locator('#gtr')).toHaveValue('lp');
  await expect(page.locator('#gtr option')).toHaveCount(9); // 2 carried over + 7 pickup types
  await search(page);
  await expect(page.locator('#gtrNote')).toContainText('Mijn gitaar met humbuckers:');
  await expect(text(page, 'desc')).toHaveText('Je opgeslagen instelling voor deze artiest met deze gitaar.');
  await expect(text(page, 'o_gain')).toHaveText('7.0');
  expect(await page.locator('body').innerText()).not.toMatch(/Gibson|Squier|Les Paul|Stratocaster|Telecaster/);
  await page.locator('#myGtr summary').click();
  const rows = page.locator('#gtrList .gtrrow');
  await expect(rows).toHaveCount(2);
  await rows.first().locator('input').fill('Goudtop');
  await rows.first().locator('input').press('Enter');
  await expect(page.locator('#gtrChips .chip.on')).toHaveText('Goudtop');
  await expect(text(page, 'o_gain')).toHaveText('7.0'); // the remembered tone follows the renamed guitar
  await page.click('#gtrAdd');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('#gtrChips .chip.on')).toHaveText('Mijn gitaar 3');
  await expect(text(page, 'o_gain')).toHaveText('1.4'); // no remembered tone: clean 2.0, humbuckers -0.6
  await rows.last().locator('select').last().selectOption('1');
  await expect(text(page, 'o_gain')).toHaveText('0.9'); // louder than usual: another 0.5 less
  await rows.last().locator('select').first().selectOption('sc');
  await expect(text(page, 'o_gain')).toHaveText('2.4'); // 2.0 + 0.9 - 0.5
  await rows.first().getByRole('button', { name: 'Verwijder Goudtop' }).click();
  await expect(rows).toHaveCount(2);
  const stored = await page.evaluate(() => ({ g: JSON.parse(localStorage.guitars), a: Object.keys(JSON.parse(localStorage.artists)) }));
  expect(stored.g.map((g: { id: string }) => g.id)).toEqual(['tele', 'g3']);
  expect(stored.a).toEqual(['dire straits|tele']);
  expect(await page.evaluate(() => localStorage.gtr)).toBe('"g3"'); // the chosen guitar is kept
  await expect(page.locator('#gtr option')).toHaveCount(9);
  expect(errors).toEqual([]);
});

test('the tone type you choose for a song is the suggestion the next time', async ({ page }) => {
  const errors = await open(page);
  await search(page);
  await expect(text(page, 'desc')).toHaveText('Artiest-voorstel (strak en helder). Genre: Rock, rock. Zekerheid: hoog.');
  await page.click('#catChips .chip:has-text("Crunch")');
  await expect(text(page, 'desc')).toContainText('Je koos zelf Crunch voor dit nummer');
  await search(page);
  await expect(page.locator('#catChips .chip.on')).toHaveText('Crunch');
  await expect(text(page, 'desc')).toHaveText('Het toontype dat je eerder zelf voor dit nummer koos. Zekerheid: hoog.');
  await expect(text(page, 'o_gain')).toHaveText('4.9'); // crunch 5.5, humbuckers -0.6
  // the other candidate is another song: it still gets the artist's suggestion
  await page.fill('#term', 'Sultans of Swing Dire Straits');
  await page.click('#goBtn');
  await page.locator('#cands button').nth(1).click();
  await expect(text(page, 'song')).toHaveText('Sultans of Swing (Live) – Dire Straits');
  await expect(page.locator('#catChips .chip.on')).toHaveText('Clean');
  expect(errors).toEqual([]);
});
