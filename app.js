'use strict';
/* N54 Monitor: BLE ELM327 dashboard for the BMW N54 (E9x 335i).
   Standard SAE J1979 mode 01 PIDs + user-defined BMW DME channels. */

const $ = (s) => document.querySelector(s);
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  boostU: 'psi', railU: 'bar', tempU: 'F', shift: 6500,
  warnCool: 112, warnRail: 30, warnBoost: 20, force: false, custom: [],
};
let S = { ...DEFAULTS };
try { S = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('n54set') || '{}') }; } catch {}
const saveS = () => { try { localStorage.setItem('n54set', JSON.stringify(S)); } catch {} };

// ---------------------------------------------------------------- live state (metric internally)
const V = { rpm: null, map: null, pre: null, iat: null, baro: 101.3, boostT: null, rail: null, cool: null,
  wg1: null, wg2: null, wg1c: null, wg2c: null };
const SRC = { rail: '–', wg: '–', boost: '–' };
const PK = {};
const V0 = { ...V };
function resetLive() {
  Object.assign(V, V0); Object.assign(SRC, { rail: '–', wg: '–', boost: '–' });
  for (const k in smooth) delete smooth[k];
  for (const k in fails) delete fails[k];
  for (const c of S.custom || []) c._fail = 0;
  mapMax = 0; mapMaxHits = 0;
  resetPeaks();
}
const resetPeaks = () => Object.assign(PK, { rpm: 0, boost: -99, boostCapped: false, cool: -99, railMin: Infinity });
resetPeaks();

// ---------------------------------------------------------------- terminal log
const termLog = [];
function log(msg, cls = '') {
  termLog.push([msg, cls]); if (termLog.length > 400) termLog.shift();
  const el = $('#termLog'); if (!el || $('#drawer').hidden) return;
  const d = document.createElement('div'); d.className = cls; d.textContent = msg; el.appendChild(d);
  while (el.childNodes.length > 400) el.firstChild.remove();
  el.scrollTop = el.scrollHeight;
}
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
function setStatus(txt, mode) {
  $('#statusText').textContent = txt;
  $('#dot').className = 'dot' + (mode ? ' ' + mode : '');
}

// ---------------------------------------------------------------- BLE transport
// Known service UUIDs used by BLE ELM327 clones and OBDLink/Vgate/Veepeak devices.
const BLE_SERVICES = [
  0xfff0, 0xffe0, 0x18f0, 0xffb0, 0xfee7, 0xbeef,
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '0000fff0-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip transparent UART
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART
];
class BleTransport {
  constructor() { this.onData = () => {}; this.onClose = () => {}; this.dec = new TextDecoder(); this.enc = new TextEncoder(); }
  async connect() {
    if (!navigator.bluetooth) throw new Error('This browser has no Web Bluetooth. Use Chrome on Android, or the Bluefy browser on iPhone.');
    this.dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
    this.dev.addEventListener('gattserverdisconnected', () => this.onClose());
    setStatus('Connecting to ' + (this.dev.name || 'adapter') + '…', 'busy');
    const gatt = await this.dev.gatt.connect();
    const services = await gatt.getPrimaryServices();
    let best = null;
    for (const svc of services) {
      let chars; try { chars = await svc.getCharacteristics(); } catch { continue; }
      const n = chars.find((c) => c.properties.notify || c.properties.indicate);
      const w = chars.find((c) => c.properties.writeWithoutResponse || c.properties.write);
      if (n && w) { best = { n, w, svc }; break; }
      if (!best && (n || w)) best = { n, w, svc, partial: true };
    }
    if (!best || !best.n || !best.w) throw new Error('No serial (notify+write) characteristic found on this adapter. Is it a BLE OBD adapter?');
    this.rx = best.n; this.tx = best.w;
    this.noResp = !!this.tx.properties.writeWithoutResponse;
    await this.rx.startNotifications();
    this.rx.addEventListener('characteristicvaluechanged', (e) => this.onData(this.dec.decode(e.target.value)));
    this.name = (this.dev.name || 'BLE adapter') + ' [' + best.svc.uuid.slice(4, 8) + ']';
  }
  async write(str) {
    const bytes = this.enc.encode(str);
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      if (this.noResp && this.tx.writeValueWithoutResponse) await this.tx.writeValueWithoutResponse(chunk);
      else if (this.tx.writeValueWithResponse) await this.tx.writeValueWithResponse(chunk);
      else await this.tx.writeValue(chunk);
    }
  }
  disconnect() { try { this.dev?.gatt?.disconnect(); } catch {} }
}


// ---------------------------------------------------------------- Native BLE transport (Android APK build)
const NATIVE = window.N54Native && window.N54Native.Capacitor.isNativePlatform() ? window.N54Native : null;
class NativeBleTransport {
  constructor() { this.onData = () => {}; this.onClose = () => {}; this.dec = new TextDecoder(); this.enc = new TextEncoder(); }
  async connect() {
    const { BleClient } = NATIVE;
    await BleClient.initialize();
    if (!(await BleClient.isEnabled())) { try { await BleClient.requestEnable(); } catch {} }
    const dev = await BleClient.requestDevice({});
    this.id = dev.deviceId;
    setStatus('Connecting to ' + (dev.name || dev.deviceId) + '…', 'busy');
    await BleClient.connect(this.id, () => this.onClose(), { timeout: 15000 });
    const services = await BleClient.getServices(this.id);
    let best = null;
    const rank = (svc) => (/^0000(180[0-9a-f]|18[0-9a-f]{2})-/.test(svc.uuid) && !/^000018f0/.test(svc.uuid) ? 1 : 0); // skip standard GATT/GAP-type services first
    for (const svc of [...services].sort((a, b) => rank(a) - rank(b))) {
      const n = svc.characteristics.find((c) => c.properties.notify || c.properties.indicate);
      const w = svc.characteristics.find((c) => c.properties.writeWithoutResponse || c.properties.write);
      if (n && w) { best = { svc: svc.uuid, n: n.uuid, w: w.uuid, noResp: !!w.properties.writeWithoutResponse }; break; }
    }
    if (!best) throw new Error('No serial (notify+write) characteristic found. Services: ' + services.map((s) => s.uuid.slice(4, 8)).join(','));
    this.b = best;
    await BleClient.startNotifications(this.id, best.svc, best.n, (dv) => this.onData(this.dec.decode(dv)));
    this.name = (dev.name || 'BLE adapter') + ' [' + best.svc.slice(4, 8) + ']';
  }
  async write(str) {
    const { BleClient } = NATIVE; const bytes = this.enc.encode(str);
    for (let i = 0; i < bytes.length; i += 20) {
      const dv = new DataView(bytes.slice(i, i + 20).buffer);
      if (this.b.noResp) await BleClient.writeWithoutResponse(this.id, this.b.svc, this.b.w, dv);
      else await BleClient.write(this.id, this.b.svc, this.b.w, dv);
    }
  }
  disconnect() { if (this.id) NATIVE.BleClient.disconnect(this.id).catch(() => {}); }
}

