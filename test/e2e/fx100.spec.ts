// The FX100 path against the simulated amp (Chromium).
import { expect, test, type Page } from '@playwright/test';
import { open, search, text } from './fixtures.ts';

type Mock = { cmds: string[]; sets: { blk: string; par: string; v?: number; err?: string }[]; forbidden: string[]; bad: number; hostCtrErr: number; iap: string[] };
const fx = (page: Page) => page.evaluate(() => (window as any).__fx as Mock);

async function connect(page: Page) {
  await page.selectOption('#devSel', 'fx100');
  await page.click('#fxBtn');
}

test('connect, send, live changes, keep-alive, disconnect and reconnect', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = await open(page, { fx100: {} });
  await page.selectOption('#devSel', 'fx100');
  await expect(page.locator('body')).toHaveClass(/dev-fx100/);
  await expect(text(page, 'brandSub')).toHaveText('voor Line 6 AMPLIFi FX100');
  await expect(text(page, 'pillMidiT')).toHaveText('Bluetooth');
  await expect(text(page, 'sendBtn')).toHaveText('Stuur naar FX100');
  await search(page);
  await expect(page.locator('.dial')).toHaveCount(7);
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toHaveText('Verbind eerst de FX100 (Stap 1, Verbind via Bluetooth).');
  await page.click('#fxBtn');
  await expect(text(page, 'fxStatus')).toHaveText('Verbonden. Wijzigingen gaan naar de live toon van de FX100.', { timeout: 30_000 });
  await expect(text(page, 'fxInfo')).toContainText('Firmware 2.60.0 · live toon "Mock Tone"');
  await expect(text(page, 'rigPillT')).toHaveText('Live: Mock Tone');
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('9 van 9 instellingen staan op de FX100 (teruggelezen).', { timeout: 30_000 });
  expect((await fx(page)).sets).toContainEqual({ blk: 'Amp', par: 'Drive', v: 0.14 });
  await page.check('#live');
  await page.focus('#k_gain');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowUp');
  await expect.poll(async () => (await fx(page)).sets.filter((s) => s.par === 'Drive').at(-1)?.v).toBe(0.18);
  const dly = page.locator('[data-g="dly"]');
  const was = await dly.isChecked();
  await dly.click();
  await expect.poll(async () => (await fx(page)).sets.filter((s) => s.par === 'FX2Enable').at(-1)?.v).toBe(was ? 0 : 1);
  await page.waitForTimeout(12_000); // idle: heartbeats must keep the link up
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/);
  const m = await fx(page);
  expect([m.forbidden, m.bad, m.hostCtrErr]).toEqual([[], 0, 0]);
  await page.click('#fxBtn');
  await expect(text(page, 'fxStatus')).toHaveText('Verbinding verbroken.');
  expect((await fx(page)).iap.at(-1)).toBe('IAP x STOP');
  await page.click('#fxBtn');
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
  await page.selectOption('#devSel', 'kemper');
  await expect(page.locator('.dial')).toHaveCount(34);
  expect(errors).toEqual([]);
});

test('real FX100 tone "Acoustic beauty": delay in FX3, chorus in FX2 untouched, Drive as Gain', async ({ page }) => {
  const errors = await open(page, { fx100: { real: true } });
  await connect(page);
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
  await expect(text(page, 'fxLog')).toContainText('Amp-parameters (Line6SuperClean): Bass 0.59, Mid 0.47, Treble 0.46, Gain 0.06');
  await search(page);
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('9 van 9 instellingen staan op de FX100 (teruggelezen). Alleen de live toon', { timeout: 30_000 });
  expect((await fx(page)).cmds).not.toContain('ed 8');
  const pars = (await fx(page)).sets.map((s) => s.par);
  expect(pars).toEqual(expect.arrayContaining(['Gain', 'FX3Enable', 'FX3Mix', 'FX4Enable', 'FX4Mix']));
  expect(pars.filter((p) => p.startsWith('FX2'))).toEqual([]);
  expect(errors).toEqual([]);
});

for (const [name, cfg, status, log] of [
  ['old firmware', { fw: 0x01000300 }, 'Firmware 1.0.3 is te oud', 'Firmware 1.0.3'],
  ['chooser cancelled', { cancel: true }, 'Geen apparaat gekozen', 'Mislukt: Geen apparaat gekozen'],
  ['port will not open', { openFail: true }, 'ging niet open', "Openen mislukt: NetworkError: Failed to execute 'open'"],
  ['no answer', { silent: true }, 'De FX100 antwoordt niet. Controleer', 'Ontvangen: niets.'],
  ['not an AMPLIFi', { junk: true }, 'geen antwoord van een AMPLIFi', '| AT OK..'],
] as const) {
  test('connect fails: ' + name, async ({ page }) => {
    const errors = await open(page, { fx100: cfg });
    await connect(page);
    await expect(text(page, 'fxStatus')).toContainText(status, { timeout: 20_000 });
    await expect(text(page, 'fxStatus')).toHaveClass(/err/);
    await expect(text(page, 'fxLog')).toContainText(log);
    await expect(text(page, 'fxBtn')).toHaveText('Verbind via Bluetooth');
    await expect(text(page, 'fxBtn')).toBeEnabled();
    expect(errors).toEqual([]);
  });
}

