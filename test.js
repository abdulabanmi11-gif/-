// اختبار آلي: يشغّل السيرفر ويلعب مباريات كاملة بستة لاعبين وهميين
const { spawn } = require('child_process');
const assert = require('assert');
const { io } = require('socket.io-client');

const URL = 'http://localhost:3999';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = spawn(process.execPath, ['server.js'], { cwd: __dirname, env: { ...process.env, PORT: '3999', SPEED: '20' }, stdio: 'inherit' });

function client() {
  const c = { s: io(URL, { transports: ['websocket'], forceNew: true }), st: null };
  c.s.on('state', (v) => { c.st = v; });
  c.req = (e, d) => new Promise((r) => c.s.emit(e, d, r));
  c.act = (type, d = {}) => c.req('action', { type, ...d });
  return c;
}
async function until(fn) {
  for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(10); }
  throw new Error(`timeout: ${fn}`);
}

(async () => {
  await sleep(800);
  const cs = Array.from({ length: 6 }, client);
  const { code, token } = await cs[0].req('create', { name: 'p0' });
  const tokens = [token];
  for (let i = 1; i < 6; i++) tokens.push((await cs[i].req('join', { code, name: `p${i}` })).token);
  const all = (ph) => until(() => cs.every((c) => c.st?.phase === ph));
  const role = (r) => cs.filter((c) => c.st.me.role === r);
  const id = (c) => c.st.me.id;

  assert((await cs[1].act('start')) && cs[1].st.phase === 'lobby', 'only host starts');

  async function begin(settings) {
    await cs[0].act('settings', settings);
    await cs[0].act('start');
    await all('reveal');
    for (const c of cs) await c.act('ready');
    await all('night');
  }

  // 1) إنقاذ الطبيب، السرية، ثم فوز المواطنين
  await begin({ mafia: 1 });
  const [m] = role('mafia'), [d] = role('doctor'), [det] = role('detective'), [cit] = role('citizen');
  assert(cit.st.players.every((p) => p.id === id(cit) || p.role === null), 'roles hidden');
  assert(!cit.st.mafiaVotes && !cit.st.mafiaChat);
  await m.act('night', { target: id(cit) });
  await d.act('night', { target: id(cit) });
  await det.act('night', { target: id(m) });
  await until(() => det.st.findings.length === 1);
  assert(det.st.findings[0].mafia);
  await all('day');
  assert.strictEqual(cit.st.announcement.type, 'saved');

  // إعادة الاتصال بنفس الدور
  const i = cs.indexOf(cit);
  cit.s.disconnect();
  await until(() => m.st.players.find((p) => p.name === `p${i}`).online === false);
  const back = client();
  assert((await back.req('resume', { code, token: tokens[i] })).ok);
  await until(() => back.st?.me.role === 'citizen');
  cs[i] = back;

  await cs[0].act('skipDay');
  await all('vote');
  for (const c of cs) await c.act('vote', { target: c === m ? 'skip' : id(m) });
  await all('ended');
  assert.strictEqual(cs[0].st.winner, 'citizens');
  console.log('✓ doctor save, secrecy, detective, reconnect, citizens win');

  // 2) الجوكر
  await cs[0].act('again');
  await all('lobby');
  await begin({ jester: true });
  const [j] = role('jester');
  await all('day'); // لا أحد يختار: ينتهي الليل بالمؤقت
  await cs[0].act('skipDay');
  await all('vote');
  for (const c of cs) await c.act('vote', { target: c === j ? 'skip' : id(j) });
  await all('ended');
  assert.strictEqual(cs[0].st.winner, 'jester');
  console.log('✓ jester wins');

  // 3) فوز المافيا
  await cs[0].act('again');
  await all('lobby');
  await begin({ jester: false, doctor: false });
  const [mf] = role('mafia');
  while (cs[0].st.phase !== 'ended') {
    await all('night');
    const t = cs.find((c) => c !== mf && c.st.me.alive);
    await mf.act('night', { target: id(t) });
    await until(() => cs[0].st.phase !== 'night');
    if (cs[0].st.phase === 'ended') break;
    await all('day');
    await cs[0].act('skipDay');
    await all('vote');
    await until(() => ['night', 'ended'].includes(cs[0].st.phase)); // بلا أصوات
  }
  assert.strictEqual(cs[0].st.winner, 'mafia');
  console.log('✓ mafia wins\nALL PASSED');
})().then(() => 0, (e) => { console.error(e); return 1; }).then((c) => { srv.kill(); process.exit(c); });