// ---------------------------------------------------------------- Demo transport (simulated N54 + ELM327)
class DemoTransport {
  constructor() { this.onData = () => {}; this.onClose = () => {}; this.name = 'Demo simulator'; this.t0 = performance.now(); this.cool = 40; }
  async connect() {}
  disconnect() { this.onClose(); }
  sim() {
    const t = (performance.now() - this.t0) / 1000;
    const cyc = t % 14; // idle 4s, pull 6s, decel 4s
    let rpm, load;
    if (cyc < 4) { rpm = 750 + Math.sin(t * 3) * 15; load = 0.1; }
    else if (cyc < 10) { const p = (cyc - 4) / 6; rpm = 2000 + p * 4900; load = 1; }
    else { rpm = 6900 - (cyc - 10) / 4 * 6100; load = 0.05; }
    this.cool = Math.min(98, this.cool + 0.05);
    const spool = load > 0.5 ? Math.min(1, (rpm - 1800) / 1200) : 0;
    const boostKpa = spool * 62 * (1 - Math.max(0, rpm - 5500) / 4000) + (Math.random() - 0.5) * 3; // ~9 psi stock-ish
    const tgt = load > 0.5 ? 62 * (1 - Math.max(0, rpm - 5500) / 4000) : 0;
    const rail = load > 0.5 ? 19000 + Math.random() * 800 - (rpm > 6000 ? 4000 : 0) : 5000 + Math.random() * 200; // kPa gauge
    const wgc = load > 0.5 ? 60 + spool * 25 : 10; const wga = wgc - 4 + Math.random() * 3;
    return { rpm, map: 101 + boostKpa, tgt: 101 + tgt, rail, cool: this.cool, wgc, wga };
  }
  write(str) {
    let cmd = str.trim().toUpperCase().replace(/\s/g, '');
    if (/^01[0-9A-F]{2}[1-9]$/.test(cmd)) {
      if (/nodigit/.test(location.search)) { setTimeout(() => this.onData('?\r\r>'), 15); return; }
      cmd = cmd.slice(0, 4);
      if (/cap/.test(location.search) && ['010B', '0123'].includes(cmd)) { setTimeout(() => this.onData('7F0112\r\r>'), 15); return; }
    }
    let r = 'OK';
    const s = this.sim();
    const b = (n) => hex2(Math.max(0, Math.min(255, Math.round(n))));
    const w = (n) => { n = Math.max(0, Math.min(65535, Math.round(n))); return hex2(n >> 8) + hex2(n & 255); };
    const SUP = new Set([0x05, 0x0b, 0x0c, 0x0d, 0x11, 0x20, 0x23, 0x33, 0x40, 0x60, 0x70, 0x72]);
    if (/cap/.test(location.search)) [0x33, 0x70, 0x72].forEach((x) => SUP.delete(x)); // like the user's 2007 335i
    const bitmap = (base) => { let v = 0; for (let i = 1; i <= 32; i++) if (SUP.has(base + i)) v |= 1 << (32 - i); return (v >>> 0).toString(16).toUpperCase().padStart(8, '0'); };
    const p29 = /p29/.test(location.search);
    if (cmd === 'ATH1') this.h1 = true; else if (cmd === 'ATH0') this.h1 = false;
    if (cmd.startsWith('ATSH')) this.hdr = cmd.slice(4);
    const kl = /kline/.test(location.search);
    const bcast = !this.hdr || this.hdr === (p29 ? 'DB33F1' : '7DF') || (kl && /^C[0-9A-F]33F1$/.test(this.hdr)) ;
    const toDme = bcast || (!/nodme/.test(location.search) && this.hdr === (p29 ? 'DA10F1' : '7E0'));
    if (cmd === 'ATZ' || cmd === 'ATWS') this.hdr = undefined;
    if (this.hdr && /12F1$/.test(this.hdr) && /^(21|22|2C|30)/.test(cmd) && /dmeok/.test(location.search)) {
      // MSD80 measurement IDs (hPa / 0.0390625, % * 65536/100)
      const hp = (kpa) => w(kpa * 10 / 0.0390625), pc = (x) => w(x * 655.36);
      const mw = { '5A2D': hp(s.rpm < 1000 ? 35 : s.map), '5A2C': hp(Math.max(98.3, s.map)), '5AB0': hp(s.tgt), '5AAB': pc(s.wgc), '5AAC': pc(s.wgc + 2), '5801': b(101), '5A2F': w(s.rail / 0.53067) };
      let rr;
      if (cmd.startsWith('22') && mw[cmd.slice(2)] && !/no22/.test(location.search)) rr = '62' + cmd.slice(2) + mw[cmd.slice(2)];
      else if (cmd.startsWith('22') && /no22/.test(location.search)) rr = '7F2212';
      else if (cmd === '301901') rr = '701901' + mw['5A2C'] + mw['5A2D'] + '02AB';
      else if (cmd === '30B601') rr = '70B601' + mw['5AAB'];
      else if (cmd === '30B701') rr = '70B701' + mw['5AAC'];
      else if (cmd === '2CF004') { this.ddli = []; rr = '6CF0'; }
      else if (/^2CF002/.test(cmd) && /one/.test(location.search) && (this.ddli || []).length) rr = '7F2C50';
      else if (/^2CF002/.test(cmd) && mw[cmd.slice(10, 14)]) { (this.ddli ||= []).push(cmd.slice(10, 14)); rr = '6CF0'; }
      else if (cmd === '21F0') rr = this.ddli && this.ddli.length ? '61F0' + this.ddli.map((k) => mw[k]).join('') : '7F2122';
      else if (/^(21|22|2C|30)/.test(cmd) && !/^(2101|2105|2110|212A)$/.test(cmd)) rr = '7F' + cmd.slice(0, 2) + (cmd.startsWith('21') ? '12' : '31');
      if (rr) { setTimeout(() => this.onData(rr + '\r\r>'), 12); return; }
    }
    if (this.hdr && /12F1$/.test(this.hdr) && /^(21|22)/.test(cmd)) {
      const ok = /dmeok/.test(location.search), sid = cmd.slice(0, 2), id = cmd.slice(2);
      const mbar = Math.round(s.map * 10), w = hex2(mbar >> 8) + hex2(mbar & 255);
      const blocks = { '2101': '0012AB', '2105': '03E8' + w + '1F40', '2110': '00', '212A': w + '0BB8' };
      const rr = !ok ? 'NO DATA' : blocks[sid + id] ? hex2(parseInt(sid, 16) + 0x40) + id + blocks[sid + id] : '7F' + sid + (sid === '21' ? '12' : '31');
      setTimeout(() => this.onData(rr + '\r\r>'), 10); return;
    }
    if (this.hdr && /12F1$/.test(this.hdr) && /^(3E|1A)/.test(cmd)) {
      const ok = /dmeok/.test(location.search);
      const rr = !ok ? 'NO DATA' : cmd === '3E' ? '7E' : cmd === '1A80' ? '5A80' + [...'7551234'].map((c) => hex2(c.charCodeAt(0))).join('') : '7F1A12';
      setTimeout(() => this.onData(rr + '\r\r>'), 20); return;
    }
    if (cmd === 'ATZ' || cmd === 'ATWS') r = '\r\rELM327 v1.5';
    else if (cmd === 'ATI') r = 'ELM327 v1.5';
    else if (cmd === 'ATRV') r = (13.9 + Math.random() * 0.2).toFixed(1) + 'V';
    else if (cmd === 'ATDPN') r = p29 ? 'A7' : kl ? 'A5' : 'A6';
    else if (cmd === 'ATDP') r = 'AUTO, ISO 15765-4 (CAN 11/500)';
    else if (cmd.startsWith('AT')) r = 'OK';
    else if (/^01(00|20|40|60)$/.test(cmd)) r = '41' + cmd.slice(2) + bitmap(parseInt(cmd.slice(2), 16));
    else if (cmd === '010C') r = '410C' + w(s.rpm * 4);
    else if (cmd === '0105') r = '4105' + b(s.cool + 40);
    else if (cmd === '010B') r = '410B' + b(/cap/.test(location.search) ? Math.min(120, s.map) : s.map);
    else if (cmd === '0133') r = '413365';
    else if (cmd === '0123') r = '4123' + w(s.rail / 10);
    else if (cmd === '0170') r = '4170' + '03' + w(s.tgt * 32) + w(s.map * 32) + '0000' + '0000' + '00';
    else if (cmd === '0172') r = '4172' + '0F' + b(s.wgc * 2.55) + b(s.wga * 2.55) + b(s.wgc * 2.55) + b((s.wga + 1) * 2.55);
    else r = 'NO DATA';
    if (/^41/.test(r) && !toDme) r = 'NO DATA';
    if (/^41/.test(r)) {
      const tcu = cmd === '0100' && bcast ? (this.h1 ? (p29 ? '18DAF11806' : '7E906') : '') + '410088180000' : null;
      if (this.h1) r = (p29 ? '18DAF110' : '7E8') + hex2(r.length / 2) + r;
      if (tcu) r = tcu + '\r' + r; // transmission answers first, like a real E9x
    }
    setTimeout(() => this.onData(r + '\r\r>'), 15 + Math.random() * 15);
  }
}

// ---------------------------------------------------------------- ELM327 protocol driver
class Elm {
  constructor(tr) {
    this.tr = tr; this.buf = ''; this.pending = null; this.q = Promise.resolve();
    tr.onData = (s) => this.onData(s);
  }
  send(cmd, timeout = 1500) {
    const p = this.q.then(() => this._send(cmd, timeout));
    this.q = p.catch(() => {});
    return p;
  }
  _send(cmd, timeout) {
    return new Promise((res, rej) => {
      this.buf = '';
      this.pending = { res, rej, cmd };
      this.timer = setTimeout(() => { this.pending = null; rej(new Error('timeout: ' + cmd)); }, timeout);
      if ($('#termVerbose')?.checked) log('> ' + cmd, 'tx');
      Promise.resolve(this.tr.write(cmd + '\r')).catch((e) => { clearTimeout(this.timer); this.pending = null; rej(e); });
    });
  }
  onData(s) {
    this.buf += s;
    const i = this.buf.indexOf('>');
    if (i < 0 || !this.pending) return;
    const raw = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
    clearTimeout(this.timer);
    const p = this.pending; this.pending = null;
    const lines = raw.replace(/\0/g, '').split(/[\r\n]+/).map((l) => l.trim())
      .filter((l) => l && l !== p.cmd && !/^SEARCHING/i.test(l) && !/^BUS INIT/i.test(l));
    if ($('#termVerbose')?.checked) log(lines.join(' | '));
    p.res(lines);
  }
}
const ELM_ERR = /NO DATA|\?|ERROR|STOPPED|UNABLE|BUFFER FULL|NO RESPONSE|BUS BUSY|FB ERROR|DATA ERROR/i;

