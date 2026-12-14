# ToneMatch

![ToneMatch: search a song, get a suggested tone, turn the knobs, pick the device](docs/demo.gif)

A single-page web app for guitar multi-effects processors and profilers: paste a Spotify link or search by title
and artist, and ToneMatch suggests a tone for your guitar and sends it to your device. The interface is in Dutch.

## Features

- **A tone from a song.** Artist and genre are looked up, the song gets a tone type (clean, edge of breakup, crunch,
  rhythm drive, lead or high gain) and settings on a 0–10 scale, adjusted for the guitar you pick. The card says
  what the suggestion is based on and how sure it is: genre names are weighed against each other (whole words, so
  "pop punk" is not "pop"), a title that says acoustic or unplugged gives a clean start, recordings from before
  1980 get a little less gain, and the tone type you choose for a song is the suggestion the next time.
- **Knobs** to fine-tune it (turn or drag, arrow keys, or the wheel on the knob that has focus; double-click
  resets), with a tip per block on which amp, cab or effect type fits.
- **Send** the tone to the device, or turn on **Live bijsturen** to send every knob change as you make it.
- **Onthoud voor artiest**: keeps your adjusted tone for that artist and guitar.
- **Device choice**: Kemper Profiler Stage, Line 6 AMPLIFi FX100, or no device: the values for any amp, to set by
  hand. Remembered in the browser.
- **Demo**: a simulated Stage in the connection panel, to try connecting, scanning and sending without hardware.
- **Safe writes.** On the Kemper only to the rig you picked, after checking by name that it is active. On the
  FX100 only to the live tone, read back afterwards to confirm. Nothing is saved to a stored preset.
- **Tone analysis**: listens over USB audio (or the microphone) and compares low, mid and high between two
  snapshots, so you can hear and see what a knob change does.
- **Diagnostics**: MIDI diagnose with a checklist, a MIDI monitor and a Bluetooth log.
- **iPhone and iPad**: everything except sending.
- One HTML file, no backend, no build step.

## Supported devices

| Device | Status | Connection |
|---|---|---|
| Kemper Profiler Stage (MK1) | Works | USB MIDI (NRPN or SysEx) via Web MIDI |
| Line 6 AMPLIFi FX100 | New in v13.0.0; tested against a simulated FX100, not yet on the device | Bluetooth (SPP) via Web Serial |

## Guitars

The suggested tone is adjusted for the pickups of your guitar (on the 0–10 scale), and each tone type gets a tip for
the pickup, tone and volume knobs.

| Pickup type | Adjustment |
|---|---|
| Humbuckers | Gain −0.6, Bass −0.3, Treble and Presence +0.3, Clean/Distortion sense −0.5 |
| Humbuckers, high output | Gain −1, Bass −0.4, Treble and Presence +0.3, Clean/Distortion sense −1 |
| Single coils (vintage) | Gain +0.9, Bass and Mid +0.3, Compressor +0.5, Clean/Distortion sense +0.8, Noise gate +1 |
| Single coils, a little more output | Gain +0.7, Bass and Mid +0.3, Compressor +0.5, Clean/Distortion sense +0.5, Noise gate +1 |
| Single coils, bright bridge pickup | Gain +0.6, Bass +0.4, Mid +0.2, Treble −0.4, Presence −0.3, Compressor +0.5, Clean/Distortion sense +0.5, Noise gate +1 |
| Wide single coils (P90 type) | Gain +0.2, Mid +0.2, Treble −0.2, Compressor +0.3, Noise gate +1 |
| Active pickups | Gain −1.2, Bass −0.3, Compressor −0.5, Clean/Distortion sense −1.2 |

Under **Mijn gitaren** you add your own guitars: a name, the pickup type and whether it is louder or quieter than
usual for its type (±0.5 on Gain and Clean/Distortion sense). They are stored in the browser, and remembered tones
belong to the guitar. The three guitars that versions before this one shipped continue as your own guitars, with the
same adjustments, if you had chosen one or remembered a tone with it.