test('browser without Web Serial', async ({ page }) => {
  await open(page, { storage: { device: 'fx100' }, noSerial: true });
  await expect(page.locator('body')).toHaveClass(/nomidi/);
  await expect(text(page, 'fxStatus')).toContainText('Deze browser kan geen Bluetooth-seriële verbinding openen');
  for (const id of ['fxBtn', 'sendBtn', 'live']) await expect(text(page, id)).toBeDisabled();
});

test('opt in to a live amp change, check the new model before writing, then return to clean', async ({ page }) => {
  test.setTimeout(60_000);
  const errors = await open(page, { fx100: { real: true } });
  await connect(page);
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
  await search(page);
  for (const [cat, target, param] of [['high_gain', 'TreadplateDual', 'Drive'], ['clean', 'Line6SuperClean', 'Gain']]) {
    await page.click('#catChips [data-v="' + cat + '"]');
    await expect(text(page, 'fxPreview')).toContainText(target);
    await expect(page.locator('#fxChangeAmp')).not.toBeChecked();
    const before = (await fx(page)).sets.length;
    await page.check('#fxChangeAmp');
    await page.click('#sendBtn');
    await expect(text(page, 'sendStatus')).toContainText('Model bevestigd: ' + target, { timeout: 10_000 });
    await expect(text(page, 'sendStatus')).toHaveClass(/ok/);
    const m = await fx(page);
    expect(m.cmds.slice(m.cmds.lastIndexOf('ed 8'), m.cmds.lastIndexOf('ed 8') + 3)).toEqual(['ed 8', 'lib 11', 'ed 10']);
    expect(m.sets.slice(before).some((it) => it.par === param)).toBe(true);
    expect(m.forbidden).toEqual([]);
  }
  expect(errors).toEqual([]);
});

for (const mode of ['rejectModel', 'ignoreModel', 'noModels']) {
  test('amp model safety: ' + mode, async ({ page }) => {
    await open(page, { fx100: { real: true, [mode]: true } });
    await connect(page);
    await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
    await search(page);
    await page.click('#catChips [data-v="high_gain"]');
    if (mode === 'noModels') {
      await expect(page.locator('#fxChangeAmp')).toBeDisabled();
      expect((await fx(page)).cmds).not.toContain('ed 8');
    } else {
      await page.check('#fxChangeAmp');
      await page.click('#sendBtn');
      await expect(text(page, 'sendStatus')).toContainText('Mislukt:', { timeout: 10_000 });
      expect((await fx(page)).sets).toEqual([]);
    }
  });
}

for (const [mode, writes, status] of [
  ['retryBass', 2, '✓ Klopt na herhaling'],
  ['wrongBass', 2, '✗ Wijkt af na herhaling'],
  ['refuseBass', 1, 'Schrijfopdracht niet bevestigd'],
] as const) {
  test('FX100 read-back: ' + mode, async ({ page }) => {
    const errors = await open(page, { fx100: { real: true, [mode]: true } });
    await connect(page);
    await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
    await search(page);
    await page.click('#sendBtn');
    await expect(page.locator('#checkRows tr').filter({ hasText: 'Bass' })).toContainText(status, { timeout: 15_000 });
    const m = await fx(page);
    expect(m.sets.filter(it => it.par === 'Bass')).toHaveLength(writes);
    expect(m.sets).toHaveLength(8 + writes);
    expect(m.cmds).not.toContain('ed 8');
    expect(m.forbidden).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const event of [true, false]) {
  test('FX100 detects manual edits via ' + (event ? 'events' : 'a read-only check'), async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, { fx100: { real: true } });
    await connect(page);
    await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
    await search(page);
    await page.click('#sendBtn');
    await expect(text(page, 'sendStatus')).toContainText('9 van 9', { timeout: 10_000 });
    await page.check('#live');
    await page.evaluate(notify => (window as any).__fx.turnBass(notify), event);
    await expect(text(page, 'sendStatus')).toContainText('Live bijsturen staat uit', { timeout: event ? 3000 : 15_000 });
    await expect(page.locator('#live')).not.toBeChecked();
    await expect(page.locator('#verificationReport')).toBeHidden();
    expect((await fx(page)).sets).toHaveLength(9);
  });
}

