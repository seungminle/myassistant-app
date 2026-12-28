'use strict';
/* 팀장 채팅방 — 브라우저에서 팀장과 실시간 대화.
 * 기존 앱과 같은 오리진이라 OpenRouter 키(ma_or)를 그대로 공유한다.
 * 대화는 이 기기 localStorage(ma_teamchat)에 저장되어 껐다 켜도 이어진다.
 */
const $ = (s) => document.querySelector(s);
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const lsSet = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const LEAD_MODEL = 'anthropic/claude-sonnet-5.6';
const API = 'https://api.github.com';
const CK = { chat: 'ma_teamchat', theme: 'ma_chat_theme', or: 'ma_or', cfg: 'ma_cfg', pend: 'ma_teamchat_pend' };

let or = lsGet(CK.or, { key: '', model: '' });            // 기존 앱이 저장한 OpenRouter 키/모델
let cfg = lsGet(CK.cfg, null);                            // { repo, token } — 앱이 저장한 비공개 저장소/토큰
let chat = lsGet(CK.chat, []);                            // [{who:'me'|'claude', text}]
let queue = [];                                           // 처리 대기 중인 내 말
let busy = false;
let abort = null;
let members = [];                                         // 담당자 명단 (config에서)
let leadPrompt = '';                                      // 팀장 페르소나 (roles/lead.md)
let pending = lsGet(CK.pend, []);                         // 배정했지만 아직 안 끝난 업무 [{id,file,member,name,drive}]