// Extract data bytes that follow `prefix` (e.g. "410C") from an ELM response (handles multi-frame "0:" lines).
function bytesAfter(lines, prefix) {
  const norm = lines.map((l) => l.replace(/\s/g, '').toUpperCase());
  for (const l of norm) {
    const i = l.indexOf(prefix);
    if (i >= 0 && !/^[0-9A-F]:/.test(l)) return toBytes(l.slice(i + prefix.length));
  }
  const joined = norm.filter((l) => !/^[0-9A-F]{3}$/.test(l)).map((l) => l.replace(/^[0-9A-F]:/, '')).join('');
  const i = joined.indexOf(prefix);
  return i >= 0 ? toBytes(joined.slice(i + prefix.length)) : null;
}
const toBytes = (h) => { const out = []; for (let i = 0; i + 1 < h.length; i += 2) { const v = parseInt(h.substr(i, 2), 16); if (isNaN(v)) break; out.push(v); } return out; };

// ---------------------------------------------------------------- PID definitions (SAE J1979 mode 01)
const PIDS = {
  0x0c: { n: 'RPM', f: (d) => { V.rpm = (d[0] * 256 + d[1]) / 4; } },
  0x05: { n: 'Coolant', f: (d) => { V.cool = d[0] - 40; } },
  0x0b: { n: 'MAP', f: (d) => { V.map = d[0]; SRC.boost = 'MAP'; noteMap(d[0]); } },
  0x33: { n: 'Baro', f: (d) => { if (d[0] > 50) V.baro = d[0]; } },
  0x87: { n: 'MAP ext', f: (d) => { if (d[0] & 1) { V.map = (d[1] * 256 + d[2]) / 32; SRC.boost = 'MAP+'; } } },
  0x70: { n: 'Boost ctl', f: (d) => {
    if (d[0] & 1) V.boostT = (d[1] * 256 + d[2]) * 0.03125;
    if (d[0] & 2) { V.map = (d[3] * 256 + d[4]) * 0.03125; SRC.boost = 'PID70'; }
  } },
  0x59: { n: 'Rail abs', f: (d) => { V.rail = (d[0] * 256 + d[1]) * 10 - V.baro; SRC.rail = 'PID59'; } },
  0x23: { n: 'Rail gauge', f: (d) => { if (SRC.rail !== 'PID59') { V.rail = (d[0] * 256 + d[1]) * 10; SRC.rail = 'PID23'; } } },
  0x72: { n: 'Wastegate', f: (d) => {
    if (d[0] & 1) V.wg1c = d[1] * 100 / 255; if (d[0] & 2) V.wg1 = d[2] * 100 / 255;
    if (d[0] & 4) V.wg2c = d[3] * 100 / 255; if (d[0] & 8) V.wg2 = d[4] * 100 / 255;
    SRC.wg = 'PID72';
  } },
};
let sup = new Set();
let respDigit = '', slowPid = new Set(); // '1' = ELM returns after the first reply instead of waiting for more modules
// Some DMEs (e.g. the N54's MSD80) clamp PID 0B: it flat-lines at one value under boost. Learn that ceiling.
let mapMax = 0, mapMaxHits = 0;
function noteMap(v) {
  if (S.mapCap && v > S.mapCap) { S.mapCap = 0; saveS(); } // saw a higher value: it isn't a cap
  if (v < V.baro + 5) return;
  if (v > mapMax) { mapMax = v; mapMaxHits = 1; } else if (v === mapMax) mapMaxHits++;
  if (mapMaxHits >= 3 && S.mapCap !== mapMax) { S.mapCap = mapMax; saveS(); log('MAP PID appears capped at ' + mapMax + ' kPa'); }
}
const boostCapped = () => SRC.boost === 'MAP' && S.mapCap > 0 && V.map != null && V.map >= S.mapCap;
const fails = {};

// ---------------------------------------------------------------- connection lifecycle
let tr = null, elm = null, running = false, wakeLock = null, pollP = null;

async function start(demo) {
  if (running || tr) { stop(); return; }
  resetLive();
  tr = demo ? new DemoTransport() : NATIVE ? new NativeBleTransport() : new BleTransport();
  try {
    setStatus(demo ? 'Starting demo…' : 'Pick your OBD adapter…', 'busy');
    await tr.connect();
    tr.onClose = () => { if (tr) { toast('Adapter disconnected'); stop(); } };
    elm = new Elm(tr);
    $('#infoAdapter').textContent = tr.name;
    await initElm();
    running = true;
    $('#btnConnect').textContent = 'Disconnect';
    $('#btnDemo').disabled = true;
    await getWake();
    pollP = pollLoop();
  } catch (e) {
    log('ERROR ' + e.message, 'err');
    if (e.name !== 'NotFoundError' && !/cancel/i.test(e.message)) toast(e.message, 6000);
    stop();
  }
}
function stop() {
  running = false;
  const t = tr; tr = null; elm = null;
  try { t?.disconnect(); } catch {}
  wakeLock?.release?.().catch(() => {}); wakeLock = null;
  $('#btnConnect').textContent = 'Connect';
  $('#btnDemo').disabled = false;
  setStatus('Disconnected');
  $('#hz').textContent = '0.0';
}

async function getWake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => (wakeLock = null)); } catch {}
}
async function initElm() {
  setStatus('Initialising ELM327…', 'busy');
  try { await elm.send('ATZ', 3000); } catch { await elm.send('ATWS', 3000).catch(() => {}); }
  const ver = await elm.send('ATI').catch(() => []);
  $('#infoElm').textContent = ver.join(' ') || '?';
  for (const c of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATAT2', 'ATSP0']) await elm.send(c).catch(() => {});
  setStatus('Searching for ECU…', 'busy');
  let r = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await elm.send('0100', 10000).catch(() => ['ERROR']);
    if (bytesAfter(r, '4100')) break;
    if (attempt === 1) await elm.send('ATSP6').catch(() => {}); // E9x OBD = ISO 15765-4 CAN 11-bit 500k
  }
  if (!bytesAfter(r, '4100')) throw new Error('ECU did not answer (' + r.join(' ') + '). Ignition on? Adapter fully seated?');
  // Several modules (DME, transmission, …) answer the broadcast. Find the DME and address it directly,
  // for 11-bit (7E0 → 7E8) or 29-bit (18DA10F1 → 18DAF110) CAN. Never leave a header in place unless it's verified.
  const dpn = (await elm.send('ATDPN').catch(() => [''])).join('').replace(/^A/i, '').trim();
  const is29 = ['7', '9'].includes(dpn);
  const BCAST = is29 ? { header: 'DB33F1', cp: '18', cea: '', cra: '' } : { header: '7DF', cea: '', cra: '' };
  const DME = is29 ? { header: 'DA10F1', cp: '18', cea: '', cra: '18DAF110' } : { header: '7E0', cea: '', cra: '7E8' };
  rawHdr = null; ddliOk = false; if (S.dme) S.dme._fail = 0;
  STD_HDR = BCAST_HDR = BCAST; curHdr = hdrKey(BCAST); ceaOn = false; craOn = false; // the adapter is on its default broadcast header right now
  await elm.send('ATH1').catch(() => {});
  const rh = await elm.send('0100', 3000).catch(() => []);
  await elm.send('ATH0').catch(() => {});
  log('Protocol ' + (dpn || '?') + (is29 ? ' (29-bit)' : ' (11-bit)') + '. Header test raw: ' + rh.join(' | '));
  const heads = rh.map((l) => l.replace(/\s/g, '').toUpperCase()).filter((l) => /4100/.test(l));
  ecus = [...new Set(heads.map((l) => (is29 ? l.slice(0, 8) : l.slice(0, 3))).filter((h) => /^(7E[8-F]|18DAF1[0-9A-F]{2})$/.test(h)))];
  // Leave the adapter's addressing alone for standard PIDs: changing headers/filters on some adapters
  // (e.g. vLinker) cannot be undone reliably and silences every request. Union of all modules' answers is used.
  log('Modules answering: ' + (ecus.join(', ') || 'unknown'));
  $('#infoProto').textContent = (await elm.send('ATDP').catch(() => ['?'])).join(' ');
  $('#infoVolt').textContent = (await elm.send('ATRV').catch(() => ['?'])).join(' ');
  sup = new Set();
  for (const base of [0x00, 0x20, 0x40, 0x60, 0x80]) {
    if (base && !sup.has(base)) break;
    const lines = await elm.send('01' + hex2(base), 3000).catch(() => []);
    let any = false;
    for (const l of lines) { // OR together every module's answer (only the DME answers once 7E0 is selected)
      const d = bytesAfter([l], '41' + hex2(base));
      if (!d || d.length < 4) continue;
      any = true;
      for (let i = 0; i < 32; i++) if (d[i >> 3] & (0x80 >> (i & 7))) sup.add(base + i + 1);
    }
    if (!any) break;
  }
  const want = Object.keys(PIDS).map(Number);
  const has = want.filter((p) => sup.has(p)).map((p) => hex2(p) + ' ' + PIDS[p].n);
  const miss = want.filter((p) => !sup.has(p)).map((p) => hex2(p) + ' ' + PIDS[p].n);
  $('#supportInfo').textContent = 'Modules: ' + (ecus.join(', ') || '?') + (STD_HDR.cra ? ' (using DME ' + STD_HDR.cra + ')' : ' (broadcast)') + '. ECU supports: ' + (has.join(', ') || 'none') + '. Not reported: ' + (miss.join(', ') || 'none') + '.';
  log('Supported PIDs: ' + [...sup].map(hex2).join(' '));
  if (!sup.has(0x23) && !sup.has(0x59) && !customFor('rail')) toast('ECU does not report a standard rail-pressure PID. Add a BMW DME channel in Menu → BMW DME.', 7000);
  // Speed: ask the adapter to stop after the first reply (both the DME and transmission answer some PIDs,
  // and by default the adapter waits to see whether more modules reply). Only used if the adapter accepts it.
  respDigit = ''; slowPid = new Set();
  const fastTest = await elm.send('010C1', 2000).catch(() => []);
  if (bytesAfter(fastTest, '410C') && !fastTest.some((l) => /\?/.test(l))) { respDigit = '1'; log('Fast mode: on'); }
  else log('Fast mode: not supported by adapter (' + fastTest.join(' ') + ')');
  setStatus('Connected · ' + tr.name, 'on');
}