test('FX100 late reply: a reply delayed by 6 s is not taken as the next command\'s', async ({ page }) => {
  test.setTimeout(60_000);
  // From the Bass write on, the amp answers 6 s late (in order), and it refuses Mid: a stale "ok" for Bass must not
  // confirm the refused Mid.
  await open(page, { fx100: { real: true, stall: { par: 'Bass', ms: 6000 }, refuse: 'Mid' } });
  await connect(page);
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
  await search(page);
  await page.click('#sendBtn');
  await expect(page.locator('#checkRows tr').filter({ hasText: 'Mid' })).toContainText('Schrijfopdracht niet bevestigd', { timeout: 30_000 });
  await expect(text(page, 'fxLog')).toContainText('Laat antwoord van de FX100 genegeerd');
  await expect(text(page, 'fxLog')).toContainText(/Amp\.Mid = [0-9.]+: geweigerd \(7\)/);
  await expect(text(page, 'fxLog')).not.toContainText(/Amp\.Mid = [0-9.]+: ok/);
  expect((await fx(page)).forbidden).toEqual([]);
});

for (const [what, change, knob] of [
  ['another tone', 'rename', 'k_gain'],
  ['the delay moved to another FX slot', 'moveDelay', 'k_dly_mix'],
] as const) {
  test('FX100 live editing: ' + what + ' on the device stops live editing before anything is written', async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, { fx100: { real: true } });
    await connect(page);
    await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
    await search(page);
    await page.click('#sendBtn');
    await expect(text(page, 'sendStatus')).toContainText('9 van 9', { timeout: 10_000 });
    await page.check('#live');
    await page.focus('#k_gain');
    await page.keyboard.press('ArrowUp'); // a local change ends the full-send check: from here the live guard watches
    await expect.poll(async () => (await fx(page)).sets.length).toBe(10);
    await page.evaluate((c) => (c === 'rename' ? (window as any).__fx.rename('Other Tone') : (window as any).__fx.moveDelay()), change);
    await page.waitForTimeout(2000); // past the confirmation interval
    await page.focus('#' + knob);
    await page.keyboard.press('ArrowUp');
    await expect(text(page, 'sendStatus')).toContainText('Live bijsturen staat uit', { timeout: 8000 });
    await expect(page.locator('#live')).not.toBeChecked();
    await page.waitForTimeout(500);
    const m = await fx(page);
    expect(m.sets).toHaveLength(10);
    expect(m.sets.filter((it) => /^FX[23]/.test(it.par)).length).toBe(2); // only the full send's FX3 on/off and mix
    expect(m.forbidden).toEqual([]);
  });
}

/** Connected, the tone sent and read back, live editing on and one live change made (the live guard watches). */
async function liveAfterSend(page: Page): Promise<void> {
  await connect(page);
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
  await search(page);
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('9 van 9', { timeout: 10_000 });
  await page.check('#live');
  await page.focus('#k_gain');
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => (await fx(page)).sets.length).toBe(10);
}

test('FX100 live editing: a change still queued behind a slow answer is checked again before it is sent', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  const gain = (await fx(page)).sets[9].par;
  // from the next gain write on, the amp answers 4 s late; the bass change waits in the queue meanwhile
  await page.evaluate((par) => ((window as any).__fx.cfg.stall = { par, ms: 4000 }), gain);
  await page.keyboard.press('ArrowUp');
  await page.focus('#k_bass');
  await page.keyboard.press('ArrowUp');
  await page.evaluate(() => (window as any).__fx.rename('Other Tone')); // another tone on the amp before the bass goes out
  await expect(text(page, 'sendStatus')).toContainText('Live bijsturen staat uit', { timeout: 15_000 });
  await page.waitForTimeout(500);
  const sets = (await fx(page)).sets.slice(10);
  expect(sets.map((it) => it.par)).toEqual([gain]); // the bass change never reached the other tone
});

test('FX100 live editing: a check whose answer comes too late does not confirm a tone changed meanwhile', async ({ page }) => {
  // found by the stress test (seed 91007): the amp took the tone, then answered 2.5 s later
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  await page.waitForTimeout(1700); // past the confirmation interval: the next change reads the tone first
  await page.evaluate(() => ((window as any).__fx.cfg.slowRead = 2500));
  await page.focus('#k_bass');
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(200);
  await page.evaluate(() => (window as any).__fx.rename('Other Tone')); // after the amp took the tone it will report
  await expect(text(page, 'sendStatus')).toContainText('De FX100 antwoordde te traag om de toon te controleren.', { timeout: 8000 });
  await expect(page.locator('#live')).not.toBeChecked();
  await page.waitForTimeout(500);
  expect((await fx(page)).sets.slice(10).map((it) => it.par)).toEqual([]); // nothing reached "Other Tone"
});