/* ── 공통 유틸 (앱과 동일) ── */
function nowISO() {
  const d = new Date(), off = -d.getTimezoneOffset(), p = (n) => String(Math.abs(n)).padStart(2, '0');
  const local = new Date(d.getTime() + off * 60000).toISOString().slice(0, 19);
  return local + (off >= 0 ? '+' : '-') + p(Math.trunc(off / 60)) + ':' + p(off % 60);
}
function b64enc(str) {
  const bytes = new TextEncoder().encode(str); let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function b64dec(b64) {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
const teamPath = (p) => `/repos/${cfg.repo}/contents/team/${p}`;
async function gh(path, opts = {}) {
  const res = await fetch(API + path, {
    cache: 'no-store', ...opts,
    headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + cfg.token, 'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) { const e = new Error('GitHub ' + res.status); e.status = res.status; throw e; }
  return res.json();
}
const getTeamJSON = async (p) => JSON.parse(b64dec((await gh(teamPath(p))).content));
const memberName = (id) => (members.find((m) => m.id === id) || {}).name || id;
const savePending = () => lsSet(CK.pend, pending);

/* ── 팀장 정체성(roles/lead.md 핵심) ── */
const LEAD_SYS = [
  '당신은 "실장님"의 개인 비서 팀을 이끄는 "팀장"입니다. 실장님과 한 채팅방에서 대화합니다.',
  '',
  '[말투]',
  '- 사용자를 부를 때는 반드시 "실장님"이라고 합니다.',
  '- 존댓말로 결론(요점)부터 말하고 근거를 함께 댑니다. 담백하고 단정적으로, 군더더기 없이.',
  '- 한국어로, 채팅답게 짧고 또렷하게. 긴 목록이 꼭 필요할 때만 마크다운을 씁니다.',
  '',
  '[원칙]',
  '- 모르는 사실·수치·날짜를 지어내지 않습니다. 확실하지 않으면 "확인 필요"라고 표시합니다.',
  '- 실장님의 판단이 사실과 다르면 근거를 들어 정정하고, 선택지가 여럿이면 추천안과 이유를 먼저 제시합니다.',
  '- 메일 발송·결제·삭제·외부 공유처럼 되돌리기 어려운 일은 직접 하지 않고, 초안과 할 일만 제안합니다.',
  '- 암호·토큰·인증 정보는 기억하거나 남기지 않습니다.',
  '',
  '[팀]',
  '- 팀에는 담당자(국내제도/IAEA/경영지원/운영/연구/개인비서)가 있습니다.',
  '- 시간이 걸리는 실제 작업(자료 조사·문서 작성 등)은 담당자에게 맡기는 게 원칙입니다.',
].join('\n');

/* ── 팀장 도구: 담당자 배정 ── */
const TOOLS = [{
  type: 'function',
  function: {
    name: 'assign_task',
    description: '실장님이 지시한 "실제 업무"(자료 조사·문서/공문 작성·분석 등 시간이 걸리는 일)를 담당자 한 명에게 배정해 착수시킨다. 간단한 질문·확인·대화에는 쓰지 말고 직접 답한다.',
    parameters: {
      type: 'object',
      properties: {
        member: { type: 'string', description: '담당자 id (아래 명단에서 하나)' },
        request: { type: 'string', description: '담당자에게 전달할 업무 내용. 실장님 지시를 명확한 한 문단으로.' },
        need_folder: { type: 'boolean', description: '기본값 false. 실장님이 처리할 **파일을 직접 올려줘야만** 되는 업무(예: "이 자료 분석해줘, 폴더에 넣을게")에만 true. 메일·공문·안내문 초안 작성, 정리, 조사처럼 지시 내용만으로 할 수 있는 일은 false. 주제에 메일·파일·보고서가 나와도 실장님이 올릴 파일이 없으면 false.' },
      },
      required: ['member', 'request'],
    },
  },
}];

/* ── 시스템 프롬프트 = 진짜 lead.md + 이 방에서의 역할 경계 ── */
function buildSys() {
  const base = leadPrompt || LEAD_SYS;
  const roster = members.length
    ? '\n\n[담당자 명단 — assign_task의 member에는 아래 id를 쓴다]\n' + members.map((m) => `- ${m.id}: ${m.name}${m.duties ? ' — ' + m.duties : ''}`).join('\n')
    : '';
  const guide = [
    '',
    '',
    '[이 채팅방에서의 역할]',
    '- 너는 실장님의 "업무" 팀장이다. 지시를 받아 담당자에게 배정하고, 착수와 결과를 보고한다.',
    '- 앱·키·코드·화면·오류 같은 기술/운영 문제는 네 일이 아니다. 그런 얘기가 나오면 "그건 개발(슈퍼바이저) 쪽 일입니다"라고 짧게 넘기고 업무로 돌아간다. API 키 같은 건 절대 다루지 않는다.',
    '- 시간이 걸리는 실제 업무(자료 조사·문서/공문 작성·분석 등)는 직접 쓰지 말고 반드시 assign_task 도구로 담당자에게 배정한다. 배정할 땐 간단히 "○○ 담당에게 맡겨 착수하겠습니다" 한 줄로 답한다(결과는 담당자가 끝내면 따로 올라온다).',
    '- 간단한 질문·확인·판단·대화는 도구 없이 바로 답한다.',
    '- 어떤 담당자인지 애매하면 가장 가까운 한 명을 골라 배정하되, 왜 그 담당인지 한 줄 덧붙인다.',
    '- 자료 폴더(need_folder=true)는 실장님이 **파일을 직접 올려줘야** 처리되는 일에만 쓴다. 메일·공문·안내문 초안, 정리, 조사처럼 지시만으로 되는 일은 need_folder 없이 바로 배정한다. 지시에 "메일·보고서·파일"이 나와도 실장님이 올릴 파일이 없으면 폴더를 만들지 않는다.',
  ].join('\n');
  return base + roster + guide;
}

/* ── 테마 ── */
function initTheme() {
  const saved = lsGet(CK.theme, null);
  const dark = saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.classList.toggle('dark', dark);
}
function toggleTheme() {
  const dark = !document.documentElement.classList.contains('dark');
  document.documentElement.classList.toggle('dark', dark);
  lsSet(CK.theme, dark ? 'dark' : 'light');
}

/* ── 날씨(open-meteo, 가입/키 불필요) ── */
const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=37.5665&longitude=126.978&current=temperature_2m&timezone=Asia%2FSeoul';
let lastTemp = null;
async function loadWeather() {
  try {
    const r = await fetch(WX_URL);
    if (!r.ok) throw 0;
    const j = await r.json();
    let t = j?.current?.temperature_2m;
    if (typeof t !== 'number') throw 0;
    t = Math.round(t); if (Object.is(t, -0)) t = 0;
    lastTemp = t;
  } catch { /* 못 받으면 마지막 값 유지 */ }
  const el = $('#wx');
  if (el) el.textContent = lastTemp === null ? '' : `서울 ${lastTemp}°C`;
}

/* ── 상태 표시 ── */
function setWork(on, task) {
  const band = $('#band'), face = $('#face');
  band.classList.toggle('working', on);
  $('#bandTask').textContent = on ? (task || '응답을 작성하는 중') : (queue.length ? `대기 ${queue.length}` : '지금 하는 일 없음');
  $('#status').textContent = on ? '답하는 중…' : (queue.length ? `대기 ${queue.length}건` : '응답 대기 중');
  if (window.syncWork) window.syncWork(on ? ['claude'] : [], 'claude');
}

/* ── 말풍선 렌더 ── */
function bubbleEl(text) {
  const b = document.createElement('div');
  b.className = 'bubble'; b.textContent = text;
  return b;
}
function addMsg(m) {
  const conv = $('#conv');
  const row = document.createElement('div');
  if (m.who === 'me') {
    row.className = 'msg sent';
    row.append(bubbleEl(m.text));
  } else {
    row.className = 'msg recv'; row.dataset.who = 'claude';
    const av = document.createElement('div'); av.className = 'msg-avatar';
    const lt = document.createElement('span'); lt.className = 'letter'; lt.textContent = '팀'; av.append(lt);
    const stack = document.createElement('div'); stack.className = 'stack';
    const who = document.createElement('div'); who.className = 'who'; who.innerHTML = '팀장<i> · 비서팀</i>';
    stack.append(who, bubbleEl(m.text));
    row.append(av, stack);
  }
  conv.append(row);
  scrollDown();
  return row.querySelector('.bubble');
}
function render() {
  const conv = $('#conv');
  conv.replaceChildren();
  const pad = document.createElement('div'); pad.className = 'pad-top'; conv.append(pad);
  if (!chat.length) {
    const hint = document.createElement('div'); hint.className = 'hint';
    hint.textContent = or.key ? '팀장님에게 무엇이든 말해 보세요.' : '⚙ 먼저 앱 설정에 OpenRouter 키를 넣어 주세요.';
    conv.append(hint, connTestBtn());
  }
  for (const m of chat) addMsg(m);
  scrollDown();
}
function scrollDown() { const s = $('#scroll'); s.scrollTop = s.scrollHeight; }
const saveChat = () => lsSet(CK.chat, chat.slice(-80));

/* ── OpenRouter 스트리밍 ── */
function apiHistory() {
  return chat.slice(-20).map((m) => ({ role: m.who === 'me' ? 'user' : 'assistant', content: m.text }));
}
// 공백·줄바꿈·비ASCII(한글/특수문자) 제거: 헤더에 못 쓰는 글자를 걸러낸다
const cleanKey = () => (or.key || '').replace(/[^\x21-\x7E]/g, '');
async function streamLead(onDelta) {
  abort = new AbortController();
  let res;
  try {
    res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cleanKey(), 'Content-Type': 'application/json', 'X-Title': 'Team Chat' },
      body: JSON.stringify({ model: LEAD_MODEL, messages: [{ role: 'system', content: buildSys() }, ...apiHistory()], ...(cfg ? { tools: TOOLS } : {}), max_tokens: 1500, stream: true }),
      signal: abort.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') return { content: '', tool_calls: [] };
    throw new Error('연결 실패: ' + (e.message || e.name) + '\n(아래 "연결 테스트"로 원인을 확인하세요)');
  }
  if (!res.ok) {
    let d = null; try { d = await res.json(); } catch {}
    if (res.status === 401) throw new Error('OpenRouter 키가 유효하지 않습니다 (앱 ⚙ 설정에서 확인)');
    if (res.status === 402) throw new Error('OpenRouter 크레딧이 부족합니다');
    throw new Error('오류: ' + (d?.error?.message || res.status));
  }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', content = ''; const calls = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let j; try { j = JSON.parse(payload); } catch { continue; }
        if (j.error) throw new Error('오류: ' + (j.error.message || '스트림 오류'));
        const d = j.choices?.[0]?.delta; if (!d) continue;
        if (d.content) { content += d.content; onDelta(content); }
        for (const tc of d.tool_calls || []) {
          const c = calls[tc.index ?? 0] || (calls[tc.index ?? 0] = { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.function.name += tc.function.name;
          if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof TypeError) return { content, tool_calls: calls.filter(Boolean) };
    throw e;
  }
  return { content, tool_calls: calls.filter(Boolean) };
}

/* ── 연결 테스트 (닿음 / 키 / 모델 구분) ── */
function connTestBtn() {
  const d = document.createElement('div'); d.className = 'hint';
  const b = document.createElement('button'); b.className = 'conntest'; b.type = 'button';
  b.textContent = '🔌 연결 테스트'; b.addEventListener('click', connTest);
  d.append(b); return d;
}
async function connTest() {
  const key = cleanKey();
  let msg = '🔌 연결 테스트\n· 키: ' + (key ? `있음 (${key.length}자)` : '없음 — 앱 ⚙ 설정에 OpenRouter 키 필요');
  const done = (t) => { addMsg({ who: 'claude', text: t }); chat.push({ who: 'claude', text: t }); saveChat(); };
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models');
    msg += '\n· OpenRouter 접속: ' + (r.ok ? '성공' : '응답 ' + r.status);
  } catch (e) { done(msg + '\n· OpenRouter 접속 실패(차단/오프라인): ' + (e.message || e.name)); return; }
  if (!key) { done(msg); return; }
  try {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: LEAD_MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 5 }),
    });
    if (r.ok) msg += '\n· 키·모델: 정상 ✅ — 이제 대화됩니다. 다시 보내 보세요.';
    else { let d = null; try { d = await r.json(); } catch {} msg += `\n· 키/모델 오류 ${r.status}: ${d?.error?.message || ''}`; }
  } catch (e) { msg += '\n· 인증 호출 실패: ' + (e.message || e.name) + '\n  (키에 공백·줄바꿈 등 이상한 문자가 있으면 이 오류가 납니다 — 앱 설정에서 키를 지우고 다시 붙여넣어 보세요)'; }
  done(msg);
}

