'use strict';
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e4 });

// SPEED يستخدم للاختبار فقط لتسريع المؤقتات
const SPEED = Number(process.env.SPEED) || 1;
const MIN_PLAYERS = 5;
const MAX_PLAYERS = 20;
const rooms = new Map();

const rnd = (n) => crypto.randomInt(n);
const pick = (a) => a[rnd(a.length)];
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u200e\u200f\u202a-\u202e]/g, '').trim().slice(0, n);

function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do code = Array.from({ length: 4 }, () => abc[rnd(abc.length)]).join(''); while (rooms.has(code));
  return code;
}

const defaultSettings = () => ({
  mafia: 1, doctor: true, detective: true, jester: false,
  nightTime: 45, dayTime: 120, voteTime: 45, chat: true, secretVote: true,
});

const newPlayer = (name) => ({
  id: crypto.randomUUID(), token: crypto.randomUUID(), name,
  socket: null, role: null, alive: true,
});

const alive = (r) => r.players.filter((p) => p.alive);
const byId = (r, id) => r.players.find((p) => p.id === id);

/* ---------- إرسال الحالة: كل لاعب يستلم ما يحق له فقط ---------- */
function view(r, me) {
  const ended = r.phase === 'ended';
  const isMafia = me.role === 'mafia';
  const v = {
    code: r.code, phase: r.phase, round: r.round, settings: r.settings,
    min: MIN_PLAYERS, hostId: r.hostId,
    remaining: r.endsAt ? Math.max(0, r.endsAt - Date.now()) : null,
    me: { id: me.id, name: me.name, role: me.role, alive: me.alive, ready: r.ready.has(me.id) },
    players: r.players.map((p) => ({
      id: p.id, name: p.name, alive: p.alive, online: !!p.socket,
      role: ended || p.id === me.id || (isMafia && p.role === 'mafia') || r.revealed.has(p.id) ? p.role : null,
    })),
    announcement: r.announcement,
    chat: r.chat,
    readyCount: r.ready.size,
  };
  if (r.phase === 'night' && me.alive) {
    if (isMafia) { v.mafiaVotes = r.night.mafia; v.mafiaChat = r.mafiaChat; v.myPick = r.night.mafia[me.id] || null; }
    if (me.role === 'doctor') { v.myPick = r.night.save; v.selfSaveUsed = r.selfSaveUsed; }
    if (me.role === 'detective') v.myPick = r.night.check;
  }
  if (me.role === 'detective') v.findings = r.findings;
  if (r.phase === 'vote') {
    v.myPick = r.votes[me.id] || null;
    v.votedCount = Object.keys(r.votes).length;
    if (!r.settings.secretVote) v.votes = r.votes;
  }
  if (r.phase === 'result') v.result = r.result;
  if (ended) v.winner = r.winner;
  return v;
}

function sync(r) {
  for (const p of r.players) if (p.socket) io.to(p.socket).emit('state', view(r, p));
}

/* ---------- المراحل ---------- */
function setPhase(r, phase, seconds, onTimeout) {
  clearTimeout(r.timer);
  r.phase = phase;
  r.endsAt = seconds ? Date.now() + (seconds * 1000) / SPEED : null;
  r.timer = seconds ? setTimeout(onTimeout, (seconds * 1000) / SPEED) : null;
  r.phaseStart = Date.now();
}

function resetGame(r) {
  Object.assign(r, {
    round: 0, ready: new Set(), revealed: new Set(), announcement: null, chat: [], mafiaChat: [],
    night: null, votes: {}, result: null, winner: null, findings: [], selfSaveUsed: false,
  });
  r.players.forEach((p) => { p.role = null; p.alive = true; });
}

function maxMafia(n) { return Math.max(1, Math.floor((n - 1) / 3)); }