const usable = (p) => (S.force || sup.has(p)) && (fails[p] || 0) < 5;
const customFor = (target) => (S.custom || []).find((c) => c.target === target && c.request);

async function readPid(pid) {
  const h = hex2(pid);
  try {
    const fast = respDigit && !slowPid.has(pid);
    let r = await elm.send('01' + h + (fast ? respDigit : ''), 1200);
    let d = bytesAfter(r, '41' + h);
    if ((!d || !d.length) && fast) {
      // Another module (e.g. the transmission) replied first, often with a 'not supported' 7F, so the adapter
      // stopped before the DME answered. Use normal mode for this PID from now on.
      slowPid.add(pid); log('PID ' + h + ': fast mode got "' + r.join(' ') + '", using normal mode');
      r = await elm.send('01' + h, 1200); d = bytesAfter(r, '41' + h);
    }
    if (!d || !d.length) { fails[pid] = (fails[pid] || 0) + 1; return; }
    fails[pid] = 0; PIDS[pid].f(d);
  } catch (e) { fails[pid] = (fails[pid] || 0) + 1; }
}

// BMW DME custom channels: switch headers, query, restore.
let curHdr = null, ceaOn = false, craOn = false;
const hdrKey = (c) => [c.cp, c.header, c.cea, c.cra].join('|');
async function setHeader(c) {
  const key = hdrKey(c);
  if (key === curHdr) return;
  if (c.cp) await elm.send('ATCP' + c.cp).catch(() => {});
  if (c.header) await elm.send('ATSH' + c.header).catch(() => {});
  if (c.cea || ceaOn) { await elm.send(c.cea ? 'ATCEA' + c.cea : 'ATCEA').catch(() => {}); ceaOn = !!c.cea; }
  if (c.cra || craOn) { await elm.send(c.cra ? 'ATCRA' + c.cra : 'ATAR').catch(() => {}); craOn = !!c.cra; }
  if (c.fcsh) { await elm.send('ATFCSH' + c.fcsh).catch(() => {}); await elm.send('ATFCSD' + (c.fcsd || '300000')).catch(() => {}); await elm.send('ATFCSM1').catch(() => {}); }
  curHdr = key;
}
let STD_HDR = { header: '7DF', cea: '', cra: '' }, BCAST_HDR = STD_HDR;
let ecus = [];
const compiled = new Map();
async function readCustom(c) {
  await setHeader(c);
  const req = c.request.replace(/\s/g, '').toUpperCase();
  const expect = hex2((parseInt(req.slice(0, 2), 16) + 0x40) & 0xff) + req.slice(2);
  try {
    const r = await elm.send(req, c.timeout || 1500);
    if (r.some((l) => ELM_ERR.test(l))) { c._fail = (c._fail || 0) + 1; return; }
    const d = bytesAfter(r, expect); if (!d) { c._fail = (c._fail || 0) + 1; return; }
    let fn = compiled.get(c.formula);
    if (!fn) { fn = new Function('A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'bytes', 'return (' + c.formula + ');'); compiled.set(c.formula, fn); }
    const v = fn(...d.slice(0, 8), d);
    if (!Number.isFinite(v)) return;
    c._fail = 0;
    switch (c.target) {
      case 'rpm': V.rpm = v; break;
      case 'boost': V.map = v; SRC.boost = 'DME'; break;
      case 'boostTarget': V.boostT = v; break;
      case 'rail': V.rail = v; SRC.rail = 'DME'; break;
      case 'coolant': V.cool = v; break;
      case 'wg1': V.wg1 = v; SRC.wg = 'DME'; break;
      case 'wg2': V.wg2 = v; SRC.wg = 'DME'; break;
      case 'wg1c': V.wg1c = v; break;
      case 'wg2c': V.wg2c = v; break;
    }
  } catch (e) { c._fail = (c._fail || 0) + 1; }
}

async function pollLoop() {
  let n = 0, cycles = 0, tHz = performance.now();
  while (running && elm) {
    const custom = (S.custom || []).filter((c) => c.request && (c._fail || 0) < 8);
    const ct = new Set(custom.map((c) => c.target));
    const live = S.dme && (S.dme._fail || 0) < 6;
    const fast = [];
    if (!ct.has('rpm')) fast.push(0x0c);
    if (live) { /* boost, target and wastegates come from the DME */ }
    else if (!ct.has('boost')) { if (usable(0x70)) fast.push(0x70); else if (usable(0x87)) fast.push(0x87); else fast.push(0x0b); }
    if (!ct.has('rail') && !liveRail() && !(live && n % 2)) { if (usable(0x59)) fast.push(0x59); else if (usable(0x23)) fast.push(0x23); }
    if (!live && !ct.has('wg1') && usable(0x72)) fast.push(0x72);
    const slow = [];
    if (!ct.has('coolant')) slow.push(0x05);
    if (!live && usable(0x33)) slow.push(0x33);

    if (live) await stdHeader();
    else if (curHdr !== hdrKey(STD_HDR) && curHdr !== null) await setHeader(STD_HDR);
    for (const p of fast) { if (!running) return; await readPid(p); }
    if (n % 12 === 0) for (const p of slow) { if (!running) return; await readPid(p); }
    if (live) { await readLive(); if ((S.dme._fail || 0) === 6) log('DME live values stopped answering, back to standard OBD', 'err'); }
    if (custom.length) for (const c of custom) { if (!running) return; await readCustom(c); }

    // Safety net: if the directly-addressed DME stops answering RPM, go back to broadcast.
    if ((fails[0x0c] || 0) >= 4 && respDigit) {
      log('No answers in fast mode, turning it off', 'err'); respDigit = ''; fails[0x0c] = 0;
    }
    if ((fails[0x0c] || 0) >= 4 && STD_HDR !== BCAST_HDR) {
      log('No answers on ' + STD_HDR.header + ', reverting to broadcast', 'err');
      STD_HDR = BCAST_HDR; fails[0x0c] = 0; curHdr = null;
    }
    sample();
    n++; cycles++;
    const now = performance.now();
    if (now - tHz > 1000) { $('#hz').textContent = (cycles * 1000 / (now - tHz)).toFixed(1); cycles = 0; tHz = now; }
  }
}

// ---------------------------------------------------------------- DME live values (MSD80, read-only)
// From BMW's MSD80 job description. Pressures: hPa = raw * 0.0390625. Wastegate PWM: % = raw * 100/65536.
// On the user's 2007 MSD80 (K-line): 22xxxx is refused, but the status jobs (30 xx 01 = report current state) answer.
const P16 = (d, i) => d[i] * 256 + d[i + 1];
const JOBS = {
  sdf2: { req: '301901', n: 'STATUS_SDF2 boost', len: 4, f: (d) => {
    V.pre = P16(d, 0) * 0.00390625; V.map = P16(d, 2) * 0.00390625; SRC.boost = 'DME';
    if (d.length >= 6) { const t = P16(d, 4); V.iat = (t > 32767 ? t - 65536 : t) / 10; }
    // closed throttle at idle / engine off: pre-throttle pressure = atmospheric
    if ((V.rpm || 0) < 1100 && V.map < 75 && V.pre > 60 && V.pre < 110) V.baro = V.baro + (V.pre - V.baro) * 0.3;
    else if ((V.rpm || 0) < 50 && V.pre > 60 && V.pre < 110) V.baro = V.pre;
  }, show: (d) => 'pre-throttle ' + (P16(d, 0) * 0.0390625).toFixed(0) + ' hPa, manifold ' + (P16(d, 2) * 0.0390625).toFixed(0) + ' hPa' +
    (d.length >= 6 ? ', intake ' + (((P16(d, 4) > 32767 ? P16(d, 4) - 65536 : P16(d, 4))) / 10).toFixed(1) + ' °C' : '') },
  lds1: { req: '30B601', n: 'wastegate 1', len: 2, f: (d) => { V.wg1 = P16(d, 0) * 100 / 65536; SRC.wg = 'DME'; }, show: (d) => (P16(d, 0) * 100 / 65536).toFixed(1) + ' %' },
  lds2: { req: '30B701', n: 'wastegate 2', len: 2, f: (d) => { V.wg2 = P16(d, 0) * 100 / 65536; SRC.wg = 'DME'; }, show: (d) => (P16(d, 0) * 100 / 65536).toFixed(1) + ' %' },
};
const kwpHdr = (req) => hex2(0x80 + req.length / 2) + '12F1';
let rawHdr = null; // header set by kwp(); null = unknown
async function kwp(req, ms = 1500) {
  const h = kwpHdr(req);
  if (rawHdr !== h) { await elm.send('ATSH' + h).catch(() => {}); rawHdr = h; curHdr = null; }
  const r = await elm.send(req, ms).catch(() => []);
  return r.map((l) => l.replace(/\s/g, '').toUpperCase()).filter((l) => /^[0-9A-F]+$/.test(l)).join('');
}
const kwpData = (hexs, pos) => (hexs.includes(pos) ? toBytes(hexs.slice(hexs.indexOf(pos) + pos.length)) : null);
const kwpNrc = (hexs, sid) => { const i = hexs.indexOf('7F' + sid); return i >= 0 ? hexs.slice(i + 4, i + 6) : null; };
const descr = (hexs, sid) => { const c = kwpNrc(hexs, sid); return c ? 'refused ' + c + ' (' + (NRC[c] || '?') + ')' : hexs ? 'answer ' + hexs : 'no answer'; };
async function runJob(j) {
  const h = await kwp(j.req);
  const d = kwpData(h, hex2(parseInt(j.req.slice(0, 2), 16) + 0x40) + j.req.slice(2));
  return { h, d: d && d.length >= j.len ? d : null };
}
// Target boost (5AB0) through a one-entry dynamically defined local identifier F0 (temporary, cleared at ignition off).
async function ddliDefineTarget(say = () => {}) {
  let h = await kwp('2CF004'); say('clear F0: ' + (h.includes('6CF0') ? 'ok' : descr(h, '2C')));
  h = await kwp('2CF00201025AB001'); say('define F0 = 5AB0 target: ' + (h.includes('6CF0') ? 'ok' : descr(h, '2C')));
  return h.includes('6CF0');
}
async function readTarget() {
  const d = kwpData(await kwp('21F0'), '61F0');
  if (!d || d.length < 2) return false;
  V.boostT = P16(d, 0) * 0.00390625; return true;
}
// Several values in one F0 block (one request instead of four). Entries the DME refuses are skipped.
const BLK = [
  { id: '5AB0', n: 'target', f: (r) => { V.boostT = r * 0.00390625; } },
  { id: '5AAB', n: 'wastegate 1', f: (r) => { V.wg1 = r * 100 / 65536; SRC.wg = 'DME'; } },
  { id: '5AAC', n: 'wastegate 2', f: (r) => { V.wg2 = r * 100 / 65536; SRC.wg = 'DME'; } },
  { id: '5A2F', n: 'rail', f: (r) => { V.rail = r * 0.53067216873168945; SRC.rail = 'DME'; } },
];
async function defineBlock(ids, byIndex) {
  await kwp('2CF004');
  const got = []; let pos = 1;
  for (const id of ids) {
    const h = await kwp('2CF002' + hex2(byIndex ? got.length + 1 : pos) + '02' + id + '01');
    if (h.includes('6CF0')) { got.push(id); pos += 2; } else log('[live] block entry ' + id + ': ' + descr(h, '2C'));
  }
  if (!got.length) return null;
  const d = kwpData(await kwp('21F0'), '61F0');
  if (!d || d.length < got.length * 2) { log('[live] block read: ' + (d ? d.length + ' bytes for ' + got.length + ' entries' : 'no data')); return null; }
  return got;
}
async function setupBlock(L) {
  let got = await defineBlock(BLK.map((b) => b.id), false);
  if (got && got.length === 1) { const g2 = await defineBlock(BLK.map((b) => b.id), true); if (g2 && g2.length > 1) { got = g2; L.blockIdx = true; } else got = await defineBlock(['5AB0'], false); }
  L.block = got || []; saveS();
  log('[live] F0 block: ' + (L.block.join(' ') || 'none') + (L.blockIdx ? ' (by index)' : ''));
  return got;
}
async function readBlock(L) {
  const d = kwpData(await kwp('21F0'), '61F0');
  if (!d || d.length < L.block.length * 2) return false;
  L.block.forEach((id, i) => BLK.find((b) => b.id === id).f(P16(d, i * 2)));
  return true;
}
let ddliOk = false, liveN = 0, liveCyc = 0;
async function readLive() {
  const L = S.dme; if (!L) return;
  try {
    const r = await runJob(JOBS.sdf2);
    if (r.d) { JOBS.sdf2.f(r.d); L._fail = 0; } else L._fail = (L._fail || 0) + 1;
    if (L.block === undefined) { await setupBlock(L); ddliOk = !!(L.block && L.block.length); }
    if (L.block && L.block.length) {
      if (!ddliOk) ddliOk = !!(await defineBlock(L.block, !!L.blockIdx));
      if (ddliOk && !(await readBlock(L))) ddliOk = false;
      const extra = liveCyc++ % 3 === 2;
      if (L.wg && extra && !L.block.includes('5AAB')) for (const j of [JOBS.lds1, JOBS.lds2]) { const x = await runJob(j); if (x.d) j.f(x.d); }
    } else if (L.wg && liveCyc++ % 3 === 2) for (const j of [JOBS.lds1, JOBS.lds2]) { const x = await runJob(j); if (x.d) j.f(x.d); }
  } catch { L._fail = (L._fail || 0) + 1; }
}
const liveRail = () => S.dme && S.dme.block && S.dme.block.includes('5A2F') && (S.dme._fail || 0) < 6;
// Header for standard PIDs while DME live is on.
async function stdHeader() {
  const want = S.dme && S.dme.std;
  if (want && rawHdr !== want) { await elm.send('ATSH' + want).catch(() => {}); rawHdr = want; }
}

async function findLive() {
  const out = $('#liveResult'); out.textContent = '';
  const say = (m) => { out.textContent += m + '\n'; out.scrollTop = out.scrollHeight; log('[live] ' + m); };
  if (!elm || !running) { say('Connect to the car first, engine idling.'); return; }
  $('#btnLive').disabled = true;
  await pauseGauges('Finding live boost…');
  rawHdr = null;
  let boostOk = false, wg = false, tgt = false, std = null;
  try {
    const r = await runJob(JOBS.sdf2);
    if (r.d) {
      say('Boost (30 19 01): ' + r.d.map(hex2).join(' ') + ' → ' + JOBS.sdf2.show(r.d));
      const pre = P16(r.d, 0) * 0.00390625, man = P16(r.d, 2) * 0.00390625;
      boostOk = man > 15 && man < 300 && pre > 60 && pre < 300;
      if (boostOk) { V.baro = pre < 110 && man < 75 ? pre : V.baro; JOBS.sdf2.f(r.d); }
    } else say('Boost (30 19 01): ' + descr(r.h, '30'));
    for (const j of [JOBS.lds1, JOBS.lds2]) {
      const x = await runJob(j);
      say(j.n + ' (' + j.req.slice(0, 2) + ' ' + j.req.slice(2, 4) + ' 01): ' + (x.d ? x.d.map(hex2).join(' ') + ' → ' + j.show(x.d) : descr(x.h, '30')));
      if (x.d) wg = true;
    }
    if (await ddliDefineTarget((m) => say(m))) {
      tgt = await readTarget();
      say('target boost (21 F0): ' + (tgt ? (V.boostT * 10).toFixed(0) + ' hPa' : 'no data'));
    }
    for (const hdr of ['C133F1', '8212F1']) {
      await elm.send('ATSH' + hdr).catch(() => {}); rawHdr = hdr;
      const ok = bytesAfter(await elm.send('010C', 2000).catch(() => []), '410C');
      say('standard PIDs with header ' + hdr + ': ' + (ok ? 'ok' : 'no answer'));
      if (ok) { std = hdr; break; }
    }
    if (boostOk && std) {
      S.dme = { mode: '30', std, wg, tgt }; saveS(); // block (F0) is set up on the first poll cycle
      say('RESULT: live boost ON. Atmospheric ' + (V.baro * 10).toFixed(0) + ' hPa' + (wg ? ', wastegates ON' : '') + (tgt ? ', target ON' : '') + '. Go for a drive.');
    } else {
      V.pre = V.boostT = V.wg1 = V.wg2 = null; SRC.wg = '–';
      say(boostOk ? 'RESULT: boost works but standard PIDs did not answer afterwards. Not switched on. Send a screenshot.' : 'RESULT: no plausible boost values. Send a screenshot of this box.');
    }
  } finally {
    await resumeGauges(say);
    $('#btnLive').disabled = false;
  }
}
function liveOff() {
  delete S.dme; saveS(); ddliOk = false; V.pre = V.boostT = V.wg1 = V.wg2 = null; SRC.wg = '–';
  $('#liveResult').textContent = 'Live DME boost off. Reconnect to go back to standard OBD only.\n';
}

// ---------------------------------------------------------------- DME access test (read-only)
const NRC = { '10': 'general reject', '11': 'service not supported', '12': 'sub-function not supported', '13': 'bad length',
  '22': 'conditions not correct', '31': 'request out of range', '33': 'security access denied', '78': 'response pending' };
async function pauseGauges(label) {
  running = false; await pollP; setStatus(label, 'busy');
}
async function resumeGauges(say) {
  say('Resetting adapter and resuming gauges…');
  try { await initElm(); } catch (e) { say('Re-init failed: ' + e.message + '. Tap Disconnect, then Connect.'); }
  if (elm) { running = true; pollP = pollLoop(); }
}
async function dmeTest() {
  const out = $('#dmeResult'); const say = (m) => { out.textContent += m + '\n'; log('[DME test] ' + m); };
  out.textContent = '';
  if (!elm || !running) { say('Connect to the car first (ignition on).'); return; }
  $('#btnDmeTest').disabled = true;
  await pauseGauges('DME access test…');
  let heard = false, positive = false;
  const tests = [['3E', 'tester present'], ['1A80', 'identify ECU'], ['1A90', 'read VIN']];
  try {
    for (const [req, what] of tests) {
      const len = req.length / 2;
      const hdr = hex2(0x80 + len) + '12F1'; // KWP2000 physical addressing: DME 0x12, tester 0xF1
      await elm.send('ATSH' + hdr).catch(() => {});
      const r = await elm.send(req, 3000).catch((e) => ['(' + e.message + ')']);
      const raw = r.join(' ');
      const hexs = r.map((l) => l.replace(/\s/g, '').toUpperCase()).join('');
      const pos = hex2(parseInt(req.slice(0, 2), 16) + 0x40);
      let verdict;
      if (hexs.includes(pos)) {
        heard = positive = true;
        const data = toBytes(hexs.slice(hexs.indexOf(pos) + 2));
        const ascii = data.map((c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : '.')).join('');
        verdict = 'YES, answered: ' + raw + (ascii.replace(/\./g, '').length > 3 ? '  "' + ascii + '"' : '');
      } else if (/7F/.test(hexs) && hexs.includes('7F' + req.slice(0, 2))) {
        heard = true;
        const code = hexs.slice(hexs.indexOf('7F' + req.slice(0, 2)) + 4, hexs.indexOf('7F' + req.slice(0, 2)) + 6);
        verdict = 'heard but refused: ' + raw + ' (' + (NRC[code] || 'code ' + code) + ')';
      } else verdict = 'no answer: ' + (raw || '(empty)');
      say(what + ' [' + hdr + ' ' + req + ']: ' + verdict);
    }
    say(positive ? 'RESULT: the DME answers BMW diagnostic requests through this adapter. Next step: identifiers for boost etc.'
      : heard ? 'RESULT: the DME hears BMW requests but refused these. Promising: send this screenshot.'
      : 'RESULT: no BMW diagnostic answers on this link at this adapter\'s speed.');
  } finally {
    await resumeGauges(say);
    $('#btnDmeTest').disabled = false;
  }
}

// ---------------------------------------------------------------- DME identifier scan (read-only)
let scanStop = false, scanRows = [], scanning = false;
// 16-bit words (big- or little-endian) that look like an absolute pressure near atmospheric, in mbar or hPa*10
function pressureCandidates(data) {
  const out = [];
  for (let i = 0; i + 1 < data.length; i++) {
    const be = data[i] * 256 + data[i + 1], le = data[i + 1] * 256 + data[i];
    if (be >= 850 && be <= 1100) out.push('BE@' + i + '=' + be);
    if (le >= 850 && le <= 1100 && le !== be) out.push('LE@' + i + '=' + le);
  }
  return out;
}
async function dmeScan() {
  const box = $('#scanResult');
  const svc = $('#scanSvc').value, idLen = svc === '21' ? 1 : 2;
  const from = parseInt($('#scanFrom').value, 16), to = parseInt($('#scanTo').value, 16);
  const max = idLen === 1 ? 0xff : 0xffff;
  box.textContent = '';
  const say = (m) => { box.textContent += m + '\n'; box.scrollTop = box.scrollHeight; log('[scan] ' + m); };
  if (!elm || !running) { say('Connect to the car first, engine idling.'); return; }
  if (!(from >= 0 && to <= max && to >= from)) { say('Range must be hex, from ≤ to, within 00–' + max.toString(16).toUpperCase()); return; }
  if (to - from > 4095) { say('Please scan at most 4096 IDs at a time.'); return; }
  scanning = true; scanStop = false; scanRows = [];
  $('#btnScan').disabled = true;
  await pauseGauges('Scanning DME…');
  const refused = {}; let silent = 0, lastHdr = '';
  const t0 = performance.now();
  try {
    for (let id = from; id <= to && !scanStop && elm; id++) {
      const idHex = id.toString(16).toUpperCase().padStart(idLen * 2, '0');
      const req = svc + idHex;
      const hdr = hex2(0x80 + req.length / 2) + '12F1';
      if (hdr !== lastHdr) { await elm.send('ATSH' + hdr).catch(() => {}); lastHdr = hdr; }
      const r = await elm.send(req, 900).catch(() => []);
      const hexs = r.map((l) => l.replace(/\s/g, '').toUpperCase()).filter((l) => /^[0-9A-F]+$/.test(l)).join('');
      const pos = hex2(parseInt(svc, 16) + 0x40) + idHex;
      if (hexs.includes(pos)) {
        const data = toBytes(hexs.slice(hexs.indexOf(pos) + pos.length));
        const cands = pressureCandidates(data);
        scanRows.push({ svc, id: idHex, status: 'ok', data: data.map(hex2).join(''), cands });
        say(svc + ' ' + idHex + ' → ' + data.length + ' bytes: ' + data.map(hex2).join(' ') + (cands.length ? '   ◀ pressure? ' + cands.join(', ') : ''));
      } else if (hexs.includes('7F' + svc)) {
        const c = hexs.slice(hexs.indexOf('7F' + svc) + 4, hexs.indexOf('7F' + svc) + 6);
        refused[c] = (refused[c] || 0) + 1;
        scanRows.push({ svc, id: idHex, status: 'refused ' + c, data: '', cands: [] });
      } else { silent++; scanRows.push({ svc, id: idHex, status: 'no answer', data: '', cands: [] }); }
      if ((id - from) % 16 === 15) setStatus('Scanning DME… ' + idHex + ' (' + scanRows.filter((x) => x.status === 'ok').length + ' found)', 'busy');
    }
    const ok = scanRows.filter((x) => x.status === 'ok');
    say('Done in ' + ((performance.now() - t0) / 1000).toFixed(0) + ' s' + (scanStop ? ' (stopped)' : '') + ': ' + ok.length + ' answered, ' +
      Object.entries(refused).map(([c, n]) => n + ' refused (' + (NRC[c] || c) + ')').join(', ') + (silent ? ', ' + silent + ' no answer' : '') + '.');
    say(ok.some((x) => x.cands.length) ? 'Boost candidates flagged with ◀. Tap "Share results" and send the file.' : 'Tap "Share results" and send the file.');
  } finally {
    scanning = false; $('#btnScan').disabled = false;
    await resumeGauges(say);
  }
}
function shareScan() {
  if (!scanRows.length) { toast('Run a scan first'); return; }
  const csv = 'service,id,status,data_hex,pressure_candidates\n' + scanRows.map((r) => [r.svc, r.id, r.status, r.data, r.cands.join(' ')].join(',')).join('\n');
  const fname = 'n54_dme_scan_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.csv';
  if (NATIVE) { saveNative(fname, csv, null); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = fname;
  document.body.appendChild(a); a.click(); a.remove();
}

// ---------------------------------------------------------------- derived values, peaks, logging
// The MSD80's manifold value tops out near 120 kPa absolute; under boost (throttle open) the pre-throttle sensor is the real boost.
const effMap = () => (V.map != null && V.pre != null && SRC.boost === 'DME' && V.map > V.baro + 3 ? Math.max(V.map, V.pre) : V.map);
const boostKpa = () => { const m = effMap(); return m == null ? null : m - V.baro; };
const boostTKpa = () => (V.boostT == null ? null : V.boostT - V.baro);
let rec = null;
function sample() {
  const b = boostKpa();
  if (V.rpm != null) PK.rpm = Math.max(PK.rpm, V.rpm);
  if (b != null && b >= PK.boost) { PK.boost = b; PK.boostCapped = boostCapped(); }
  if (V.cool != null) PK.cool = Math.max(PK.cool, V.cool);
  if (V.rail != null && V.rpm > 400) PK.railMin = Math.min(PK.railMin, V.rail);
  if (rec) rec.push([((performance.now() - rec.t0) / 1000).toFixed(3), V.rpm?.toFixed(0), b?.toFixed(1), boostTKpa()?.toFixed(1),
    V.rail?.toFixed(0), V.cool?.toFixed(0), V.wg1?.toFixed(1), V.wg2?.toFixed(1), V.wg1c?.toFixed(1), V.wg2c?.toFixed(1), boostCapped() ? 1 : 0, V.pre == null ? '' : (V.pre - V.baro).toFixed(1), SRC.boost, V.map == null ? '' : (V.map - V.baro).toFixed(1)].map((x) => x ?? '').join(','));
}
async function saveNative(fname, csv, n) {
  const { Filesystem, Directory, Encoding, Share } = NATIVE;
  try {
    const r = await Filesystem.writeFile({ path: fname, data: csv, directory: Directory.Cache, encoding: Encoding.UTF8 });
    await Share.share({ title: fname, files: [r.uri], dialogTitle: 'Save or send log' });
  } catch (e) { if (!/cancel/i.test(e.message)) toast('Could not share log: ' + e.message, 6000); return; }
  toast(n == null ? 'Saved' : n + ' samples saved');
}
function toggleRec() {
  if (!rec) { rec = []; rec.t0 = performance.now(); rec.start = new Date(); $('#btnRec').classList.add('rec'); $('#btnRec').textContent = '■ Stop'; return; }
  const rows = rec; rec = null;
  $('#btnRec').classList.remove('rec'); $('#btnRec').textContent = '● Rec';
  if (!rows.length) return toast('Nothing recorded');
  const csv = 'time_s,rpm,boost_kpa,boost_target_kpa,rail_kpa,coolant_c,wg1_pct,wg2_pct,wg1_cmd_pct,wg2_cmd_pct,boost_capped,pre_throttle_kpa,boost_source,manifold_kpa\n' + rows.join('\n');
  const fname = 'n54_log_' + rows.start.toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.csv';
  if (NATIVE) { saveNative(fname, csv, rows.length); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = fname;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(rows.length + ' samples saved');
}

// ---------------------------------------------------------------- units
const U = {
  boost: (k) => (S.boostU === 'psi' ? k * 0.145038 : S.boostU === 'bar' ? k / 100 : k),
  boostDp: () => (S.boostU === 'bar' ? 2 : S.boostU === 'psi' ? 1 : 0),
  rail: (k) => (S.railU === 'bar' ? k / 100 : S.railU === 'psi' ? k * 0.145038 : k / 1000),
  railDp: () => (S.railU === 'mpa' ? 1 : 0),
  temp: (c) => (S.tempU === 'F' ? c * 9 / 5 + 32 : c),
};

// ---------------------------------------------------------------- gauges (SVG)
const A0 = -225, A1 = 45; // 270° sweep
const pt = (cx, cy, r, a) => [cx + r * Math.cos(a * Math.PI / 180), cy + r * Math.sin(a * Math.PI / 180)];
function arc(cx, cy, r, a0, a1) {
  const [x0, y0] = pt(cx, cy, r, a0), [x1, y1] = pt(cx, cy, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
function buildGauge(svg, min, max, ticks, redFrom) {
  const cx = 100, cy = 78, r = 62;
  const ang = (v) => A0 + (A1 - A0) * (Math.min(max, Math.max(min, v)) - min) / (max - min);
  let h = `<path class="trk" d="${arc(cx, cy, r, A0, A1)}"/>`;
  if (redFrom != null) h += `<path class="red" d="${arc(cx, cy, r, ang(redFrom), A1)}"/>`;
  h += `<path class="val" pathLength="1000" stroke-dasharray="0 1000" d="${arc(cx, cy, r, A0, A1)}"/>`;
  h += `<line class="tgt" x1="0" y1="0" x2="0" y2="0" style="display:none"/>`;
  for (const t of ticks) { const [x, y] = pt(cx, cy, r - 18, ang(t.v)); h += `<text x="${x.toFixed(1)}" y="${(y + 3).toFixed(1)}">${t.l}</text>`; }
  svg.innerHTML = h;
  return {
    set(v, color) {
      const p = v == null ? 0 : Math.max(0, Math.min(1, (v - min) / (max - min)));
      const el = svg.querySelector('.val'); el.setAttribute('stroke-dasharray', `${(p * 1000).toFixed(1)} 1000`);
      el.style.stroke = color || '';
    },
    target(v) {
      const el = svg.querySelector('.tgt');
      if (v == null) { el.style.display = 'none'; return; }
      const a = ang(v), [x0, y0] = pt(cx, cy, r - 9, a), [x1, y1] = pt(cx, cy, r + 9, a);
      el.setAttribute('x1', x0); el.setAttribute('y1', y0); el.setAttribute('x2', x1); el.setAttribute('y2', y1); el.style.display = '';
    },
  };
}
let G = {};
function buildGauges() {
  G.rpm = buildGauge($('#gRpm'), 0, 8000, [0, 1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({ v: k * 1000, l: k })), 7000);
  const bmax = { psi: 25, bar: 1.75, kpa: 175 }[S.boostU];
  const bmin = { psi: -15, bar: -1, kpa: -100 }[S.boostU];
  const bt = S.boostU === 'psi' ? [-15, -5, 0, 5, 10, 15, 20, 25] : S.boostU === 'bar' ? [-1, -0.5, 0, 0.5, 1, 1.5] : [-100, -50, 0, 50, 100, 150];
  G.boost = buildGauge($('#gBoost'), bmin, bmax, bt.map((v) => ({ v, l: v })), null);
  G.boost.min = bmin;
  const rmax = { bar: 250, psi: 3600, mpa: 25 }[S.railU];
  G.rail = buildGauge($('#gRail'), 0, rmax, [0, 0.2, 0.4, 0.6, 0.8, 1].map((f) => ({ v: f * rmax, l: Math.round(f * rmax) })), null);
  $('#uBoost').textContent = S.boostU; $('#uRail').textContent = S.railU === 'mpa' ? 'MPa' : S.railU;
  $('#uCool').textContent = '°' + S.tempU;
}

// ---------------------------------------------------------------- render loop
const fmt = (v, dp = 0) => (v == null || !Number.isFinite(v) ? '--' : v.toFixed(dp));
const smooth = {};
const sm = (k, v, a = 0.35) => (v == null ? (smooth[k] = null) : (smooth[k] = smooth[k] == null ? v : smooth[k] + (v - smooth[k]) * a));
function cls(el, state) { el.classList.toggle('warn', state === 'warn'); el.classList.toggle('alarm', state === 'alarm'); }

function render() {
  const rpm = sm('rpm', V.rpm, 0.5);
  $('#vRpm').textContent = fmt(rpm == null ? null : Math.round(rpm / 10) * 10);
  G.rpm.set(rpm, rpm > 7000 ? 'var(--bad)' : rpm > S.shift - 1000 ? 'var(--warn)' : '');
  $('#pRpm').textContent = PK.rpm ? fmt(PK.rpm) : '--';
  const sh = $('#shift'); const r = rpm || 0;
  sh.className = 'shift' + (r >= S.shift ? ' l3 flash' : r >= S.shift - 500 ? ' l2' : r >= S.shift - 1200 ? ' l1' : '');

  const bk = sm('boost', boostKpa());
  const b = bk == null ? null : U.boost(bk);
  const capped = boostCapped();
  $('#vBoost').textContent = fmt(b, U.boostDp()) + (capped && b != null ? '+' : '');
  $('#capNote').textContent = S.mapCap && SRC.boost !== 'DME' ? ' · OBD max ' + fmt(U.boost(S.mapCap - V.baro), U.boostDp()) : '';
  const bPsi = bk == null ? null : bk * 0.145038;
  G.boost.set(b, bPsi > S.warnBoost ? 'var(--bad)' : capped ? 'var(--warn)' : bPsi > 0.5 ? 'var(--ok)' : '');
  $('#preWrap').style.display = V.pre == null ? 'none' : '';
  $('#vPre').textContent = V.pre == null ? '--' : fmt(U.boost(V.pre - V.baro), U.boostDp());
  const bt = boostTKpa();
  G.boost.target(bt == null ? null : U.boost(bt));
  $('#vBoostT').textContent = fmt(bt == null ? null : U.boost(bt), U.boostDp());
  $('#tgtWrap').style.display = bt == null ? 'none' : '';
  $('#pBoost').textContent = PK.boost > -99 ? fmt(U.boost(PK.boost), U.boostDp()) + (PK.boostCapped ? '+' : '') : '--';
  cls($('#tBoost'), bPsi != null && bPsi > S.warnBoost ? 'alarm' : '');

  const rk = sm('rail', V.rail, 0.5);
  const rv = rk == null ? null : U.rail(rk);
  $('#vRail').textContent = fmt(rv, U.railDp());
  const railLow = rk != null && (V.rpm || 0) > 400 && rk / 100 < S.warnRail;
  G.rail.set(rv, railLow ? 'var(--bad)' : '');
  $('#mRail').textContent = PK.railMin < Infinity ? fmt(U.rail(PK.railMin), U.railDp()) : '--';
  $('#sRail').textContent = SRC.rail;
  cls($('#tRail'), railLow ? 'alarm' : '');

  const c = V.cool;
  $('#vCool').textContent = fmt(c == null ? null : U.temp(c));
  const cp = c == null ? 0 : Math.max(0, Math.min(100, (c - 20) / (125 - 20) * 100));
  const ce = $('#bCool'); ce.style.width = cp + '%';
  ce.style.background = c == null ? '' : c >= S.warnCool ? 'var(--bad)' : c < 70 ? 'var(--acc)' : c >= S.warnCool - 4 ? 'var(--warn)' : 'var(--ok)';
  $('#pCool').textContent = PK.cool > -99 ? fmt(U.temp(PK.cool)) : '--';
  cls($('#tCool'), c != null && c >= S.warnCool ? 'alarm' : c != null && c >= S.warnCool - 4 ? 'warn' : '');

  for (const k of ['1', '2']) {
    const a = sm('wg' + k, V['wg' + k]), cmd = V['wg' + k + 'c'];
    $('#bWg' + k).style.width = (a == null ? 0 : Math.max(0, Math.min(100, a))) + '%';
    const t = $('#bWg' + k + 'c');
    if (cmd == null) t.style.display = 'none'; else { t.style.display = 'block'; t.style.left = `calc(${Math.max(0, Math.min(100, cmd))}% - 1px)`; }
    $('#vWg' + k).textContent = a == null ? (cmd == null ? '--' : fmt(cmd) + '%c') : fmt(a) + '%';
  }
  $('#sWg').textContent = SRC.wg;
  requestAnimationFrame(render);
}

// ---------------------------------------------------------------- UI wiring
function fillSettings() {
  $('#sBoostU').value = S.boostU; $('#sRailU').value = S.railU; $('#sTempU').value = S.tempU;
  $('#sShift').value = S.shift; $('#sWCool').value = S.warnCool; $('#sWRail').value = S.warnRail; $('#sWBoost').value = S.warnBoost;
  $('#sForce').checked = S.force;
  $('#customJson').value = JSON.stringify((S.custom || []).map(({ _fail, ...c }) => c), null, 2);
}
const TEMPLATE = [{
  name: 'Example, replace with a verified DME identifier',
  target: 'rail', header: '6F1', cea: '12', cra: '612', fcsh: '6F1', fcsd: '1230000000', request: '22XXXX', formula: 'A*256+B',
}];

$('#btnConnect').onclick = () => start(false);
$('#btnDmeTest').onclick = dmeTest;
$('#btnLive').onclick = findLive;
$('#btnLiveOff').onclick = liveOff;
$('#btnScan').onclick = dmeScan;
$('#btnScanStop').onclick = () => { scanStop = true; };
$('#btnScanShare').onclick = shareScan;
$('#scanSvc').onchange = () => { const two = $('#scanSvc').value === '22'; $('#scanFrom').value = two ? '0000' : '00'; $('#scanTo').value = two ? '00FF' : 'FF'; };
$('#btnDemo').onclick = () => start(true);
$('#btnRec').onclick = toggleRec;
$('#btnPeaks').onclick = () => { resetPeaks(); toast('Peaks reset'); };
$('#btnMenu').onclick = () => {
  fillSettings(); $('#drawer').hidden = false;
  const el = $('#termLog'); el.innerHTML = '';
  for (const [m, c] of termLog) { const d = document.createElement('div'); d.className = c; d.textContent = m; el.appendChild(d); }
  el.scrollTop = el.scrollHeight;
};
$('#btnClose').onclick = () => ($('#drawer').hidden = true);
$('#drawer').onclick = (e) => { if (e.target.id === 'drawer') $('#drawer').hidden = true; };
document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== 'tab-' + b.dataset.tab));
}));
$('#btnSaveSet').onclick = () => {
  S.boostU = $('#sBoostU').value; S.railU = $('#sRailU').value; S.tempU = $('#sTempU').value;
  S.shift = +$('#sShift').value || 6500; S.warnCool = +$('#sWCool').value || 112;
  S.warnRail = +$('#sWRail').value || 0; S.warnBoost = +$('#sWBoost').value || 99; S.force = $('#sForce').checked;
  saveS(); buildGauges(); toast('Saved');
};
$('#btnTemplate').onclick = () => {
  let cur = []; try { cur = JSON.parse($('#customJson').value || '[]'); } catch {}
  $('#customJson').value = JSON.stringify([...cur, ...TEMPLATE], null, 2);
};
$('#btnSaveCustom').onclick = () => {
  try {
    const arr = JSON.parse($('#customJson').value || '[]');
    if (!Array.isArray(arr)) throw new Error('Must be a JSON array');
    for (const c of arr) {
      if (!c.target || !c.request || !c.formula) throw new Error('Each channel needs target, request and formula');
      if (!/^[0-9A-F\s]+$/i.test(c.request)) throw new Error('request must be hex: ' + c.request);
      if (/X/i.test(c.request)) throw new Error('Replace the XXXX placeholder in "' + c.request + '" with a real identifier');
      new Function('A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'bytes', 'return (' + c.formula + ');');
    }
    S.custom = arr; saveS(); $('#customErr').textContent = 'Saved ' + arr.length + ' channel(s).';
  } catch (e) { $('#customErr').textContent = 'Error: ' + e.message; }
};
$('#termForm').onsubmit = async (e) => {
  e.preventDefault();
  const cmd = $('#termIn').value.trim().toUpperCase(); if (!cmd) return;
  $('#termIn').value = '';
  if (!elm) { log('Not connected', 'err'); return; }
  log('> ' + cmd, 'tx');
  try { const r = await elm.send(cmd, 5000); log(r.join('\n') || '(empty)'); } catch (err) { log(err.message, 'err'); }
  // terminal commands may change headers; the user is responsible for those
};
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && running && !wakeLock) await getWake();
});

buildGauges();
requestAnimationFrame(render);
if (!navigator.bluetooth && !NATIVE) setStatus('No Web Bluetooth in this browser (Demo only)');
if (!NATIVE && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