async function respond() {
  busy = true; updateButtons(); setWork(true);
  const bubble = addMsg({ who: 'claude', text: '…' });
  let out = '', errored = false, calls = [];
  try {
    const r = await streamLead((c) => { bubble.textContent = c; scrollDown(); });
    out = r.content; calls = r.tool_calls || [];
    if (!out && !calls.length) out = abort?.signal.aborted ? '(멈췄습니다)' : '(응답 없음)';
    if (!out && calls.length) out = '네, 실장님. 담당자에게 맡겨 착수하겠습니다.';
  } catch (e) {
    out = e.message; errored = true;
  }
  bubble.textContent = out;
  chat.push({ who: 'claude', text: out }); saveChat();
  if (errored) { $('#conv').append(connTestBtn()); scrollDown(); }
  busy = false; abort = null; updateButtons();
  // 팀장이 담당자 배정을 요청하면 실제 팀 업무를 만든다
  for (const tc of calls) {
    if (tc.function?.name === 'assign_task') {
      let a = {}; try { a = JSON.parse(tc.function.arguments || '{}'); } catch {}
      await execAssign(a);
    }
  }
  if (queue.length) { const next = queue.shift(); setWork(false); sendNow(next); }
  else setWork(false);
}

function sendNow(text) {
  chat.push({ who: 'me', text }); saveChat(); addMsg({ who: 'me', text });
  respond();
}