test('FX100 send: writes that waited for a late reply check the tone again before they go out', async ({ page }) => {
  // Codex review of #64, finding 2
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true, stall: { par: 'Bass', ms: 6000 } } });
  await connect(page);
  await expect(text(page, 'fxStatus')).toHaveText(/^Verbonden/, { timeout: 30_000 });
  await search(page);
  await page.click('#sendBtn');
  await page.waitForTimeout(3000); // the Bass write timed out; the next write waits for its late reply
  await page.evaluate(() => { (window as any).__fx.rename('Other Tone'); (window as any).__fx.moveDelay() });
  await expect(text(page, 'sendStatus')).toContainText('Mislukt', { timeout: 20_000 });
  const trace = await page.evaluate(() => (window as any).__fx.trace as { k: string; tone: string }[]);
  expect(trace.filter((e) => e.k === 'set' && e.tone.startsWith('Other Tone'))).toEqual([]);
});

test('FX100 live editing: a change still inside the session when the tone is read again never goes out', async ({ page }) => {
  // Codex review of #64, finding 4
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  const gain = (await fx(page)).sets[9].par;
  await page.evaluate((par) => (window as any).__fx.stall(par, 4000), gain);
  await page.keyboard.press('ArrowUp'); // this gain write is answered 4 s late; it times out after 2.5 s
  await page.waitForTimeout(2800);
  await page.locator('[data-g="dly"]').click(); // the delay on/off goes into the session and waits for that reply
  await page.waitForTimeout(100);
  await page.uncheck('#live');
  await page.evaluate(() => (window as any).__fx.moveDelay()); // the delay now in FX2, the chorus in FX3
  await page.click('#fxReadBtn');
  await expect(text(page, 'sendStatus')).toContainText('Live toon opnieuw gelezen', { timeout: 15_000 });
  await page.check('#live');
  await page.focus('#k_mid');
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(5000);
  const trace = await page.evaluate(() => (window as any).__fx.trace as { k: string; tone: string; par: string }[]);
  // nothing for the old delay slot reached the rearranged tone
  expect(trace.filter((e) => e.k === 'set' && e.tone.includes('FX3:L6SineChorus') && /^FX3/.test(e.par))).toEqual([]);
});

test('FX100: a reply that never comes ends the link even when no other command follows', async ({ page }) => {
  // Codex review of #64, finding 11
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  const gain = (await fx(page)).sets[9].par;
  await page.evaluate((par) => (window as any).__fx.stall(par, 30_000), gain);
  await page.keyboard.press('ArrowUp'); // this gain write is never answered in time; nothing else goes to the editor
  await expect(text(page, 'fxStatus')).toContainText('De FX100 antwoordt te laat', { timeout: 16_000 });
});

test('FX100 live editing: a change made while the idle check reads the tone is sent after it', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  // slow, but within the 1.5 s a read may take to count as a confirmation
  await page.evaluate(() => ((window as any).__fx.cfg.slowRead = 1000));
  const reads = async () => (await fx(page)).cmds.filter((c) => c === 'lib 11').length;
  const before = await reads();
  await expect.poll(reads, { timeout: 10_000 }).toBeGreaterThan(before); // the idle check started reading
  await page.focus('#k_bass');
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => (await fx(page)).sets.slice(10).map((it) => it.par), { timeout: 8000 }).toContain('Bass');
  await expect(page.locator('#live')).toBeChecked();
});

test('FX100 live editing: turning a knob on the amp back to an older value is seen as a change', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  await page.focus('#k_bass');
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => (await fx(page)).sets.filter((it) => it.par === 'Bass').length).toBe(2); // send + live
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => (await fx(page)).sets.filter((it) => it.par === 'Bass').length).toBe(3);
  const older = (await fx(page)).sets.filter((it) => it.par === 'Bass')[1].v!;
  await page.waitForTimeout(3500); // the echo window has passed
  await page.evaluate((v) => (window as any).__fx.event('Bass', v), older);
  await expect(text(page, 'sendStatus')).toContainText('Op de FX100 gewijzigd', { timeout: 5000 });
  await expect(page.locator('#live')).not.toBeChecked();
});

test('FX100 live editing: a change waiting for a late reply is not sent after live editing was switched off', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, { fx100: { real: true } });
  await liveAfterSend(page);
  const gain = (await fx(page)).sets[9].par;
  // the next gain write is answered 4 s late: after its 2.5 s timeout the next command waits for that reply
  await page.evaluate((par) => ((window as any).__fx.cfg.stall = { par, ms: 4000 }), gain);
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(2800);
  await page.focus('#k_bass');
  await page.keyboard.press('ArrowUp'); // confirmed and queued, then waits for the late gain reply
  await page.waitForTimeout(300);
  await page.uncheck('#live');
  await page.waitForTimeout(3000); // the late reply has come
  expect((await fx(page)).sets.slice(10).map((it) => it.par)).toEqual([gain]);
});