function startGame(r) {
  resetGame(r);
  const n = r.players.length;
  const s = r.settings;
  const roles = Array(Math.min(s.mafia, maxMafia(n))).fill('mafia');
  if (s.doctor) roles.push('doctor');
  if (s.detective) roles.push('detective');
  if (s.jester) roles.push('jester');
  while (roles.length < n) roles.push('citizen');
  shuffle(roles);
  r.players.forEach((p, i) => { p.role = roles[i]; });
  setPhase(r, 'reveal', 30, () => startNight(r));
  sync(r);
}

function startNight(r) {
  r.round++;
  r.night = { mafia: {}, save: null, check: null };
  r.mafiaChat = [];
  r.result = null;
  setPhase(r, 'night', r.settings.nightTime, () => endNight(r));
  sync(r);
}

// ينتهي الليل مبكراً إذا اختار الجميع، مع حد أدنى حتى لا ينكشف شيء من سرعة الانتهاء
function maybeEndNight(r) {
  const done = alive(r).every((p) => {
    if (p.role === 'mafia') return r.night.mafia[p.id];
    if (p.role === 'doctor') return r.night.save;
    if (p.role === 'detective') return r.night.check;
    return true;
  });
  if (!done) return;
  const wait = Math.max(1500, 10000 - (Date.now() - r.phaseStart)) / SPEED;
  clearTimeout(r.timer);
  r.endsAt = Date.now() + wait;
  r.timer = setTimeout(() => endNight(r), wait);
}

function endNight(r) {
  const tally = {};
  for (const [voter, target] of Object.entries(r.night.mafia)) {
    if (byId(r, voter)?.alive) tally[target] = (tally[target] || 0) + 1;
  }
  const top = Math.max(0, ...Object.values(tally));
  const victimId = top ? pick(Object.keys(tally).filter((id) => tally[id] === top)) : null;
  const victim = victimId && byId(r, victimId);
  if (!victim) r.announcement = { type: 'quiet', text: 'مرّت الليلة بسلام ولم يُغتل أحد.' };
  else if (victimId === r.night.save) r.announcement = { type: 'saved', text: 'حاولت المافيا الاغتيال، لكن الطبيب أنقذ الضحية!' };
  else {
    victim.alive = false;
    r.announcement = { type: 'death', text: `اغتالت المافيا «${victim.name}» الليلة الماضية.` };
  }
  if (checkWin(r)) return;
  setPhase(r, 'day', r.settings.dayTime, () => startVote(r));
  sync(r);
}

function startVote(r) {
  r.votes = {};
  setPhase(r, 'vote', r.settings.voteTime, () => endVote(r));
  sync(r);
}

function endVote(r) {
  const tally = {};
  for (const t of Object.values(r.votes)) tally[t] = (tally[t] || 0) + 1;
  const top = Math.max(0, ...Object.values(tally));
  const leaders = Object.keys(tally).filter((id) => tally[id] === top);
  const out = leaders.length === 1 && leaders[0] !== 'skip' ? byId(r, leaders[0]) : null;
  if (out) { out.alive = false; r.revealed.add(out.id); }
  r.result = {
    outId: out?.id || null, outName: out?.name || null, outRole: out?.role || null,
    tally: Object.entries(tally).map(([id, count]) => ({ name: id === 'skip' ? 'تخطي' : byId(r, id).name, count })).sort((a, b) => b.count - a.count),
    // في التصويت العلني فقط نعرض من صوّت لمن
    ballots: r.settings.secretVote ? null : Object.entries(r.votes).map(([v, t]) => ({ voter: byId(r, v).name, target: t === 'skip' ? 'تخطي' : byId(r, t).name })),
  };
  r.announcement = null;
  setPhase(r, 'result', 9, () => {
    if (out?.role === 'jester') return finish(r, 'jester');
    if (!checkWin(r)) startNight(r);
  });
  sync(r);
}

function checkWin(r) {
  const mafia = alive(r).filter((p) => p.role === 'mafia').length;
  if (mafia === 0) { finish(r, 'citizens'); return true; }
  if (mafia >= alive(r).length - mafia) { finish(r, 'mafia'); return true; }
  return false;
}