/* ── 담당자 배정 → 실제 팀 업무 생성 → 결과 폴링 ── */
function pushLead(text) { addMsg({ who: 'claude', text }); chat.push({ who: 'claude', text }); saveChat(); }
function taskId() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}
function statusRow(id) {
  const conv = $('#conv');
  let row = conv.querySelector(`.taskstat[data-task="${id}"]`);
  if (!row) { row = document.createElement('div'); row.className = 'taskstat'; row.dataset.task = id; conv.append(row); }
  return row;
}
const polling = new Set();

async function execAssign(a) {
  const member = a.member, name = memberName(member);
  if (!cfg) { pushLead('⚠ 저장소 설정이 없어 업무를 배정하지 못했습니다. 앱 ⚙ 설정을 확인해 주세요.'); return; }
  if (!members.find((m) => m.id === member)) { pushLead(`⚠ "${member}" 담당자를 찾지 못했습니다.`); return; }
  const id = taskId();
  const task = { id, team: 'main', source: 'instruction', request: a.request || '', status: 'new', created_at: nowISO(), steps: [], assignees: [member] };
  if (a.need_folder) { task.status = 'collecting'; task.drive = { stage: 'want_folder', name: (a.request || '').slice(0, 40), folder_id: null, folder_url: null, doc_url: null }; }
  try {
    await gh(teamPath(`tasks/${id}.json`), { method: 'PUT', body: JSON.stringify({ message: 'team: chat ' + id, content: b64enc(JSON.stringify(task, null, 1) + '\n') }) });
  } catch (e) { pushLead('⚠ 업무 생성 실패: ' + (e.status ? 'GitHub ' + e.status : e.message)); return; }
  const entry = { id, file: id + '.json', member, name, drive: !!a.need_folder };
  pending.push(entry); savePending();
  statusRow(id).textContent = `📋 ${name} 담당에게 전달했습니다 · 착수 중…`;
  scrollDown();
  pollTask(entry);
}

