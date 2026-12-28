'use strict';
/* 팀장 채팅방 — 브라우저에서 팀장과 실시간 대화.
 * 기존 앱과 같은 오리진이라 OpenRouter 키(ma_or)를 그대로 공유한다.
 * 대화는 이 기기 localStorage(ma_teamchat)에 저장되어 껐다 켜도 이어진다.
 */
const $ = (s) => document.querySelector(s);
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const lsSet = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const LEAD_MODEL = 'anthropic/claude-sonnet-5.6';
const CK = { chat: 'ma_teamchat', theme: 'ma_chat_theme', or: 'ma_or' };

let or = lsGet(CK.or, { key: '', model: '' });            // 기존 앱이 저장한 OpenRouter 키/모델
let chat = lsGet(CK.chat, []);                            // [{who:'me'|'claude', text}]
let queue = [];                                           // 처리 대기 중인 내 말
let busy = false;
let abort = null;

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
  '- 시간이 걸리는 실제 작업(자료 조사·문서 작성 등)은 담당자에게 맡기는 게 원칙이지만, 지금 이 방에서는 팀장이 직접 대화로 돕습니다. 담당자에게 넘겨야 할 큰 일이면 "○○ 담당에게 맡기면 좋겠습니다"라고 먼저 알려 주세요.',
].join('\n');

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
      body: JSON.stringify({ model: LEAD_MODEL, messages: [{ role: 'system', content: LEAD_SYS }, ...apiHistory()], max_tokens: 1500, stream: true }),
      signal: abort.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') return '';
    throw new Error('연결 실패: ' + (e.message || e.name) + '\n(아래 "연결 테스트"로 원인을 확인하세요)');
  }
  if (!res.ok) {
    let d = null; try { d = await res.json(); } catch {}
    if (res.status === 401) throw new Error('OpenRouter 키가 유효하지 않습니다 (앱 ⚙ 설정에서 확인)');
    if (res.status === 402) throw new Error('OpenRouter 크레딧이 부족합니다');
    throw new Error('오류: ' + (d?.error?.message || res.status));
  }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', content = '';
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
        const dc = j.choices?.[0]?.delta?.content;
        if (dc) { content += dc; onDelta(content); }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') return content;
    if (e instanceof TypeError) return content; // 중단/연결끊김: 받은 만큼 유지
    throw e;
  }
  return content;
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
  let out = '', errored = false;
  try {
    out = await streamLead((c) => { bubble.textContent = c; scrollDown(); });
    if (!out) out = abort?.signal.aborted ? '(멈췄습니다)' : '(응답 없음)';
  } catch (e) {
    out = e.message; errored = true;
  }
  bubble.textContent = out;
  chat.push({ who: 'claude', text: out }); saveChat();
  if (errored) { $('#conv').append(connTestBtn()); scrollDown(); }
  busy = false; abort = null; updateButtons();
  // 대기 중인 말 처리
  if (queue.length) { const next = queue.shift(); setWork(false); sendNow(next); }
  else setWork(false);
}

function sendNow(text) {
  chat.push({ who: 'me', text }); saveChat(); addMsg({ who: 'me', text });
  respond();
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
    $('#bandTask').textContent = '파일 첨부는 다음 단계에서 지원됩니다';
    setTimeout(() => { if (!busy) $('#bandTask').textContent = '지금 하는 일 없음'; }, 2500);
  });
  updateButtons();
  window.connTest = connTest;   // 콘솔에서도 호출 가능
  // 다른 탭/앱에서 키를 바꾸면 반영
  addEventListener('storage', (e) => { if (e.key === CK.or) or = lsGet(CK.or, or); });
}
document.addEventListener('DOMContentLoaded', init);
