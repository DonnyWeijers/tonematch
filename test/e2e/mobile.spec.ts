// iPhone and iPad (WebKit): no Web MIDI or Web Serial, so the page shows how to set the tone by hand.
import { devices, expect, test } from '@playwright/test';
import { open, search, text } from './fixtures.ts';

const overflow = (page: import('@playwright/test').Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

for (const name of ['iPhone 15', 'iPad (gen 7) landscape']) {
  test.describe(name, () => {
    const { defaultBrowserType: _, ...device } = devices[name];
    test.use(device);
    test('layout and device messages', async ({ page }) => {
      const errors = await open(page);
      // first visit without Web MIDI: "no device", with the steps and no connection controls
      await expect(page.locator('#devSel')).toHaveValue('manual');
      await expect(text(page, 'midiStatus')).toContainText('Geen apparaat gekozen');
      await expect(page.locator('#emptyState')).toContainText('Zoek een nummer hierboven');
      await expect(page.locator('#midiBtn, #sendBtn, #pillMidi')).toHaveCount(3);
      for (const id of ['midiBtn', 'sendBtn', 'pillMidi']) await expect(page.locator('#' + id)).toBeHidden();
      await page.selectOption('#devSel', 'kemper');
      await expect(text(page, 'midiStatus')).toContainText('Op iPhone en iPad kan geen enkele browser MIDI sturen');
      await expect(text(page, 'term')).toHaveCSS('font-size', '16px'); // iOS zooms in on smaller fields
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await page.selectOption('#devSel', 'fx100');
      const msg = text(page, 'fxStatus');
      await expect(msg).toContainText('Op iPhone en iPad kan geen enkele browser de FX100 bedienen');
      if (name.startsWith('iPad')) await expect(msg).toContainText('Split View');
      else await expect(msg).not.toContainText('Split View');
      await search(page);
      await expect(page.locator('.dial')).toHaveCount(7);
      await expect(text(page, 'aiStatus')).toHaveText('Klaar. Pas aan waar nodig en stel deze waarden met de hand in op de FX100.');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
    });
  });
}

test('MusicBrainz: requests stay a second apart, and a 503 is tried once more', async ({ page }) => {
  await open(page);
  const seen: { path: string; at: number; preflight: boolean }[] = [];
  let shed = true;
  await page.route('https://itunes.apple.com/search**', (r) => r.abort());
  await page.route('https://musicbrainz.org/ws/2/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    seen.push({ path, at: Date.now(), preflight: r.request().method() === 'OPTIONS' });
    if (path.includes('recording') && shed) {
      shed = false;
      return r.fulfill({ status: 503, json: { error: 'Your requests are exceeding the allowable rate limit.' } });
    }
    return r.fulfill({
      json: path.includes('recording')
        ? { recordings: [{ title: 'Sultans of Swing', 'artist-credit': [{ name: 'Dire Straits' }] }] }
        : { artists: [{ tags: [{ name: 'rock', count: 9 }] }] },
    });
  });
  await page.getByRole('searchbox').fill('Sultans of Swing Dire Straits');
  await page.getByRole('searchbox').press('Enter');
  await expect(text(page, 'song')).toContainText('Sultans of Swing');
  expect(seen.map((x) => x.path)).toEqual(['/ws/2/recording/', '/ws/2/recording/', '/ws/2/artist/']);
  expect(seen.some((x) => x.preflight)).toBe(false);
  expect(seen[1].at - seen[0].at).toBeGreaterThanOrEqual(1000);
  expect(seen[2].at - seen[1].at).toBeGreaterThanOrEqual(1000);
});

test('one search field resolves Spotify links and URIs on Enter', async ({ page }) => {
  await open(page);
  const input = page.getByRole('searchbox');
  await expect(page.locator('.hero input')).toHaveCount(1);
  const id = '0123456789abcdefghijAB';
  for (const query of [`https://open.spotify.com/intl-nl/track/${id}?si=test`, `spotify:track:${id}`]) {
    await input.fill(query);
    const lookup = page.waitForRequest('https://itunes.apple.com/search**');
    await input.press('Enter');
    expect(new URL((await lookup).url()).searchParams.get('term')).toBe('Sultans of Swing');
    await expect(page.locator('#cands button')).toHaveCount(2);
  }
  await input.fill('https://open.spotify.com/album/123');
  await input.press('Enter');
  await expect(text(page, 'aiStatus')).toContainText('één nummer');
  await expect(page.locator('#cands button')).toHaveCount(0);
});