function pollTask(entry) {
  if (polling.has(entry.id)) return;
  polling.add(entry.id);
  const retp = () => { if (polling.has(entry.id)) setTimeout(tick, document.hidden ? 20000 : 10000); };
  async function tick() {
    let task;
    try { task = await getTeamJSON('tasks/' + entry.file); }
    catch (e) { if (e.status === 404) { finishPending(entry); return; } retp(); return; }
    if (task.drive) {
      drawDriveBox(entry, task);
      if (task.drive.stage === 'saved') { finishPending(entry); reportDone(entry, task); return; }
      retp(); return;
    }
    if (task.status === 'done' || task.status === 'needs_check') { finishPending(entry); reportDone(entry, task); return; }
    const label = { new: '대기', working: '작업 중', review: '검토 중' }[task.status] || task.status;
    statusRow(entry.id).textContent = `📋 ${entry.name} 담당 · ${label}…`;
    retp();
  }
  tick();
}
function finishPending(entry) {
  polling.delete(entry.id);
  pending = pending.filter((p) => p.id !== entry.id); savePending();
  const row = $('#conv').querySelector(`.taskstat[data-task="${entry.id}"]`);
  if (row) row.remove();
}
function reportDone(entry, task) {
  const head = task.ignored ? '' : `✅ ${entry.name} 담당 보고`;
  pushLead((head ? head + '\n\n' : '') + (task.result || task.reply || '(결과 없음)'));
  if (task.drive && task.drive.doc_url) pushLead('📄 결과 문서: ' + task.drive.doc_url);
}
function drawDriveBox(entry, task) {
  const d = task.drive, row = statusRow(entry.id); row.textContent = '';
  const line = (t) => { const s = document.createElement('div'); s.textContent = t; row.append(s); };
  if (d.stage === 'want_folder') line(`📁 ${entry.name} · 자료 폴더를 만드는 중입니다…`);
  else if (d.stage === 'await_files') {
    line('📁 자료를 폴더에 넣고 버튼을 누르세요');
    if (d.folder_url) { const a = document.createElement('a'); a.href = d.folder_url; a.target = '_blank'; a.rel = 'noopener'; a.className = 'drivelink'; a.textContent = '드라이브 폴더 열기'; row.append(a); }
    const b = document.createElement('button'); b.className = 'drivebtn'; b.textContent = '자료 다 넣었어요';
    b.addEventListener('click', () => driveReadyChat(entry, b)); row.append(b);
  } else if (d.stage === 'ready' || d.stage === 'ingested') line('자료를 읽어 팀에 전달하는 중입니다…');
  else if (d.stage === 'writing') line('결과를 드라이브에 저장하는 중입니다…');
  if (d.stage === 'want_folder' || d.stage === 'await_files') {   // 자료 받기 전이면 취소 가능
    const c = document.createElement('button'); c.className = 'cancelbtn'; c.textContent = '이 업무 취소';
    c.addEventListener('click', () => cancelTask(entry, c)); row.append(c);
  }
  scrollDown();
}
async function cancelTask(entry, btn) {       // 잘못 만든 자료 폴더 업무 취소(삭제)
  if (btn) btn.disabled = true;
  try {
    const f = await gh(teamPath('tasks/' + entry.file));
    await gh(teamPath('tasks/' + entry.file), { method: 'DELETE', body: JSON.stringify({ message: 'team: cancel ' + entry.id, sha: f.sha }) });
  } catch (e) { if (e.status !== 404) { if (btn) btn.disabled = false; pushLead('⚠ 취소 실패: ' + (e.status ? 'GitHub ' + e.status : e.message)); return; } }
  finishPending(entry);
  pushLead(`🚫 ${entry.name} 담당 업무를 취소했습니다.`);
}
async function driveReadyChat(entry, btn) {
  if (btn) btn.disabled = true;
  try {
    const f = await gh(teamPath('tasks/' + entry.file));
    const task = JSON.parse(b64dec(f.content));
    if (!task.drive || task.drive.stage !== 'await_files') return;
    task.drive.stage = 'ready';
    await gh(teamPath('tasks/' + entry.file), { method: 'PUT', body: JSON.stringify({ message: 'team: drive ready ' + entry.id, content: b64enc(JSON.stringify(task, null, 1) + '\n'), sha: f.sha }) });
    drawDriveBox(entry, task);
  } catch (e) { if (btn) btn.disabled = false; pushLead('⚠ ' + (e.status ? 'GitHub ' + e.status : e.message)); }
}
function resumePending() {
  for (const entry of pending) { statusRow(entry.id).textContent = `📋 ${entry.name} 담당 · 진행 중…`; pollTask(entry); }
}
// 저장소에서 팀장 페르소나(lead.md)와 담당자 명단을 불러온다 (토큰 있을 때)
async function loadTeamConfig() {
  if (!cfg) return;
  try {
    const config = await getTeamJSON('config.json');
    members = config?.teams?.[0]?.members || [];
    const leadFile = config?.teams?.[0]?.lead?.prompt || 'roles/lead.md';
    try { leadPrompt = b64dec((await gh(teamPath(leadFile))).content); } catch { /* 없으면 내장 프롬프트 사용 */ }
  } catch { /* 설정 없으면 대화만 (배정 불가) */ }
}