A pickup type is one entry in `GTR` in `src/tone/data.ts`: a name, the adjustments, a pickup tip per tone type and a note.

## Use

Download `ToneMatch.html` from the [latest release](https://github.com/DonnyWeijers/tonematch/releases/latest) and open it in **Chrome or Edge** on a computer (double-click it, or serve it over HTTPS or
`localhost`) and pick the device under **Apparaat**.

**Kemper Profiler Stage**

1. Connect the Stage over USB and press **Verbind MIDI**. Allow MIDI devices (SysEx) when the browser asks.
2. Pick the rig to edit (**Scan rigs** reads the rig names; Performance mode, not during a gig).
3. Search for a song, adjust the tone and press **Stuur naar rig**. Keep the rig and knobs unchanged until the check finishes.
4. Open **Controle per instelling** to compare raw MIDI values for each knob and switch. Both NRPN and SysEx
   writes are checked with SysEx reads. **Onbevestigd** means there was no usable answer. A stable mismatch gets
   one retry after reconfirming the rig or slot name. A timeout never triggers a rewrite. For a position-only
   or performance-only target there are no retries. Hardware support may vary by firmware and loaded effect.
5. The report covers the last full send. Editing the settings clears it. An unsolicited changed parameter
   message from the selected Stage can disable live sending. Save on the Stage to keep the tone.
6. **Live bijsturen** asks the rig name again before a write when the last check is more than 2 s old, and only
   the input the rig was confirmed on may answer; another rig, no answer or a refused MIDI message stops live
   sending. Turn on **UI to MIDI** on the Stage so it also reports a footswitch rig change right away. When the
   Stage gives no rig names (position or performance-name check), loading a rig needs the Stage's own performance
   and slot messages, so UI to MIDI must be on, and live sending is not offered: the app cannot ask which slot is
   active. The status after **Laad gekozen rig** says how the rig
   was checked, and warns when the rig name is used more than once.

**Line 6 AMPLIFi FX100**

1. Update the FX100 with Line 6 Updater (ToneMatch refuses firmware older than 1.0.4) and pair it in the computer's
   Bluetooth settings. Only one device can control the FX100 at a time: close the AMPLIFi Remote app on your phone or
   tablet first. On a Mac, allow the browser under System Settings > Privacy & Security > Bluetooth.
2. Press **Verbind via Bluetooth** and choose the FX100. The panel shows the firmware and the live tone.
3. Keep the current amp or enable **Versterkermodel wisselen bij sturen** for one send. This experimental option
   previews an available model for the tone type. Turn the volume down first. Choose cab and effects on the FX100.
   ToneMatch sets Drive, Bass, Mid, Treble and Presence,
   and mix and on/off of the delay (a delay or echo model in FX1–FX3) and the reverb (FX4).
4. Press **Stuur naar FX100** and open **Controle per instelling**. The report lists sent and returned values,
   skipped controls, and commands without confirmation. A stable mismatch gets one retry on the same live tone.
   Model loads, rejected commands and missing values are never retried. Save on the FX100 to keep the result.
5. While the report is current, ToneMatch checks FX100 parameter events and rereads the live tone every eight
   seconds. A change to a checked control, tone or model invalidates the report and pauses live edits.
   Use **Lees toon** to refresh before resuming. Local edits and disconnects end the check.
6. During **Live bijsturen** after that, ToneMatch reads the live tone again before a write when the last read is
   more than 1.5 s old, checked again when the write leaves the queue, and every 5 s while idle. Another tone, amp
   or effect model, or a delay in another FX slot pauses live edits before anything is written; so does a parameter
   event with a value other than the one ToneMatch sent last (or in the last 3 s).

If the FX100 doesn't connect or a setting isn't confirmed, open an issue with the text from **Bluetooth-log**.

