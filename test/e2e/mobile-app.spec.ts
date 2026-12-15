// The page inside the iOS app (WebKit): Web MIDI comes from the app's shim (ios/ToneMatch/Resources/midi-shim.js),
// whose native side is faked here and forwards to the simulated Kemper (test/mocks/kemper.js).
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { open, search, text } from './fixtures.ts';

const SHIM = readFileSync('ios/ToneMatch/Resources/midi-shim.js', 'utf8');

// Stands in for PageBridge + MIDIBridge (Swift): ports by id, whole messages both ways as in the app.
function fakeApp(): void {
  const w = window as any;
  const sim = navigator.requestMIDIAccess(); // the simulated Kemper's own MIDIAccess
  delete (navigator as any).requestMIDIAccess; // WebKit has no Web MIDI: only the shim provides it
  const b64 = (d: Uint8Array) => btoa(String.fromCharCode(...d));
  const list = (m: ReadonlyMap<string, MIDIPort>) => [...m.values()].map((p) => ({ id: p.id, name: p.name, manufacturer: '' }));
  w.__appMidi = { sent: 0, refused: new Set<string>() };
  w.__appLog = 0;
  w.webkit = {
    messageHandlers: {
      tmApp: {
        async postMessage(msg: { op: string; term?: string }) {
          if (msg.op === 'itunes') {
            // like PageBridge: the app fetches iTunes Search and hands over the text
            w.__appSearch = msg.term;
            const results = [
              { trackName: 'Sultans of Swing', artistName: 'Dire Straits', primaryGenreName: 'Rock' },
              { trackName: 'Sultans of Swing (Live)', artistName: 'Dire Straits', primaryGenreName: 'Rock' },
            ];
            return JSON.stringify({ resultCount: 2, results });
          }
          if (msg.op !== 'copyLog') throw new Error('unknown op ' + msg.op);
          w.__appLog++;
          return 12;
        },
      },
      tmMidi: {
        async postMessage(msg: { op: string; id?: string; data?: number[] }) {
          const a = await sim;
          if (msg.op === 'start') {
            w.__appMidi.refused.clear(); // like MIDIBridge.resumeAll: a new page starts clean
            if (w.__appMidi.none) return { inputs: [], outputs: [] }; // nothing plugged in
            if (w.__appMidi.outOnly) return { inputs: [], outputs: list(a.outputs) }; // an output, but nothing comes back
            a.inputs.forEach((p: any) => (p.onmidimessage = (ev: { data: Uint8Array }) => w.__tmMidiIn(p.id, b64(ev.data))));
            return { inputs: list(a.inputs), outputs: list(a.outputs) };
          }
          if (msg.op === 'send') {
            const m = w.__appMidi;
            m.sent++;
            // like MIDIBridge.send: nothing more to an output after a refusal, until the page resumes it
            if (m.refused.has(msg.id)) throw new Error('HeldError: niet verstuurd naar ' + msg.id + ': een eerder bericht werd geweigerd.');
            const refuse = (m.failAt && m.sent >= m.failAt) || (m.failSelector && msg.data![1] === 99 && --m.failSelector === 0);
            if (refuse) {
              m.refused.add(msg.id);
              throw new Error('InvalidStateError: MIDI versturen mislukt (CoreMIDI -10830).');
            }
            a.outputs.get(msg.id!)!.send(new Uint8Array(msg.data!));
            return true;
          }
          if (msg.op === 'resume') {
            w.__appMidi.refused.delete(msg.id);
            return true;
          }
          throw new Error('unknown op ' + msg.op);
        },
      },
    },
  };
  w.ToneMatchApp = Object.freeze({ platform: 'ios', version: 'test' });
}

test('iOS app: Kemper through the app MIDI bridge, and app connection tips', async ({ page }) => {
  await page.addInitScript(readFileSync('test/mocks/kemper.js', 'utf8'));
  await page.addInitScript(fakeApp);
  await page.addInitScript(SHIM);
  const hosts = new Set<string>();
  page.on('request', (r) => { if (/^https?:/.test(r.url())) hosts.add(new URL(r.url()).host) });
  const errors = await open(page);

  await expect(text(page, 'midiStatus')).toContainText('Sluit de Stage met een USB-kabel aan op de iPhone of iPad');
  await expect(text(page, 'fxNote')).toContainText('Instellingen > Bluetooth');
  await expect(page.getByText('Op beginscherm en offline')).toBeHidden(); // web only
  await page.click('#midiBtn');
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Verbinding in twee richtingen werkt. Actieve rig: "Clean Rig"');
  await search(page);
  // the search went through the app, not as a script from iTunes in the page
  expect(await page.evaluate(() => (window as any).__appSearch)).toBe('Sultans of Swing Dire Straits');
  expect(hosts.has('itunes.apple.com')).toBe(false);
  await page.selectOption('#rigSel', 'current');
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('39/39 bevestigd');
  expect(await page.evaluate(() => (window as any).__appMidi.sent)).toBeGreaterThan(150);
  await page.click('#appLogBtn');
  await expect(page.locator('#appLogStatus')).toHaveText('Gekopieerd (12 regels). Plak het in je foutmelding.');
  expect(await page.evaluate(() => (window as any).__appLog)).toBe(1);
  expect(errors).toEqual([]);
});

