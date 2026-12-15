// Simulated Kemper Profiler Stage behind a fake navigator.requestMIDIAccess. It answers rig name ($43) and single-parameter ($41) requests
// and switches rigs on CC47 (performance) + CC50-54 (slot). Everything sent is recorded in window.__kemper.sent.
// A rig change on the Stage itself without any message: set window.__kemper.rig.
// Rig-name replies: K.nameDelay (ms), K.silent (no reply), K.otherName (the second input answers with this name).
// K.mute: the Stage sends nothing back at all.
// K.say(bytes): a message from the Stage. K.failSend: the output refuses every message. K.asked/K.answered: times.
// K.trace: what the Stage saw and said, for the stress test (Date.now() times): rig-name replies on in1 (asked and
// answered), parameter writes with the rig they landed on, rig selections, refused messages, unplug/plug, and rig
// changes on the Stage itself (K.foot).
(() => {
  const K = (window.__kemper = { sent: [], rig: 'Clean Rig', perf: 0, asked: [], answered: [], trace: [] });
  const log = (e) => K.trace.push({ t: Date.now(), ...e });
  const port = (id, type) => ({ id, type, name: 'Kemper Profiler Stage MIDI', state: 'connected', connection: 'open', async open() {} });
  const input = port('in1', 'input');
  input.onmidimessage = null;
  const reply = (bytes, ms = 5, after) =>
    setTimeout(() => {
      if (input.state !== 'connected' || K.mute) return; // an unplugged or muted Stage says nothing
      after?.();
      input.onmidimessage && input.onmidimessage({ data: new Uint8Array(bytes) });
    }, ms);
  K.say = (bytes) => reply(bytes);
  const output = port('out1', 'output');
  // Track NRPN and SysEx separately from the app. Faults affect just Amp.Gain.
  const values = new Map();
  let page, number, high, gainWrites = 0;
  function set(pg, num, value) {
    if (pg === 10 && num === 4) {
      gainWrites++;
      if ((K.mode === 'retry' && gainWrites === 1) || K.mode === 'wrong' || K.mode === 'rig') value = 42;
    }
    values.set(pg * 128 + num, value);
  }
  const frame = (pg, num, value) => [240, 0, 32, 51, 2, 1, 1, 0, pg, num, value >> 7, value & 127, 247];
  K.turn = () => reply(frame(10, 4, 17));
  // A footswitch on the Stage: another rig, reported over MIDI (UI to MIDI on) or not at all.
  K.foot = (slot, reported) => {
    K.rig = `Rig P${K.perf + 1}-${slot}`;
    log({ k: 'foot', rig: K.rig, reported });
    if (reported) { reply([0xb0, 47, K.perf], 5, () => log({ k: 'reported' })); reply([0xb0, 49 + slot, 1]) }
  };
  // The USB cable is pulled and put back: both ports go, nothing arrives and the output refuses every message.
  const plugged = (state) => {
    input.state = output.state = state;
    log({ k: state === 'connected' ? 'plug' : 'unplug' });
    access.onstatechange?.({ port: input });
    access.onstatechange?.({ port: output });
  };
  K.unplug = () => plugged('disconnected');
  K.plug = () => plugged('connected');
  const other = port('in2', 'input');
  other.name = 'Other MIDI device';
  output.send = (d) => {
    if (K.failSend || output.state !== 'connected') { log({ k: 'refused' }); throw new DOMException('MIDI-uitgang weigert', 'InvalidStateError') }
    K.sent.push([...d]);
    if ((d[0] & 0xf0) === 0xb0) {
      if (d[1] === 99) page = d[2];
      if (d[1] === 98) number = d[2];
      if (d[1] === 6) high = d[2];
      if (d[1] === 38) { set(page, number, high * 128 + d[2]); log({ k: 'write', rig: K.rig, pg: page, num: number, v: high * 128 + d[2] }) }
    }
    if (d[0] === 240 && d[6] === 1) { set(d[8], d[9], d[10] * 128 + d[11]); log({ k: 'write', rig: K.rig, pg: d[8], num: d[9], v: d[10] * 128 + d[11] }) }
    if (d[0] === 240 && d[6] === 65 && d.length === 11) {
      const [pg, num] = d.slice(8, 10);
      if (pg === 10 && num === 4) {
        if (K.mode === 'rig') K.rig = 'Different rig';
        if (K.mode === 'disconnect') input.state = 'disconnected';
        if (K.mode === 'timeout') {
          other.onmidimessage?.({ data: new Uint8Array(frame(pg, num, 42)) });
          reply(frame(99, num, 42));
          return;
        }
      }
      const value = values.get(pg * 128 + num);
      if (value !== undefined) reply(frame(pg, num, value));
    }

    if (d[0] === 0xf0 && d[6] === 0x43) {
      const answer = (name) => [0xf0, 0, 0x20, 0x33, d[4], d[5], 0x03, ...d.slice(7, -1), ...[...name].map((c) => c.charCodeAt(0)), 0, 0xf7];
      K.asked.push(performance.now());
      const otherName = K.otherName;
      if (otherName) setTimeout(() => other.onmidimessage?.({ data: new Uint8Array(answer(otherName)) }), 5);
      // the protocol has no request ids; the trace numbers the questions so a test can tell which one an answer is for
      const name = K.rig, asked = Date.now(), id = (K.asks = (K.asks || 0) + 1);
      log({ k: 'ask', id });
      if (!K.silent) reply(answer(name), K.nameDelay || 5, () => { K.answered.push(performance.now()); log({ k: 'reply', name, asked, id }) });
    }
    // K.ignoreSelect: the Stage does not switch. K.echo: UI to MIDI on, the Stage reports the rig it loads.
    if ((d[0] & 0xf0) === 0xb0 && d[1] === 47 && !K.ignoreSelect) K.perf = d[2];
    if ((d[0] & 0xf0) === 0xb0 && d[1] >= 50 && d[1] <= 54) log({ k: 'select' });
    if ((d[0] & 0xf0) === 0xb0 && d[1] >= 50 && d[1] <= 54 && !K.ignoreSelect) {
      K.rig = `Rig P${K.perf + 1}-${d[1] - 49}`;
      if (K.echo) { reply([d[0], 47, K.perf]); reply([d[0], d[1], 1]) }
    }
    // K.echoSlotOnly: the Stage stays where it is and reports only a slot, without its performance
    if ((d[0] & 0xf0) === 0xb0 && d[1] >= 50 && d[1] <= 54 && K.echoSlotOnly) reply([d[0], d[1], 1]);
  };
  K.other = other;
  const access = { inputs: new Map([['in1', input], ['in2', other]]), outputs: new Map([['out1', output]]), sysexEnabled: true, onstatechange: null };
  Object.defineProperty(navigator, 'requestMIDIAccess', { configurable: true, value: async () => access });
})();
