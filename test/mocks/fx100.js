// Simulated Line 6 AMPLIFi FX100 behind a fake navigator.serial, written from the amp's side of the protocol
// (independent of src/) to test framing, flow control, session and parameter writes. Options: window.__fxcfg
// (fw, cancel, silent, junk, openFail, noDrive, real = the "Acoustic beauty" tone of a real FX100). State: window.__fx.
(() => {
  const CFG = Object.assign({ fw: 0x02600000, cancel: false, garbage: true, startSeq: 37, startRx: 200 }, window.__fxcfg || {});
  const M = window.__fx = { log: [], sets: [], cmds: [], forbidden: [], bad: 0, iap: [], hostCtrErr: 0, open: false, events: 0, trace: [] };
  // M.trace, for the stress test (Date.now() times): live-tone reads as they go out, parameter writes as they arrive,
  // and knob events from the amp, each with the tone they concern (its name and the model in every block).
  const trace = (e) => M.trace.push({ t: Date.now(), tone: M.tone(), ...e });
  M.cfg = CFG; // a test can set stall later, e.g. only for live changes
  const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o };
  const u32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b };
  const f32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); return b };
  const u16 = v => new Uint8Array([v & 255, (v >> 8) & 255]);
  const dv = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
  function crc16(b) { let c = 0xFFFF; for (const x of b) { c ^= x << 8; for (let j = 0; j < 8; j++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF } return c }
  function crc32(b) { let c = 0xFFFFFFFF; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0xEDB88320 : c >>> 1 } return (c ^ 0xFFFFFFFF) >>> 0 }

  // ---- symbol table (as SymbolTable.build) ----
  const NAMES = ['Amp', 'GuitarProc', 'FX1', 'FX2', 'FX3', 'FX4', 'Cab', 'Gate', 'PresetName',
    'Drive', 'DriveState', 'Bass', 'BassState', 'Mid', 'MidState', 'Treble', 'TrebleState', 'Presence', 'PresenceState', 'Volume', 'VolumeState',
    'FX1Enable', 'FX1EnableState', 'FX1Mix', 'FX1MixState', 'FX2Enable', 'FX2EnableState', 'FX2Mix', 'FX2MixState',
    'FX3Enable', 'FX3EnableState', 'FX3Mix', 'FX3MixState', 'FX4Enable', 'FX4EnableState', 'FX4Mix', 'FX4MixState',
    'BritPlexiBrt', 'Chorus', 'DigitalDelay', 'Spring', 'Time', 'TimeState', 'Feedback', 'FeedbackState', 'Cab4x12'];
  NAMES.push('L6BoostPlusEQ', 'L6SineChorus', 'L6DigitalDelay', 'MediumHall', 'Line6SuperClean', 'ToneMatchGuitarFlow', 'Gain', 'GainState');
  const amps = ['Line6SuperClean', 'ClassA30TopBoost', 'BritPlexiLead100', 'BritGainJ800', 'BritGainJ2000', 'TreadplateDual'];
  if (!CFG.noModels) NAMES.push(...amps.slice(1));
  for (let i = 0; i < 700; i++) NAMES.push('Pad' + i); // > 8 KB: the page must advertise its window or the transfer stalls
  const id = n => NAMES.indexOf(n);
  const blob = new TextEncoder().encode(NAMES.map(n => n + '\0').join(''));
  const TABLE = new Uint8Array(8 + NAMES.length * 12 + blob.length);
  { const d = dv(TABLE); d.setUint32(0, NAMES.length, true); d.setUint32(4, TABLE.length, true); let off = 0;
    NAMES.forEach((n, i) => { d.setUint32(8 + i * 12, n.length * 7919, true); d.setUint32(12 + i * 12, n.length + 1, true); d.setUint32(16 + i * 12, off, true); off += n.length + 1 });
    TABLE.set(blob, 8 + NAMES.length * 12) }
  const TCRC = crc32(TABLE);

  // ---- live tone ----
  const P = M.preset = {
    Amp: { flow: 'BritPlexiBrt', p: { DriveState: [3, 0.4], BassState: [3, 0.5], MidState: [3, 0.5], TrebleState: [3, 0.5], PresenceState: [3, 0.5], VolumeState: [3, 0.7] } },
    FX1: { flow: 'Chorus', p: {} }, FX2: { flow: 'DigitalDelay', p: { TimeState: [3, 0.3], FeedbackState: [3, 0.2] } }, FX3: { flow: null, p: {} }, FX4: { flow: 'Spring', p: {} },
    Cab: { flow: 'Cab4x12', p: {} },
    GuitarProc: { flow: null, p: { FX1EnableState: [1, 0], FX1MixState: [3, 0.5], FX2EnableState: [1, 0], FX2MixState: [3, 0.2], FX3EnableState: [1, 0], FX3MixState: [3, 0.5], FX4EnableState: [1, 1], FX4MixState: [3, 0.3] } }
  };
  if (CFG.noDrive) delete P.Amp.p.DriveState;
  if (CFG.real) { // the user's live tone "Acoustic beauty" (block order as the FX100 sends it)
    for (const k of Object.keys(P)) delete P[k];
    Object.assign(P, {
      GuitarProc: { flow: 'ToneMatchGuitarFlow', p: { FX1EnableState: [1, 1], FX1MixState: [3, 0.5], FX2EnableState: [1, 1], FX2MixState: [3, 0.5], FX3EnableState: [1, 1], FX3MixState: [3, 0.3], FX4EnableState: [1, 1], FX4MixState: [3, 0.3] } },
      FX1: { flow: 'L6BoostPlusEQ', p: {} }, FX2: { flow: 'L6SineChorus', p: {} }, FX3: { flow: 'L6DigitalDelay', p: {} }, FX4: { flow: 'MediumHall', p: {} },
      Amp: { flow: 'Line6SuperClean', p: { BassState: [3, 0.59], MidState: [3, 0.47], TrebleState: [3, 0.46], GainState: [3, 0.06], PresenceState: [3, 0.47] } } });
  }
  const rec = (key, type, v) => type === 0 ? cat(u32(key), u16(type)) : type === 4 ? cat(u32(key), u16(4), u32(v.length), v) : cat(u32(key), u16(type), type === 3 ? f32(v) : u32(v));
  function presetBody() {
    const parts = [rec(0x80000000, 2, 2), rec(id('PresetName'), 4, new TextEncoder().encode((M.name || 'Mock Tone') + '\0')), rec(0x80000000, 2, 1)];
    for (const [b, x] of Object.entries(P)) {
      parts.push(rec(0x80000003, 2, id(b))); if (x.flow) parts.push(rec(0x80000005, 2, id(x.flow)));
      parts.push(rec(0x80000006, 2, Object.keys(x.p).length));
      for (const [k, [t, v]] of Object.entries(x.p)) parts.push(rec(id(k), t, v));
    }
    parts.push(rec(0x80000002, 0));
    return cat(...parts);
  }

  // ---- streams (amp side) ----
  const S = {};
  const mkS = (hostAux, hostSrc) => ({ hostAux, hostSrc, ctr: 1, lastRx: -1, consumed: 0, sent: 0, hostEdge: 4096, lastAdv: 512, in: new Uint8Array(0), out: new Uint8Array(0), hello: hostAux === 0x03EF, open: false });
  S[0x03ED] = mkS(0x03ED, 0x2002); S[0x03EF] = mkS(0x03EF, 0x2003);
  const bsp = (type, dst, aux, src) => { const b = new Uint8Array(8), d = dv(b); d.setUint32(0, ((type << 28) | (2 << 26) | dst) >>> 0, true); d.setUint32(4, ((aux << 16) | src) >>> 0, true); return b };
  // frames from the amp carry the host's src as aux (that is how the page routes them)
  function seg(s, flags, payload = new Uint8Array(0)) {
    s.ctr = (s.ctr + 1) & 255; const win = 512 + s.consumed; const e = new Uint8Array(8), d = dv(e);
    d.setUint32(0, (((flags | (win !== s.lastAdv ? 8 : 0)) << 24) | (s.ctr << 8)) >>> 0, true); d.setUint32(4, win >>> 0, true); s.lastAdv = win;
    return cat(bsp(1, payload.length + 8, s.hostSrc, s.hostAux), e, payload);
  }
  const SEGQ = []; // BSP frames waiting to go out (RSMC payloads)
  function pump(s) { // cut queued stream bytes into segments the host has room for
    while (s.out.length) { const credit = s.hostEdge - s.sent; const n = Math.min(s.out.length, 212, credit); if (n <= 0) { M.stalls = (M.stalls || 0) + 1; return }
      SEGQ.push(seg(s, 4, s.out.slice(0, n))); s.sent += n; s.out = s.out.slice(n) }
  }
  // stall: {par, ms}: from the write of that parameter on, the editor's replies come ms later, still in order (a
  // slow or busy amp). refuse: a parameter whose writes are refused.
  const respond = (s, data) => {
    if (s.held) { s.held.push(data); return }
    s.out = cat(s.out, u32(1), u32(data.length), data); pump(s);
  };
  // Changes made on the amp itself, without any message to the host: another tone, or the delay moved to FX2.
  M.rename = (name) => { M.name = name; trace({ k: 'change' }) };
  // a knob turned on the amp itself: the amp reports it as an event
  M.event = (par, v) => {
    P.Amp.p[par + 'State'][1] = v;
    trace({ k: 'event', par, v });
    const ed = S[0x03ED];
    ed.out = cat(ed.out, u32(4), u32(16), u32(id('Amp')), u32(id(par)), u32(4), f32(v));
    pump(ed);
    if (!replyT) replyT = setTimeout(reply, 8);
  };
  M.moveDelay = () => { const f2 = P.FX2.flow; P.FX2.flow = P.FX3.flow; P.FX3.flow = f2; trace({ k: 'change' }) };
  M.tone = () => [M.name || 'Mock Tone', ...Object.entries(P).map(([b, x]) => b + ':' + x.flow)].join('|');
  // the editor answers ms late from the next write of par on (again after an earlier stall)
  M.stall = (par, ms) => { CFG.stall = { par, ms }; S[0x03ED].stalled = false };
  M.turnBass = (notify = true) => {
    P.Amp.p.BassState[1] = 0.991;
    if (!notify) return;
    const ed = S[0x03ED];
    ed.out = cat(ed.out, u32(4), u32(16), u32(id('Amp')), u32(id('Bass')), u32(4), f32(0.991));
    pump(ed);
    if (!replyT) replyT = setTimeout(reply, 8);
  };
  function command(s, cmd, args) {
    const lib = s.hostAux === 0x03EF; M.cmds.push((lib ? 'lib ' : 'ed ') + cmd);
    const a = dv(args);
    if (lib && cmd === 1) return respond(s, u32(0x00010000));
    if (lib && cmd === 2) return respond(s, u32(TABLE.length));
    if (lib && cmd === 3) return respond(s, cat(u32(0), TABLE));
    if (cmd === 4) return respond(s, u32(args.length === 4 && a.getUint32(0, true) === TCRC ? 0 : 7));
    if (lib && cmd === 0x0B && args.length === 4 && a.getInt32(0, true) === -1) {
      // CFG.slowRead: the live tone is read back ms later (a busy amp)
      // the trace has the tone as read and when (asked); t is when the answer leaves
      if (!CFG.slowRead) { trace({ k: 'read', asked: Date.now() }); return respond(s, cat(u32(0), presetBody())) }
      const body = cat(u32(0), presetBody()), tone = M.tone(), asked = Date.now();
      return setTimeout(() => { trace({ k: 'read', tone, asked }); respond(s, body); if (!replyT) replyT = setTimeout(reply, 8) }, CFG.slowRead);
    }
    if (!lib && cmd === 1) return respond(s, u32(CFG.fw));
    if (!lib && (cmd === 0x0F || cmd === 0x10)) return respond(s, cat(u32(0), u32(0)));
    if (!lib && cmd === 8 && args.length === 8 && NAMES[a.getUint32(0, true)] === 'Amp') {
      const flow = NAMES[a.getUint32(4, true)];
      if (amps.includes(flow)) {
        if (CFG.rejectModel) return respond(s, u32(7));
        if (!CFG.ignoreModel) {
          const gain = flow === 'Line6SuperClean' ? 'GainState' : 'DriveState';
          P.Amp = { flow, p: { [gain]: [3, 0.1], BassState: [3, 0.5], MidState: [3, 0.5], TrebleState: [3, 0.5], PresenceState: [3, 0.5] } };
        }
        return respond(s, u32(0));
      }
    }
    if (!lib && cmd === 10) {
      const blk = NAMES[a.getInt32(0, true)], par = NAMES[a.getInt32(4, true)], vt = a.getInt32(8, true);
      trace({ k: 'set', blk, par });
      const x = P[blk], k = par + 'State';
      if (!x || !x.p[k] || /State$/.test(par)) { M.sets.push({ blk, par, err: 'unknown' }); return respond(s, u32(0xFFFFFFFE)) }
      const v = vt === 4 ? a.getFloat32(12, true) : a.getInt32(12, true);
      M.trace.at(-1).v = v;
      if ((vt === 4) !== (x.p[k][0] === 3)) { M.sets.push({ blk, par, err: 'type' }); return respond(s, u32(0xFFFFFFFD)) }
      if (CFG.stall && par === CFG.stall.par && !s.stalled) {
        s.stalled = true; s.held = [];
        setTimeout(() => { const held = s.held; s.held = null; for (const d of held) respond(s, d); if (!replyT) replyT = setTimeout(reply, 8) }, CFG.stall.ms);
      }
      if (par === CFG.refuse) { M.sets.push({ blk, par, err: 'refused' }); return respond(s, u32(7)) }
      if (par === 'Bass' && CFG.refuseBass) {
        M.sets.push({ blk, par, err: 'refused' });
        return respond(s, u32(7));
      }
      const ignore = par === 'Bass' && (CFG.wrongBass || (CFG.retryBass && !M.sets.some(it => it.par === par)));
      if (!ignore) x.p[k][1] = v;
      M.sets.push({ blk, par, v: vt === 4 ? Math.round(v * 1000) / 1000 : v });
      respond(s, u32(0));
      if (ignore) return;
      // the amp also reports the change as an event (type 4: {slot, param, type, value})
      s.out = cat(s.out, u32(4), u32(16), u32(a.getInt32(0, true)), u32(a.getInt32(4, true)), u32(vt), args.slice(12, 16)); M.events++; pump(s);
      return;
    }
    M.forbidden.push((lib ? 'lib ' : 'ed ') + cmd); respond(s, u32(0xFFFFFFFF));
  }
  function streamIn(s, bytes) {
    s.in = cat(s.in, bytes);
    if (s.hello && s.in.length >= 4) { s.in = s.in.slice(4); s.hello = false; s.out = cat(s.out, new Uint8Array([1, 0, 0, 0])); pump(s) }
    while (!s.hello && s.in.length >= 8) { const d = dv(s.in), cmd = d.getUint32(0, true), len = d.getUint32(4, true); if (s.in.length < 8 + len) break;
      const args = s.in.slice(8, 8 + len); s.in = s.in.slice(8 + len); command(s, cmd, args) }
  }
  function bspIn(p) {
    let o = 0;
    while (o + 8 <= p.length) {
      const d = dv(p.subarray(o)), w0 = d.getUint32(0, true), w1 = d.getUint32(4, true), type = w0 >>> 28, dst = w0 & 0xFFFF, aux = w1 >>> 16, src = w1 & 0xFFFF;
      const s = S[aux]; const total = dst + 8; const fr = p.subarray(o, o + total); o += (total + 3) & ~3;
      if (!s || s.hostSrc !== src) { M.log.push('bad bsp aux/src ' + aux.toString(16) + '/' + src.toString(16)); continue }
      const fd = dv(fr);
      if (type === 2) { // connect: reply with our own connect segment
        const mtu = fd.getUint32(8, true) >>> 16, w1c = fd.getUint32(12, true), win = fd.getUint32(16, true);
        if (mtu !== 228 || ((w1c >>> 24) & 255) !== 0x21 || ((w1c >>> 8) & 255) !== 1 || win !== 4096) M.log.push('odd connect ' + [mtu, w1c.toString(16), win]);
        Object.assign(s, { ctr: 1, lastRx: 1, consumed: 0, sent: 0, hostEdge: win, lastAdv: 512, in: new Uint8Array(0), out: new Uint8Array(0), hello: aux === 0x03EF, open: true });
        const body = new Uint8Array(12), bd = dv(body); bd.setUint32(0, (228 << 16) >>> 0, true); bd.setUint32(4, ((0x21 << 24) | (1 << 8)) >>> 0, true); bd.setUint32(8, 512, true);
        SEGQ.push(cat(bsp(2, 12, s.hostSrc, s.hostAux), body)); continue;
      }
      const e0 = fd.getUint32(8, true), ctr = (e0 >>> 8) & 255, flags = e0 >>> 24, win = fd.getUint32(12, true);
      if (win > s.hostEdge) { s.hostEdge = win; pump(s) }
      if (ctr !== ((s.lastRx + 1) & 255)) { M.hostCtrErr++; M.log.push(`host ctr ${ctr} after ${s.lastRx}`); }
      s.lastRx = ctr;
      const data = fr.slice(16);
      if (data.length) { if (!(flags & 4)) M.log.push('data without DATA flag'); s.consumed += data.length; streamIn(s, data);
        if (512 + s.consumed - s.lastAdv >= 64) SEGQ.push(seg(s, 8)); } // advertise our window now and then
      else if (flags & 0x10) M.heartbeats = (M.heartbeats || 0) + 1;
    }
  }

  // ---- RSMC (amp side) ----
  let tx = CFG.startSeq, rx = CFG.startRx, hostAck = CFG.startSeq, started = false, inBuf = new Uint8Array(0), push = null, replyT = null;
  function frame(seq, ack, payload = new Uint8Array(0)) {
    const h = new Uint8Array(12); h[0] = h[1] = 0x55; h[3] = seq; h[4] = ack; h[5] = (ack + 8) & 255; h[6] = payload.length & 255; h[7] = payload.length >> 8;
    const pc = crc16(payload); h[8] = pc & 255; h[9] = pc >> 8; const hc = crc16(h); h[10] = hc & 255; h[11] = hc >> 8; return cat(h, payload);
  }
  function emitBytes(b) { // deliver in random pieces, sometimes with junk in front (the page must resync on 55 55)
    if (CFG.garbage && Math.random() < 0.05) b = cat(new Uint8Array([0x13, 0x55, 0x00, 0x99]), b);
    let o = 0; while (o < b.length) { const n = 1 + Math.floor(Math.random() * 64); const piece = b.slice(o, o + n); o += n; push && push(piece) }
  }
  function reply() { // the amp answers every frame from the host, with data when it has some
    replyT = null; if (!started || !M.open) return;
    if (SEGQ.length && ((tx - hostAck) & 255) < 7) {
      let p = new Uint8Array(0); // pack up to two BSP frames in one RSMC payload, each padded to 4 bytes
      while (SEGQ.length && p.length < 200) { let f = SEGQ.shift(); if (f.length % 4) f = cat(f, new Uint8Array(4 - f.length % 4)); p = cat(p, f) }
      tx = (tx + 1) & 255; emitBytes(frame(tx, rx, p));
    } else emitBytes(frame(tx, rx));
  }
  function rsmcIn() {
    for (;;) {
      let i = 0; while (i + 1 < inBuf.length && !(inBuf[i] === 0x55 && inBuf[i + 1] === 0x55)) i++;
      if (i) inBuf = inBuf.slice(i); if (inBuf.length < 12) return;
      const h = inBuf.slice(0, 12), given = h[10] | (h[11] << 8); h[10] = h[11] = 0;
      if (crc16(h) !== given) { M.bad++; inBuf = inBuf.slice(1); continue }
      const len = h[6] | (h[7] << 8); if (inBuf.length < 12 + len) return;
      const p = inBuf.slice(12, 12 + len); inBuf = inBuf.slice(12 + len);
      if (len && crc16(p) !== (h[8] | (h[9] << 8))) { M.bad++; continue }
      if (len % 4) M.log.push('payload not padded to 4');
      hostAck = h[4];
      if (len) { if (h[3] === ((rx + 1) & 255)) { rx = h[3]; bspIn(p) } else M.log.push(`host seq ${h[3]} expected ${(rx + 1) & 255}`) }
      if (!replyT) replyT = setTimeout(reply, 8);
    }
  }
  function hostWrite(chunk) {
    if (CFG.silent) return;
    if (CFG.junk) { push && push(new TextEncoder().encode('AT OK\r\n')); return }
    const b = new Uint8Array(chunk); const txt = new TextDecoder('latin1').decode(b);
    if (txt.startsWith('IAP x ')) { M.iap.push(txt); if (txt === 'IAP x START') started = true; if (txt === 'IAP x STOP') started = false; return }
    inBuf = cat(inBuf, b); rsmcIn();
  }

  // ---- fake Web Serial ----
  let opts = null;
  const port = {
    async open(o) { if (CFG.openFail) { const e = new Error("Failed to execute 'open' on 'SerialPort': Failed to open serial port."); e.name = 'NetworkError'; throw e } M.open = true; M.openOpts = o; },
    readable: null, writable: null,
    async close() { M.open = false; M.closed = true },
    getInfo() { return { bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' } }
  };
  const mkStreams = () => {
    port.readable = new ReadableStream({ start(c) { push = b => { try { c.enqueue(b) } catch {} } }, cancel() { push = null; M.cancelled = true } });
    port.writable = new WritableStream({ write(c) { hostWrite(c) } });
  };
  mkStreams();
  Object.defineProperty(navigator, 'serial', { configurable: true, value: {
    async requestPort(o) { M.requestOpts = o; if (CFG.cancel) { const e = new Error('No port selected by the user.'); e.name = 'NotFoundError'; throw e } if (M.closed) { M.closed = false; mkStreams(); started = false } return port },
    async getPorts() { return [] }
  } });
})();