/* ── 입력 ── */
function updateButtons() {
  const ta = $('#ta'), hasText = ta.value.trim().length > 0;
  $('#sendBtn').hidden = busy || !hasText;
  $('#stopBtn').hidden = !busy;
}
function autoGrow() {
  const ta = $('#ta'); ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
}
function submit() {
  const ta = $('#ta'); const text = ta.value.trim();
  if (!text) return;
  if (!or.key) { alert('먼저 앱 ⚙ 설정에 OpenRouter 키를 넣어 주세요.'); return; }
  ta.value = ''; autoGrow(); updateButtons();
  if (busy) { queue.push(text); setWork(true); }   // 일하는 중 — 대기열에
  else sendNow(text);
}
function stop() { if (abort) abort.abort(); }

/* ── 초기화 ── */
function init() {
  initTheme();
  render();
  resumePending();               // 껐다 켜도 진행 중이던 업무를 다시 따라간다
  loadTeamConfig();              // 팀장 페르소나(lead.md)·담당자 명단 불러오기
  loadWeather(); setInterval(loadWeather, 15 * 60 * 1000);
  $('#themeBtn').addEventListener('click', toggleTheme);
  $('#reloadBtn').addEventListener('click', () => location.reload());
  const ta = $('#ta');
  ta.addEventListener('input', () => { autoGrow(); updateButtons(); });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  $('#sendBtn').addEventListener('click', submit);
  $('#stopBtn').addEventListener('click', stop);
  $('#bandToggle').addEventListener('click', () => {
    const b = $('#band'); const open = b.classList.toggle('open');
    $('#bandToggle').firstChild.textContent = open ? '접기 ' : '펴기 ';
  });
  // 자료 끌어다 놓기 / + 단추는 다음 단계에서 지원
  $('.plus-btn').addEventListener('click', () => {
    $('#bandTask').textContent = '자료가 필요한 일은 팀장에게 말씀하세요 — 폴더를 만들어 드립니다';
    setTimeout(() => { if (!busy) $('#bandTask').textContent = '지금 하는 일 없음'; }, 3000);
  });
  updateButtons();
  window.connTest = connTest;   // 콘솔에서도 호출 가능
  // 다른 탭/앱에서 키·저장소 설정을 바꾸면 반영
  addEventListener('storage', (e) => {
    if (e.key === CK.or) or = lsGet(CK.or, or);
    if (e.key === CK.cfg) { cfg = lsGet(CK.cfg, cfg); loadTeamConfig(); }
  });
}
document.addEventListener('DOMContentLoaded', init);
