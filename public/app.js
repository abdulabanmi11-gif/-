'use strict';
const socket = io();
const app = document.getElementById('app');
const ROLES = {
  mafia: ['🔪', 'المافيا', 'اتفق ليلاً مع زملائك على ضحية، وتخفَّ نهاراً.'],
  doctor: ['🩺', 'الطبيب', 'احمِ لاعباً كل ليلة. حماية نفسك مرة واحدة فقط.'],
  detective: ['🕵️', 'المحقق', 'تحقق كل ليلة من لاعب: مافيا أم بريء.'],
  citizen: ['🧑', 'مواطن', 'ناقش وصوّت لطرد المافيا.'],
  jester: ['🃏', 'الجوكر', 'تفوز إذا جعلتهم يطردونك بالتصويت نهاراً.'],
};

let state = null;
let deadline = null;
let showRole = false;
let lastScreen = '';
// sessionStorage للتبويب الحالي، و localStorage للعودة بعد إغلاق المتصفح
const store = {
  get() { try { return JSON.parse(sessionStorage.mafia || localStorage.mafia || 'null'); } catch { return null; } },
  set(v) { try { sessionStorage.mafia = localStorage.mafia = JSON.stringify(v); } catch { /* التخزين محظور */ } },
  clear() { try { sessionStorage.removeItem('mafia'); localStorage.removeItem('mafia'); } catch { /* لا شيء */ } },
};
let session = store.get();

// كل النصوص تمر عبر textContent لمنع حقن HTML من أسماء اللاعبين
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('on')) el[k] = v;
    else if (k === 'class') el.className = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2500);
}

const act = (type, data = {}) => socket.emit('action', { type, ...data }, (r) => r.error && toast(r.error));

function enter(event, data) {
  socket.emit(event, data, (r) => {
    if (r.error) return toast(r.error);
    session = { code: r.code, token: r.token };
    store.set(session);
  });
}

function reset() {
  session = state = deadline = null;
  store.clear();
  home();
}

/* ---------- الاتصال وإعادة الاتصال ---------- */
socket.on('connect', () => {
  document.getElementById('net').hidden = true;
  if (!session) return;
  socket.emit('resume', session, (r) => { if (r.error) { reset(); toast(r.error); } });
});
socket.on('disconnect', () => { document.getElementById('net').hidden = false; });
socket.on('kicked', () => { reset(); toast('خرجت من الغرفة'); });
socket.on('replaced', () => { socket.disconnect(); app.replaceChildren(h('h2', null, 'فُتحت اللعبة في نافذة أخرى')); });
socket.on('state', (s) => {
  if (!state || state.phase !== s.phase) showRole = false;
  state = s;
  deadline = s.remaining == null ? null : Date.now() + s.remaining;
  render();
});