test('manual tone controls fit narrow windows and tablet portrait', async ({ page }) => {
  await open(page);
  await search(page);
  await expect(page.locator('#live')).toBeHidden();
  for (const width of [320, 375, 390, 430, 744, 820, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await overflow(page), String(width)).toBeLessThanOrEqual(0);
    expect(await page.locator('#groups').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  }
});

test('a wide verification report scrolls inside the card', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await open(page);
  await search(page);
  // WebKit cannot send device settings, so simulate a populated report for layout only.
  await page.locator('#verificationReport').evaluate((report: HTMLDetailsElement) => {
    report.hidden = false;
    report.open = true;
    const row = report.querySelector('tbody')!.insertRow();
    for (const value of ['Versterkermodel', 'Line6SuperClean', 'Line6SuperClean', 'Gelijk']) {
      row.insertCell().textContent = value;
    }
  });
  await expect(page.locator('#checkRows td')).toHaveCount(4);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

test('numeric edits, reset and offline recent tracks', async ({ page }) => {
  await open(page);
  await search(page);
  const gain = page.locator('#o_gain');
  const initial = await gain.innerText();
  await gain.click();
  await page.fill('#exact', '6,7');
  await page.locator('#editForm button:last-child').click();
  await expect(gain).toHaveText('6.7');
  await page.locator('.dial[data-k="gain"]').dblclick({ delay: 30 });
  await expect(gain).toHaveText(initial);
  await page.reload();
  await page.context().setOffline(true);
  await page.locator('#history summary').click();
  await page.locator('#recent button').first().click();
  await expect(page.locator('#song')).toContainText('Dire Straits');
  await page.locator('#clearHistory').click();
  await expect(page.locator('#history')).toBeHidden();
});

test('the privacy policy is part of the page and names every host the page asks', async ({ page }) => {
  await open(page);
  const text = page.locator('#privacyText');
  await expect(page.locator('#appLogRow')).toBeHidden(); // only in the app
  await expect(text).toBeHidden();
  await page.locator('#privacy summary').click();
  await expect(text).toBeVisible();
  for (const line of ['Privacy policy', 'Privacyverklaring', 'itunes.apple.com', 'mzstatic.com', 'musicbrainz.org', 'open.spotify.com'])
    await expect(text).toContainText(line);
});

test('licenses and notices are part of the page', async ({ page }) => {
  await open(page);
  const notices = page.locator('#notices');
  await expect(notices).toBeHidden();
  await page.getByText('Licenties en bronvermelding').click();
  await expect(notices).toBeVisible();
  for (const line of [
    'Copyright 2026 Donny Weijers and ToneMatch contributors',
    'Copyright 2026 Amplifree contributors',
    'https://github.com/zz9pa/Amplifree',
    'Apache License',
    'Version 2.0, January 2004',
    'END OF TERMS AND CONDITIONS',
  ]) await expect(notices).toContainText(line);
});

test('demo: a scan that ends after the demo was switched off still stays in the demo', async ({ page }) => {
  const errors = await open(page, { storage: { device: 'kemper', rigs: [{ perf: 0, slot: 1, name: 'My real rig' }] } });
  await page.click('#demo');
  await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
  await page.click('#rigCount');
  await page.fill('#pTo', '1');
  await page.click('#scanBtn');
  // the switch is already off for the next page while this one still runs (the reload is on its way)
  await page.evaluate(() => sessionStorage.removeItem('tm-demo'));
  await expect(page.locator('#rigList .rigrow')).toHaveCount(5, { timeout: 20_000 });
  expect(await page.evaluate(() => localStorage.getItem('rigs'))).toBe(JSON.stringify([{ perf: 0, slot: 1, name: 'My real rig' }]));
  expect(errors).toEqual([]);
});

test.describe('demo device', () => {
  const { defaultBrowserType: _, ...device } = devices['iPhone 15'];
  test.use(device);
  test('the whole Kemper flow works against the simulated Stage, without Web MIDI', async ({ page }) => {
    const errors = await open(page);
    await expect(page.locator('#demo')).toBeHidden(); // "no device" is chosen
    await page.selectOption('#devSel', 'kemper');
    await expect(page.locator('#midiBtn')).toBeHidden();
    await page.evaluate(() => localStorage.setItem('rigs', JSON.stringify([{ perf: 0, slot: 1, name: 'My real rig' }])));
    await page.click('#demo'); // reloads into the demo
    await expect(page.locator('#demo')).toBeChecked();
    await expect(text(page, 'midiStatus')).toHaveText('Verbonden. Kies de Kemper-uitgang.');
    await expect(page.locator('#outSel option')).toHaveText('Kemper Profiler Stage (demo)');
    await page.click('#testBtn');
    await expect(text(page, 'midiStatus')).toContainText('Verbinding in twee richtingen werkt. Actieve rig: "Demo Clean"');
    await search(page);
    await page.click('#rigCount');
    await page.fill('#pTo', '1');
    await page.click('#scanBtn');
    await expect(page.locator('#rigList .rigrow')).toHaveCount(5, { timeout: 20_000 });
    await page.click('#rigList [data-p="0:3"]');
    await page.click('#selBtn');
    await expect(text(page, 'scanSt')).toHaveText('Rig geladen en gecontroleerd: "Demo Crunch" (via rignaam). Er is nog niets overschreven.');
    await page.click('#sendBtn');
    await expect(text(page, 'sendStatus')).toContainText('Verstuurd naar "Demo Crunch"');
    await expect(text(page, 'sendStatus')).toContainText('39/39 bevestigd');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.click('#demo'); // reloads: nothing of the simulation is left
    await expect(page.locator('#demo')).not.toBeChecked();
    await expect(page.locator('#result')).toBeHidden();
    // the scan of the simulated Stage stayed in the demo: the real rig list is the one from before
    expect(await page.evaluate(() => localStorage.getItem('rigs'))).toBe(JSON.stringify([{ perf: 0, slot: 1, name: 'My real rig' }]));
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    await expect(page.locator('#devSel')).toHaveValue('kemper');
    await expect(text(page, 'midiStatus')).toContainText('Op iPhone en iPad kan geen enkele browser MIDI sturen');
    expect(errors).toEqual([]);
  });
});