function finish(r, winner) {
  r.winner = winner;
  setPhase(r, 'ended');
  sync(r);
}

/* ---------- أفعال اللاعبين ---------- */
const actions = {
  settings(r, p, d) {
    if (p.id !== r.hostId || r.phase !== 'lobby') return;
    const s = r.settings;
    const num = (v, min, max, cur) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : cur);
    s.mafia = num(d.mafia, 1, 6, s.mafia);
    s.nightTime = num(d.nightTime, 20, 120, s.nightTime);
    s.dayTime = num(d.dayTime, 30, 600, s.dayTime);
    s.voteTime = num(d.voteTime, 20, 180, s.voteTime);
    for (const k of ['doctor', 'detective', 'jester', 'chat', 'secretVote']) if (typeof d[k] === 'boolean') s[k] = d[k];
  },
  start(r, p) {
    if (p.id !== r.hostId || r.phase !== 'lobby') return;
    if (r.players.length < MIN_PLAYERS) return `تحتاج ${MIN_PLAYERS} لاعبين على الأقل`;
    if (r.players.some((x) => !x.socket)) return 'يوجد لاعب غير متصل، انتظره أو أزله';
    if (r.settings.mafia > maxMafia(r.players.length)) return `أقصى عدد للمافيا مع هذا العدد: ${maxMafia(r.players.length)}`;
    startGame(r);
  },
  kick(r, p, d) {
    if (p.id !== r.hostId || r.phase !== 'lobby' || d.id === p.id) return;
    const t = byId(r, d.id);
    if (!t) return;
    if (t.socket) io.to(t.socket).emit('kicked');
    r.players = r.players.filter((x) => x !== t);
  },
  ready(r, p) {
    if (r.phase !== 'reveal') return;
    r.ready.add(p.id);
    if (r.ready.size === r.players.length) startNight(r);
  },
  night(r, p, d) {
    if (r.phase !== 'night' || !p.alive) return;
    const t = byId(r, d.target);
    if (!t || !t.alive) return;
    if (p.role === 'mafia') {
      if (t.role === 'mafia') return 'لا يمكن اغتيال زميلك';
      r.night.mafia[p.id] = t.id;
    } else if (p.role === 'doctor') {
      if (r.night.save) return 'اخترت بالفعل هذه الليلة';
      if (t === p) {
        if (r.selfSaveUsed) return 'حميت نفسك سابقاً';
        r.selfSaveUsed = true;
      }
      r.night.save = t.id;
    } else if (p.role === 'detective') {
      if (r.night.check) return 'تحققت بالفعل هذه الليلة';
      if (t === p) return 'اختر لاعباً آخر';
      r.night.check = t.id;
      r.findings.push({ round: r.round, id: t.id, name: t.name, mafia: t.role === 'mafia' });
    } else return;
    maybeEndNight(r);
  },
  skipDay(r, p) {
    if (r.phase === 'day' && p.id === r.hostId) startVote(r);
  },
  vote(r, p, d) {
    if (r.phase !== 'vote' || !p.alive) return;
    if (d.target !== 'skip') {
      const t = byId(r, d.target);
      if (!t || !t.alive || t === p) return;
    }
    r.votes[p.id] = d.target;
    if (alive(r).every((x) => r.votes[x.id])) endVote(r);
  },
  chat(r, p, d) {
    const text = clean(d.text, 200);
    if (!text || Date.now() - (p.lastChat || 0) < 700) return;
    const msg = { name: p.name, text };
    if (r.phase === 'night') {
      if (!p.alive || p.role !== 'mafia') return;
      r.mafiaChat = [...r.mafiaChat, msg].slice(-40);
    } else {
      if (!r.settings.chat) return;
      const inGame = ['day', 'vote', 'result'].includes(r.phase);
      if (inGame && !p.alive) return 'الأموات لا يتكلمون 🤫';
      r.chat = [...r.chat, msg].slice(-60);
    }
    p.lastChat = Date.now();
  },
  again(r, p) {
    if (p.id !== r.hostId || r.phase !== 'ended') return;
    resetGame(r);
    setPhase(r, 'lobby');
  },
  leave(r, p) {
    if (r.phase !== 'lobby' && r.phase !== 'ended') return 'لا يمكن الخروج أثناء المباراة';
    if (p.socket) io.to(p.socket).emit('kicked');
    r.players = r.players.filter((x) => x !== p);
    if (r.hostId === p.id && r.players[0]) r.hostId = (r.players.find((x) => x.socket) || r.players[0]).id;
    if (!r.players.length) { clearTimeout(r.timer); rooms.delete(r.code); }
  },
};