/* ---------- أجزاء مشتركة ---------- */
function timeText() {
  const s = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
setInterval(() => {
  const t = document.querySelector('.timer');
  if (t && deadline) t.textContent = timeText();
}, 250);

const topBar = (title) => h('div', { class: 'top' }, h('span', null, title), deadline && h('span', { class: 'timer' }, timeText()));

function roleCard() {
  const [icon, name, desc] = ROLES[state.me.role];
  const toggle = () => { showRole = !showRole; render(); };
  if (!showRole) return h('button', { class: 'ghost', onclick: toggle }, '👁️ إظهار دوري السري');
  const mates = state.me.role === 'mafia' ? state.players.filter((p) => p.role === 'mafia' && p.id !== state.me.id).map((p) => p.name) : [];
  return h('div', { class: `card role ${state.me.role}` },
    h('div', { class: 'hero' }, icon), h('h2', null, name), h('p', null, desc),
    mates.length > 0 && h('p', null, `زملاؤك: ${mates.join('، ')}`),
    h('button', { class: 'ghost', onclick: toggle }, '🙈 إخفاء'));
}

// شبكة اللاعبين؛ إذا مُرر pick تصبح أزرار اختيار
function grid({ pick, selected, canPick, note } = {}) {
  return h('div', { class: 'players' }, state.players.map((p) => {
    const clickable = pick && p.alive && canPick(p);
    return h(clickable ? 'button' : 'div', {
      class: `player ${p.alive ? '' : 'dead'} ${selected === p.id ? 'selected' : ''}`,
      onclick: clickable ? () => pick(p.id) : null,
      'aria-pressed': clickable ? String(selected === p.id) : null,
    },
    h('span', null, h('span', { class: `dot ${p.online ? '' : 'off'}`, title: p.online ? 'متصل' : 'غير متصل' }), p.name),
    h('small', null, [
      p.id === state.me.id && 'أنت',
      p.id === state.hostId && '👑 المضيف',
      !p.online && 'غير متصل',
      p.role && p.id !== state.me.id && `${ROLES[p.role][0]} ${ROLES[p.role][1]}`,
      note && note(p),
    ].filter(Boolean).join(' · ')));
  }));
}

function chatBox(messages, title, canWrite) {
  const input = h('input', { id: 'chat', maxlength: 200, placeholder: 'اكتب رسالة…', autocomplete: 'off' });
  const send = (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    act('chat', { text: input.value });
    input.value = '';
  };
  return h('div', { class: 'card' }, h('h3', null, title),
    h('div', { class: 'log' }, messages.map((m) => h('div', null, h('b', null, `${m.name}: `), m.text))),
    canWrite && h('form', { class: 'row', onsubmit: send }, input, h('button', { style: 'flex:0' }, 'إرسال')));
}

/* ---------- الشاشات ---------- */
function home() {
  document.body.className = 'dusk';
  const invited = new URLSearchParams(location.search).get('room') || '';
  const name = h('input', { id: 'name', maxlength: 16, placeholder: 'اسمك', autocomplete: 'nickname' });
  const code = h('input', { id: 'code', maxlength: 4, placeholder: 'رمز الغرفة', value: invited, dir: 'ltr', autocapitalize: 'characters', style: 'text-align:center' });
  app.className = 'enter';
  app.replaceChildren(
    h('div', { class: 'hero' }, '🌙'), h('h1', null, 'مافيا'), h('p', { class: 'muted' }, 'كل لاعب من جواله، والمدينة لا تثق بأحد.'),
    h('div', { class: 'card' }, name),
    h('form', { class: 'card', onsubmit: (e) => { e.preventDefault(); enter('join', { name: name.value, code: code.value }); } }, code, h('button', null, 'انضمام')),
    h('button', { class: 'ghost', onclick: () => enter('create', { name: name.value }) }, 'إنشاء غرفة جديدة'));
}

const screens = {
  lobby() {
    const s = state.settings;
    const host = state.me.id === state.hostId;
    const set = (k, v) => act('settings', { [k]: v });
    const select = (label, key, options, fmt) => h('label', { class: 'setting' }, label,
      h('select', { id: key, disabled: !host, onchange: (e) => set(key, Number(e.target.value)) },
        options.map((o) => h('option', { value: o, selected: s[key] === o }, fmt ? fmt(o) : String(o)))));
    const check = (label, key) => h('label', { class: 'setting' }, label,
      h('input', { id: key, type: 'checkbox', checked: s[key], disabled: !host, onchange: (e) => set(key, e.target.checked) }));
    const secs = (v) => (v < 60 ? `${v} ث` : `${v / 60} د`);
    const invite = async () => {
      const link = `${location.origin}/?room=${state.code}`;
      const text = `انضم للعبة المافيا! الرمز: ${state.code}\n${link}`;
      try { await navigator.clipboard.writeText(text); toast('نُسخت الدعوة'); }
      catch { window.prompt('انسخ الرابط:', link); } // الحافظة تحتاج HTTPS
    };
    const missing = state.min - state.players.length;
    return [
      h('div', { class: 'card' }, h('p', { class: 'muted' }, 'رمز الغرفة'), h('div', { class: 'code' }, state.code), h('button', { onclick: invite }, '📋 نسخ الدعوة')),
      h('h3', null, `اللاعبون (${state.players.length})`),
      grid(),
      host && state.players.some((p) => !p.online) && h('button', { class: 'ghost', onclick: () => state.players.filter((p) => !p.online).forEach((p) => act('kick', { id: p.id })) }, 'إزالة غير المتصلين'),
      h('div', { class: 'card' }, h('h3', null, host ? 'الإعدادات' : 'الإعدادات (يضبطها المضيف)'),
        select('عدد المافيا', 'mafia', [1, 2, 3, 4, 5, 6]),
        check('🩺 الطبيب', 'doctor'), check('🕵️ المحقق', 'detective'), check('🃏 الجوكر', 'jester'),
        select('مدة الليل', 'nightTime', [30, 45, 60, 90], secs),
        select('مدة النقاش', 'dayTime', [60, 120, 180, 300], secs),
        select('مدة التصويت', 'voteTime', [30, 45, 60, 90], secs),
        check('تصويت سري', 'secretVote'), check('شات نصي', 'chat')),
      s.chat && chatBox(state.chat, 'الشات', true),
      host ? h('button', { disabled: missing > 0, onclick: () => act('start') }, missing > 0 ? `بانتظار ${missing} لاعبين` : 'بدء اللعبة')
        : h('p', { class: 'muted' }, 'بانتظار المضيف لبدء اللعبة…'),
      h('button', { class: 'ghost', onclick: () => act('leave') }, 'مغادرة الغرفة'),
    ];
  },

  reveal() {
    return [
      topBar('بطاقتك السرية'),
      h('p', { class: 'muted' }, 'تأكد أن لا أحد ينظر إلى شاشتك.'),
      roleCard(),
      h('button', { disabled: state.me.ready, onclick: () => act('ready') }, state.me.ready ? `بانتظار البقية (${state.readyCount}/${state.players.length})` : 'جاهز'),
    ];
  },

  night() {
    const { role, alive, id } = state.me;
    const out = [topBar(`🌙 الليلة ${state.round}`)];
    const pick = (target) => act('night', { target });
    const mine = state.players.find((p) => p.id === state.myPick);
    if (!alive) out.push(h('h2', null, 'أنت خارج اللعبة 👻'), grid());
    else if (role === 'mafia') {
      const count = (p) => {
        const n = Object.values(state.mafiaVotes).filter((t) => t === p.id).length;
        return n ? `🎯 ${n}` : '';
      };
      out.push(h('h2', null, 'اختاروا الضحية'), h('p', { class: 'muted' }, 'عند التعادل تُختار الضحية عشوائياً بين المتعادلين.'),
        grid({ pick, selected: state.myPick, canPick: (p) => p.role !== 'mafia', note: count }),
        chatBox(state.mafiaChat, 'همس المافيا', true));
    } else if (role === 'doctor') {
      out.push(h('h2', null, mine ? `تحمي الليلة: ${mine.name}` : 'من تحمي الليلة؟'),
        grid({ pick: !state.myPick && pick, selected: state.myPick, canPick: (p) => p.id !== id || !state.selfSaveUsed }));
    } else if (role === 'detective') {
      const last = state.findings.find((f) => f.round === state.round);
      out.push(h('h2', null, 'ممن تتحقق؟'),
        last && h('div', { class: `card announce ${last.mafia ? 'death' : 'saved'}` }, `${last.name}: ${last.mafia ? 'مافيا 🔪' : 'بريء ✅'}`),
        grid({ pick: !state.myPick && pick, selected: state.myPick, canPick: (p) => p.id !== id }));
    } else {
      out.push(h('div', { class: 'hero' }, '😴'), h('h2', null, 'المدينة نائمة… انتظر بزوغ الفجر'));
    }
    // البطاقة مخفية افتراضياً، لكن شاشة الاختيار نفسها تكشف الدور
    out.push(roleCard());
    return out;
  },

  day() {
    return [
      topBar(`☀️ النهار ${state.round}`),
      state.announcement && h('div', { class: `card announce ${state.announcement.type}` }, state.announcement.text),
      !state.me.alive && h('p', { class: 'muted' }, 'أنت خارج اللعبة، شاهد بصمت 👻'),
      findings(),
      grid(),
      state.settings.chat && chatBox(state.chat, 'النقاش', state.me.alive),
      roleCard(),
      state.me.id === state.hostId && h('button', { class: 'ghost', onclick: () => act('skipDay') }, 'إنهاء النقاش وبدء التصويت'),
    ];
  },

  vote() {
    const pick = (target) => act('vote', { target });
    const aliveCount = state.players.filter((p) => p.alive).length;
    const votesFor = (p) => {
      if (!state.votes) return '';
      const n = Object.values(state.votes).filter((t) => t === p.id).length;
      return n ? `🗳️ ${n}` : '';
    };
    return [
      topBar('🗳️ التصويت'),
      h('p', { class: 'muted' }, `صوّت ${state.votedCount} من ${aliveCount}. يمكنك تغيير صوتك قبل اكتمال الأصوات.`),
      grid({ pick: state.me.alive && pick, selected: state.myPick, canPick: (p) => p.id !== state.me.id, note: votesFor }),
      state.me.alive && h('button', { class: state.myPick === 'skip' ? '' : 'ghost', onclick: () => pick('skip') }, 'تخطي'),
      state.settings.chat && chatBox(state.chat, 'النقاش', state.me.alive),
      findings(),
    ];
  },

  result() {
    const r = state.result;
    return [
      topBar('نتيجة التصويت'),
      h('div', { class: `card announce ${r.outId ? 'death' : ''}` },
        r.outId ? `طُرد «${r.outName}» وكان دوره: ${ROLES[r.outRole][0]} ${ROLES[r.outRole][1]}` : 'لم يُطرد أحد.'),
      h('div', { class: 'card' }, r.tally.length ? r.tally.map((t) => h('div', { class: 'setting' }, h('span', null, t.name), h('b', null, String(t.count)))) : h('p', { class: 'muted' }, 'لم يصوّت أحد'),
        r.ballots && r.ballots.map((b) => h('small', null, `${b.voter} ← ${b.target}`))),
    ];
  },

  ended() {
    const title = { citizens: '🎉 فاز المواطنون', mafia: '🔪 فازت المافيا', jester: '🃏 فاز الجوكر' }[state.winner];
    return [
      h('h1', null, title),
      state.result?.outName && h('p', { class: 'muted' }, `آخر المطرودين: ${state.result.outName}`),
      state.announcement && h('p', { class: 'muted' }, state.announcement.text),
      h('div', { class: 'card' }, state.players.map((p) => h('div', { class: 'setting' },
        h('span', null, `${p.alive ? '' : '💀 '}${p.name}`), h('b', null, `${ROLES[p.role][0]} ${ROLES[p.role][1]}`)))),
      state.me.id === state.hostId ? h('button', { onclick: () => act('again') }, 'لعب جولة جديدة بنفس اللاعبين')
        : h('p', { class: 'muted' }, 'بانتظار المضيف لجولة جديدة…'),
      h('button', { class: 'ghost', onclick: () => act('leave') }, 'مغادرة الغرفة'),
    ];
  },
};

// سجل المحقق مخفي مع البطاقة
function findings() {
  if (!showRole || !state.findings?.length) return null;
  return h('div', { class: 'card' }, h('h3', null, 'سجل تحقيقاتك'),
    state.findings.map((f) => h('div', null, `${f.name}: ${f.mafia ? 'مافيا 🔪' : 'بريء ✅'}`)));
}

function render() {
  // نحفظ ما يكتبه اللاعب وموضع التمرير قبل إعادة الرسم
  const old = document.getElementById('chat');
  const draft = old?.value || '';
  const focused = old && document.activeElement === old;
  const y = scrollY;
  const phase = state.phase;
  document.body.className = ['night', 'reveal'].includes(phase) ? 'night' : ['day', 'vote', 'result'].includes(phase) ? 'day' : 'dusk';
  app.className = lastScreen === phase ? '' : 'enter';
  app.replaceChildren(...screens[phase]().filter(Boolean));
  const input = document.getElementById('chat');
  if (input) { input.value = draft; if (focused) input.focus({ preventScroll: true }); }
  document.querySelectorAll('.log').forEach((l) => { l.scrollTop = l.scrollHeight; });
  scrollTo(0, lastScreen === phase ? y : 0);
  if (lastScreen !== phase) navigator.vibrate?.(150);
  lastScreen = phase;
}

if (!session) home();