test('iOS app: the Kemper status and diagnosis give no browser advice', async ({ page }) => {
  // #29: "herstart Chrome" and "naar Chrome" do not apply in the app, and since #65 they also show in the native sheet
  await page.addInitScript(readFileSync('test/mocks/kemper.js', 'utf8'));
  await page.addInitScript(fakeApp);
  await page.addInitScript(SHIM);
  // nothing plugged in on the first load; after the reload an output only, so nothing can come back
  await page.addInitScript(() => {
    const m = (window as any).__appMidi;
    m.none = sessionStorage.getItem('plugged') !== '1';
    m.outOnly = !m.none;
  });
  const errors = await open(page);
  await page.click('#midiBtn');
  await expect(text(page, 'midiStatus')).toContainText('ziet geen enkel MIDI-apparaat');
  await expect(text(page, 'midiStatus')).toContainText('open de app opnieuw');
  await expect(text(page, 'midiStatus')).not.toContainText(/Chrome|Edge|browser/i);
  await page.evaluate(() => sessionStorage.setItem('plugged', '1'));
  await page.reload();
  await page.click('#midiBtn');
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  await page.click('#testBtn');
  await expect(text(page, 'diag')).toContainText('Geen Kemper-poort zichtbaar');
  await expect(text(page, 'diag')).toContainText('CHECKLIST'); // the checklist that line points to
  await expect(text(page, 'diag')).toContainText('de app helemaal afsluiten en opnieuw openen');
  await expect(text(page, 'diag')).not.toContainText(/Chrome|Edge/);
  expect(errors).toEqual([]);
});

test('iOS app: a send that CoreMIDI refuses stops the send with the reason', async ({ page }) => {
  await page.addInitScript(readFileSync('test/mocks/kemper.js', 'utf8'));
  await page.addInitScript(fakeApp);
  await page.addInitScript(SHIM);
  await open(page);
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.selectOption('#rigSel', 'current');
  await page.evaluate(() => ((window as any).__appMidi.failAt = (window as any).__appMidi.sent + 20));
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('kwam niet aan: MIDI versturen mislukt (CoreMIDI -10830).');
  await expect(text(page, 'sendStatus')).not.toContainText('39/39 bevestigd');
});

test('iOS app: one refused NRPN selector stops the send, the rest of that change is not sent, and a new send works', async ({ page }) => {
  await page.addInitScript(readFileSync('test/mocks/kemper.js', 'utf8'));
  await page.addInitScript(fakeApp);
  await page.addInitScript(SHIM);
  const errors = await open(page);
  await page.click('#midiBtn');
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"');
  await search(page);
  await page.selectOption('#rigSel', 'current');
  const before = await page.evaluate(() => (window as any).__kemper.sent.length);
  await page.evaluate(() => ((window as any).__appMidi.failSelector = 5)); // only the fifth parameter selector fails
  await page.click('#sendBtn');
  await expect(text(page, 'sendStatus')).toContainText('kwam niet aan: MIDI versturen mislukt (CoreMIDI -10830).');
  // what reached the Stage are whole NRPN changes: selector, number, value high, value low
  const cc = await page.evaluate((n) => ((window as any).__kemper.sent as number[][]).slice(n).filter((d) => (d[0] & 0xf0) === 0xb0).map((d) => d[1]), before);
  expect(cc.length % 4).toBe(0);
  for (let i = 0; i < cc.length; i += 4) expect(cc.slice(i, i + 4)).toEqual([99, 98, 6, 38]);
  await page.click('#sendBtn'); // the page saw the refusal: the output is resumed
  await expect(text(page, 'sendStatus')).toContainText('39/39 bevestigd');
  expect(errors).toEqual([]);
});

test('iOS app: an output held for a refusal this page never saw is resumed after one failed attempt', async ({ page }) => {
  await page.addInitScript(readFileSync('test/mocks/kemper.js', 'utf8'));
  await page.addInitScript(fakeApp);
  await page.addInitScript(SHIM);
  const errors = await open(page);
  await page.click('#midiBtn');
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  // the app still holds this output from before (a port that went away and came back with the same id)
  await page.evaluate(() => (window as any).__appMidi.refused.add('out1'));
  await page.click('#testBtn');
  await expect(page.locator('#testBtn')).toBeEnabled({ timeout: 15_000 });
  await page.click('#testBtn');
  await expect(text(page, 'midiStatus')).toContainText('Actieve rig: "Clean Rig"', { timeout: 15_000 });
  expect(errors).toEqual([]);
});