/* ---------- الاتصال ---------- */
io.on('connection', (socket) => {
  let room = null;
  let player = null;

  const attach = (r, p, reply) => {
    if (player && player !== p) detach();
    if (p.socket && p.socket !== socket.id) io.to(p.socket).emit('replaced');
    room = r; player = p; p.socket = socket.id;
    clearTimeout(p.hostTimer);
    reply({ ok: true, code: r.code, token: p.token });
    sync(r);
  };

  const detach = () => {
    if (!player || player.socket !== socket.id) return;
    const r = room, p = player;
    p.socket = null;
    // نقل الاستضافة إذا غاب المضيف أكثر من 20 ثانية
    if (r.hostId === p.id) {
      p.hostTimer = setTimeout(() => {
        const next = r.players.find((x) => x.socket);
        if (!p.socket && next) { r.hostId = next.id; sync(r); }
      }, 20000 / SPEED);
    }
    sync(r);
  };

  const on = (event, fn) => socket.on(event, (data, reply) => {
    fn(data && typeof data === 'object' ? data : {}, typeof reply === 'function' ? reply : () => {});
  });

  on('create', (d, reply) => {
    const name = clean(d.name, 16);
    if (!name) return reply({ error: 'اكتب اسمك' });
    if (rooms.size >= 500) return reply({ error: 'السيرفر ممتلئ' });
    const p = newPlayer(name);
    const r = { code: newCode(), players: [p], hostId: p.id, settings: defaultSettings(), phase: 'lobby', touched: Date.now() };
    resetGame(r);
    rooms.set(r.code, r);
    attach(r, p, reply);
  });

  on('join', (d, reply) => {
    const name = clean(d.name, 16);
    const r = rooms.get(clean(d.code, 4).toUpperCase());
    if (!name) return reply({ error: 'اكتب اسمك' });
    if (!r) return reply({ error: 'رمز الغرفة غير صحيح' });
    if (r.phase !== 'lobby') return reply({ error: 'اللعبة بدأت، انتظر الجولة القادمة' });
    if (r.players.length >= MAX_PLAYERS) return reply({ error: 'الغرفة ممتلئة' });
    if (r.players.some((x) => x.name === name)) return reply({ error: 'الاسم مستخدم، اختر غيره' });
    const p = newPlayer(name);
    r.players.push(p);
    attach(r, p, reply);
  });

  on('resume', (d, reply) => {
    const r = rooms.get(String(d.code));
    const p = r?.players.find((x) => x.token === d.token);
    if (!p) return reply({ error: 'انتهت الجلسة' });
    attach(r, p, reply);
  });

  on('action', (d, reply) => {
    if (!room || !player || player.socket !== socket.id || !room.players.includes(player)) return;
    if (!Object.hasOwn(actions, d.type)) return;
    room.touched = Date.now();
    const error = actions[d.type](room, player, d);
    reply(error ? { error } : { ok: true });
    if (!error) sync(room);
  });

  socket.on('disconnect', detach);
});

// تنظيف الغرف المهجورة
setInterval(() => {
  for (const [code, r] of rooms) {
    if (!r.players.some((p) => p.socket) && Date.now() - r.touched > 3600e3) { clearTimeout(r.timer); rooms.delete(code); }
  }
}, 60e3).unref();

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`Mafia: http://localhost:${PORT}`));