## Browsers

| Browser | Kemper (Web MIDI) | FX100 (Web Serial over Bluetooth) |
|---|---|---|
| Chrome, Edge on a computer | Yes | Yes, version 117 or newer |
| Firefox on a computer | Untested: needs a site-permission add-on it generates, then SysEx permission, over `https` | Web Serial since 151; Bluetooth ports unknown |
| Safari, and every browser on iPhone and iPad | No | No |

Without a way to send, the page hides the send controls and explains why; search, the suggested tone, the knobs,
*Onthoud voor artiest* and the tone analysis still work. Set the values by hand on the device; on an iPad, put the
AMPLIFi Remote app next to ToneMatch in Split View. The tone analysis
needs Profiler OS 9 or newer on the Kemper; with the FX100, connect it over USB.

## How the FX100 connection works

The FX100 has no MIDI. It is controlled over Bluetooth, like Line 6's AMPLIFi Remote app: ASCII link sync, frames
with a CRC-16, a stream per service (editor and preset library) with flow control, and commands that address
parameters through the symbol table the amp sends on connect. ToneMatch's code is a JavaScript port of
[Amplifree](https://github.com/zz9pa/Amplifree) (Apache-2.0, tested on an AMPLIFi 150), reduced to connecting,
reading the live tone and editing it. With explicit opt-in, ToneMatch loads a live Amp model and checks
it before setting knobs. The command whitelist excludes preset saves, preset loads, changes to other models
and firmware commands.

On iPhone and iPad no browser can open that connection. A test app in [`ios/`](ios/README.md) wraps the page and
bridges it to the FX100 through Apple's ExternalAccessory framework.

## Releases

Versions follow [semantic versioning](https://semver.org/): git tags `vX.Y.Z`, with notes on the
[Releases](https://github.com/DonnyWeijers/tonematch/releases) page. Major: a device or a stored setting (such as
remembered artist tones) stops working as before. Minor: a new feature or device. Patch: fixes. CI releases the next patch on pushes to `main`, including documentation changes.
For a minor or major release, set a higher version in `package.json` and update `package-lock.json`.
CI applies the release version in the temporary checkout before testing and publishes the tested HTML and
GHCR image. The latest release tag records the published version. Local builds use `package.json`. v13.0.0 continues the
numbering of the earlier `ToneMatch-vNN.html` files.

## Adding a device

The tone logic is device-neutral; only sending is device-specific. A new device needs a way in from the browser
(Web MIDI, Web Serial or WebUSB), a safe target (the active preset, checked before writing, or the live tone), a map
from ToneMatch's 0–10 settings to its parameters (hide what it lacks), and read-only plus live-edit commands only.
In code: implement the `Device` interface in `src/devices/` and add it to `DEVICES` in `src/devices/index.ts`.

## Development

TypeScript in `src/`, built by esbuild into one file, `dist/ToneMatch.html`. `npm ci`, then `npm run build`, or
`npm test` for the type check, unit tests, build and browser tests (Playwright, with a simulated Kemper and FX100).
CI runs the same on every pull request. Notes for coding agents: [AGENTS.md](AGENTS.md).

## Privacy

Everything runs in the browser. Song and artist lookups go to the Spotify oEmbed endpoint, MusicBrainz and the
iTunes Search API. The fonts are part of the page. Settings stay in the browser's `localStorage`.
The full privacy policy, in English and Dutch, is [PRIVACY.md](PRIVACY.md); the page shows it under "Privacy".

## License

[Apache License 2.0](LICENSE). Contributions are accepted under the same license. The AMPLIFi protocol code is
derived from Amplifree, Copyright 2026 Amplifree contributors, also Apache-2.0: see [NOTICE.md](NOTICE.md).

ToneMatch is an independent tool and is not affiliated with Kemper GmbH, Line 6, Yamaha Guitar Group or Spotify.
