'use strict';
/* 나만의 비서 - 1단계: 할 일 + 아이디어
 * 데이터는 비공개 GitHub 저장소의 data/todos.json, data/ideas.json 에 저장된다.
 * 모든 변경은 "연산(op)" 으로 기록 -> 최신 파일을 받아 연산을 적용 -> 저장 (충돌 시 재시도).
 * 따라서 Claude가 같은 파일을 동시에 고쳐도 서로의 변경을 덮어쓰지 않는다.
 */
const API = 'https://api.github.com';
const FILES = { todos: 'data/todos.json', ideas: 'data/ideas.json' };
const LS = { cfg: 'ma_cfg', cache: 'ma_cache', queue: 'ma_queue', or: 'ma_or', chat: 'ma_chat' };
const DEFAULT_MODEL = 'anthropic/claude-sonnet-5.5';

const $ = (s) => document.querySelector(s);
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const lsSet = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let cfg = lsGet(LS.cfg, null);                       // { repo, token }
let cache = lsGet(LS.cache, { todos: { items: [], sha: null }, ideas: { items: [], sha: null } });
let queue = lsGet(LS.queue, []);                     // 아직 저장되지 않은 변경들
let or = lsGet(LS.or, { key: '', model: DEFAULT_MODEL });   // OpenRouter 키/모델 (이 기기에만 저장)
let chat = lsGet(LS.chat, []);                               // [{role, content, actions?, error?}]
let chatBusy = false;
let tab = 'all';          // all | todos | ideas | chat | events
let kind = 'todos';       // 입력창이 추가할 종류: todos | ideas
let syncing = false;
let lastError = '';
let showDone = false;
let editingId = null;

/* ---------- 유틸 ---------- */
function nowISO() {
  const d = new Date(), off = -d.getTimezoneOffset(), p = (n) => String(Math.abs(n)).padStart(2, '0');
  const local = new Date(d.getTime() + off * 60000).toISOString().slice(0, 19);
  return local + (off >= 0 ? '+' : '-') + p(Math.trunc(off / 60)) + ':' + p(off % 60);
}
const todayStr = () => nowISO().slice(0, 10);
const uid = (pre) => pre + '_' + todayStr().replace(/-/g, '') + '_' + Math.random().toString(36).slice(2, 6);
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
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
}

/* ---------- GitHub API ---------- */
async function gh(path, opts = {}) {
  const res = await fetch(API + path, {
    cache: 'no-store',
    ...opts,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + cfg.token,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    const e = new Error('HTTP ' + res.status); e.status = res.status;
    try { e.detail = (await res.json()).message; } catch {}
    throw e;
  }
  return res.json();
}
async function fetchFile(name) {
  try {
    const r = await gh(`/repos/${cfg.repo}/contents/${FILES[name]}`);
    const doc = JSON.parse(b64dec(r.content));
    if (!doc || !Array.isArray(doc.items)) throw new Error('데이터 형식 오류: ' + FILES[name]);
    return { items: doc.items, sha: r.sha };
  } catch (e) {
    if (e.status === 404) return { items: [], sha: null };   // 파일이 아직 없음
    throw e;
  }
}
async function putFile(name, items, sha) {
  const body = { message: `update ${FILES[name]}`, content: b64enc(JSON.stringify({ version: 1, items }, null, 2) + '\n') };
  if (sha) body.sha = sha;
  const r = await gh(`/repos/${cfg.repo}/contents/${FILES[name]}`, { method: 'PUT', body: JSON.stringify(body) });
  return r.content.sha;
}

/* ---------- 연산 적용 ---------- */
function applyOp(items, op) {
  if (op.type === 'add') return items.some((i) => i.id === op.item.id) ? items : [...items, op.item];
  if (op.type === 'update') return items.map((i) => (i.id === op.id ? { ...i, ...op.patch, updated_at: op.at } : i));
  if (op.type === 'delete') return items.filter((i) => i.id !== op.id);
  return items;
}
const view = (name) => queue.filter((o) => o.file === name).reduce(applyOp, cache[name].items);
const persist = () => { lsSet(LS.cache, cache); lsSet(LS.queue, queue); };

function mutate(op) {
  op.at = nowISO();
  queue.push(op);
  persist(); render(); flush();
}

function errMsg(e) {
  if (!navigator.onLine || e instanceof TypeError) return '오프라인이거나 네트워크 오류입니다';
  if (e.status === 401) return '토큰이 유효하지 않거나 만료되었습니다 (⚙ 설정에서 다시 입력)';
  if (e.status === 403) return '권한이 없습니다. 토큰의 Contents 권한(읽기/쓰기)을 확인하세요';
  if (e.status === 404) return '저장소를 찾을 수 없습니다. 저장소 이름과 토큰 대상 저장소를 확인하세요';
  return '저장 실패: ' + (e.detail || e.message);
}

async function flush() {
  if (syncing || !cfg) return;
  syncing = true; lastError = ''; renderBanner();
  let ok = false;
  try {
    for (const name of Object.keys(FILES)) {
      const ops = queue.filter((o) => o.file === name);
      if (!ops.length) { cache[name] = await fetchFile(name); continue; }
      for (let attempt = 0; ; attempt++) {
        const remote = await fetchFile(name);
        const items = ops.reduce(applyOp, remote.items);
        try {
          const sha = await putFile(name, items, remote.sha);
          cache[name] = { items, sha };
          queue = queue.filter((o) => !ops.includes(o));
          break;
        } catch (e) {
          if ((e.status === 409 || e.status === 422) && attempt < 3) continue;   // 그 사이 파일이 바뀜 -> 재시도
          throw e;
        }
      }
    }
    ok = true;
  } catch (e) {
    lastError = errMsg(e);
  } finally {
    syncing = false; persist(); render();
    if (ok && queue.length) setTimeout(flush, 0);                                // 동기화 중 추가된 변경
  }
}

/* ---------- 화면 ---------- */
function renderBanner() {
  const b = $('#banner'), s = $('#syncBtn');
  s.classList.toggle('spin', syncing);
  if (!cfg) { b.hidden = true; return; }
  if (lastError) {
    b.className = 'error'; b.hidden = false; b.replaceChildren(
      h('span', {}, lastError + (queue.length ? ` (저장 대기 ${queue.length}건)` : '')),
      h('button', { onclick: flush }, '다시 시도'));
  } else if (queue.length) {
    b.className = 'info'; b.hidden = false;
    b.replaceChildren(h('span', {}, syncing ? '저장 중…' : `저장 대기 ${queue.length}건`));
  } else b.hidden = true;
}

function dueChip(due) {
  const t = todayStr();
  const cls = due < t ? 'chip overdue' : due === t ? 'chip today' : 'chip';
  const [, m, d] = due.split('-');
  const label = due === t ? '오늘' : `${+m}월 ${+d}일`;
  return h('span', { class: cls }, (due < t ? '지남 ' : '') + label);
}

function todoCard(t) {
  if (editingId === t.id) return todoEditor(t);
  return h('div', { class: 'card' + (t.done ? ' done' : '') },
    h('input', { type: 'checkbox', checked: t.done, 'aria-label': '완료',
      onchange: () => mutate({ file: 'todos', type: 'update', id: t.id,
        patch: { done: !t.done, done_at: t.done ? null : nowISO() } }) }),
    h('div', { class: 'body' },
      h('span', { class: 'text', onclick: () => { editingId = t.id; render(); } }, t.text),
      (t.due || t.source === 'claude') && h('div', { class: 'meta' },
        t.due && dueChip(t.due),
        t.source === 'claude' && h('span', { class: 'chip claude' }, 'Claude'))),
    h('div', { class: 'acts' },
      h('button', { 'aria-label': '수정', onclick: () => { editingId = t.id; render(); } }, '✎'),
      h('button', { 'aria-label': '삭제', onclick: () => { if (confirm('삭제할까요?\n' + t.text)) mutate({ file: 'todos', type: 'delete', id: t.id }); } }, '✕')));
}
function todoEditor(t) {
  const txt = h('input', { type: 'text', value: t.text });
  const due = h('input', { type: 'date', value: t.due || '' });
  const save = () => {
    const text = txt.value.trim(); if (!text) return;
    editingId = null;
    mutate({ file: 'todos', type: 'update', id: t.id, patch: { text, due: due.value || null } });
  };
  txt.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  setTimeout(() => txt.focus(), 0);
  return h('div', { class: 'card' }, h('div', { class: 'editform' }, txt,
    h('div', { class: 'row' }, h('span', {}, '기한'), due, h('span', { class: 'grow' }),
      h('button', { onclick: () => { editingId = null; render(); } }, '취소'),
      h('button', { class: 'primary', onclick: save }, '저장'))));
}

function todoGroups() {
  const all = view('todos');
  const open = all.filter((t) => !t.done);
  return {
    all,
    dated: open.filter((t) => t.due).sort((a, b) => a.due.localeCompare(b.due) || (a.created_at || '').localeCompare(b.created_at || '')),
    undated: open.filter((t) => !t.due).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')),
    done: all.filter((t) => t.done).sort((a, b) => (b.done_at || '').localeCompare(a.done_at || '')),
  };
}

function ideaCard(i) {
  return h('div', { class: 'card' },
    h('div', { class: 'body' },
      h('span', { class: 'text' }, i.text),
      i.summary && h('div', { class: 'sub' }, '요약: ' + i.summary),
      (i.source === 'claude') && h('div', { class: 'meta' }, h('span', { class: 'chip claude' }, 'Claude'))),
    h('div', { class: 'acts' },
      h('button', { 'aria-label': '삭제', onclick: () => { if (confirm('삭제할까요?\n' + i.text)) mutate({ file: 'ideas', type: 'delete', id: i.id }); } }, '✕')));
}
const sortedIdeas = () => view('ideas').slice().sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));

function renderDashboard(list) {
  const { dated, undated, done } = todoGroups();
  const t = todayStr();
  const due = dated.filter((x) => x.due <= t).length;
  list.append(h('div', { class: 'sum' },
    `할 일 ${dated.length + undated.length}건` + (due ? ` · 오늘까지 ${due}건` : '') + ` · 아이디어 ${view('ideas').length}건`));
  list.append(h('h3', { class: 'sec' }, `할 일 · 기한 있음 ${dated.length}`));
  if (dated.length) list.append(...dated.map(todoCard)); else list.append(h('div', { class: 'empty small' }, '기한이 있는 할 일이 없습니다'));
  list.append(h('h3', { class: 'sec' }, `할 일 · 기한 없음 ${undated.length}`));
  if (undated.length) list.append(...undated.map(todoCard)); else list.append(h('div', { class: 'empty small' }, '기한이 없는 할 일이 없습니다'));
  const ideas = sortedIdeas();
  list.append(h('h3', { class: 'sec' }, `아이디어 ${ideas.length}`));
  if (!ideas.length) list.append(h('div', { class: 'empty small' }, '아이디어가 없습니다'));
  list.append(...ideas.slice(0, 5).map(ideaCard));
  if (ideas.length > 5) list.append(h('button', { class: 'more', onclick: () => { tab = 'ideas'; kind = 'ideas'; render(); } }, `아이디어 ${ideas.length - 5}건 더 보기`));
  if (done.length) list.append(h('h3', { class: 'sec toggle', onclick: () => { showDone = !showDone; render(); } },
    (showDone ? '▾ ' : '▸ ') + `완료 ${done.length}건`), ...(showDone ? done.map(todoCard) : []));
  list.append(h('h3', { class: 'sec' }, '예정된 기능'),
    h('div', { class: 'card soon' }, h('span', {}, h('b', {}, '일정'), ' (2단계): 구글 캘린더 연동 후 오늘의 일정이 표시됩니다.')),
    h('div', { class: 'card soon' }, h('span', {}, h('b', {}, '아침 브리핑'), ' (3단계): 날씨, 증시, 오늘 할 일 요약이 표시됩니다.')));
}

function renderTodos(list) {
  const { all, dated, undated, done } = todoGroups();
  if (!all.length) list.append(h('div', { class: 'empty' }, '할 일이 없습니다. 위에 입력해 보세요.'));
  if (dated.length) list.append(h('h3', { class: 'sec' }, '기한 있음'), ...dated.map(todoCard));
  if (undated.length) list.append(h('h3', { class: 'sec' }, '기한 없음'), ...undated.map(todoCard));
  if (done.length) {
    list.append(h('h3', { class: 'sec toggle', onclick: () => { showDone = !showDone; render(); } },
      (showDone ? '▾ ' : '▸ ') + `완료 ${done.length}건`));
    if (showDone) list.append(...done.map(todoCard));
  }
}

function renderIdeas(list) {
  const items = sortedIdeas();
  if (!items.length) list.append(h('div', { class: 'empty' }, '아이디어가 없습니다. 위에 한 줄로 적어 보세요.'));
  list.append(...items.map(ideaCard));
}

/* ---------- 비서 채팅 (OpenRouter) ---------- */
const TOOLS = [
  { name: 'add_todo', description: '할 일을 추가한다.', parameters: { type: 'object', properties: {
      text: { type: 'string' }, due: { type: 'string', description: '기한 YYYY-MM-DD. 없으면 생략' } }, required: ['text'] } },
  { name: 'update_todo', description: '할 일의 내용, 기한, 완료 여부를 바꾼다. 기한을 없애려면 due를 빈 문자열로.', parameters: { type: 'object', properties: {
      id: { type: 'string' }, text: { type: 'string' }, due: { type: 'string' }, done: { type: 'boolean' } }, required: ['id'] } },
  { name: 'delete_todo', description: '할 일을 삭제한다. 사용자가 삭제에 동의한 뒤에만 호출한다.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'add_idea', description: '아이디어 메모를 추가한다.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'delete_idea', description: '아이디어를 삭제한다. 사용자가 삭제에 동의한 뒤에만 호출한다.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
].map((f) => ({ type: 'function', function: f }));

function sysPrompt() {
  const { dated, undated } = todoGroups();
  const todos = [...dated, ...undated].map((t) => ({ id: t.id, text: t.text, due: t.due, by: t.source }));
  const ideas = sortedIdeas().slice(0, 30).map((i) => ({ id: i.id, text: i.text, summary: i.summary || undefined }));
  const wd = new Date().toLocaleDateString('ko-KR', { weekday: 'long' });
  return `당신은 사용자의 개인 비서입니다. 한국어로 짧고 분명하게 답합니다.
오늘은 ${todayStr()} ${wd}입니다. "내일", "다음 주 월요일" 같은 표현은 이 날짜 기준으로 YYYY-MM-DD로 계산합니다.
할 일과 아이디어는 도구로 관리합니다. 추가와 수정은 요청대로 바로 처리하고, 처리한 내용을 한두 줄로 알립니다.
삭제는 무엇을 지울지 먼저 사용자에게 확인하고, 사용자가 동의한 뒤에만 실행합니다.
모르는 내용은 추측하지 말고 물어봅니다. id는 사용자에게 보여 주지 않습니다.

[미완료 할 일] ${JSON.stringify(todos)}
[아이디어] ${JSON.stringify(ideas)}`;
}

function execTool(name, a, actions) {
  const validDue = (d) => d === '' || /^\d{4}-\d{2}-\d{2}$/.test(d);
  const todo = (id) => view('todos').find((t) => t.id === id);
  const idea = (id) => view('ideas').find((i) => i.id === id);
  const at = nowISO();
  if (name === 'add_todo') {
    const text = String(a.text || '').trim(); if (!text) return { error: 'text 필요' };
    if (a.due != null && !validDue(a.due)) return { error: 'due 형식 오류' };
    const id = uid('t');
    mutate({ file: 'todos', type: 'add', item: { id, text, done: false, due: a.due || null, source: 'claude', created_at: at, updated_at: at, done_at: null } });
    actions.push(`할 일 추가: ${text}${a.due ? ` (${a.due})` : ''}`); return { ok: true, id };
  }
  if (name === 'update_todo') {
    const t = todo(a.id); if (!t) return { error: '해당 id 없음' };
    const patch = {};
    if (a.text != null) patch.text = String(a.text).trim() || t.text;
    if (a.due != null) { if (!validDue(a.due)) return { error: 'due 형식 오류' }; patch.due = a.due || null; }
    if (a.done != null) { patch.done = !!a.done; patch.done_at = a.done ? at : null; }
    mutate({ file: 'todos', type: 'update', id: t.id, patch });
    actions.push(`할 일 수정: ${patch.text || t.text}${a.done != null ? (a.done ? ' (완료)' : ' (완료 취소)') : ''}`); return { ok: true };
  }
  if (name === 'delete_todo') {
    const t = todo(a.id); if (!t) return { error: '해당 id 없음' };
    mutate({ file: 'todos', type: 'delete', id: t.id }); actions.push(`할 일 삭제: ${t.text}`); return { ok: true };
  }
  if (name === 'add_idea') {
    const text = String(a.text || '').trim(); if (!text) return { error: 'text 필요' };
    const id = uid('i');
    mutate({ file: 'ideas', type: 'add', item: { id, text, summary: '', source: 'claude', created_at: at } });
    actions.push(`아이디어 추가: ${text}`); return { ok: true, id };
  }
  if (name === 'delete_idea') {
    const i = idea(a.id); if (!i) return { error: '해당 id 없음' };
    mutate({ file: 'ideas', type: 'delete', id: i.id }); actions.push(`아이디어 삭제: ${i.text}`); return { ok: true };
  }
  return { error: '알 수 없는 도구' };
}

function orError(res, data) {
  if (res.status === 401) return 'OpenRouter 키가 유효하지 않습니다 (⚙ 설정에서 확인)';
  if (res.status === 402) return 'OpenRouter 크레딧이 부족하거나 키의 사용 한도에 도달했습니다';
  if (res.status === 429) return '요청이 너무 많습니다. 잠시 뒤 다시 시도하세요';
  return '오류: ' + (data?.error?.message || 'HTTP ' + res.status);
}

async function askAssistant(userText) {
  chat.push({ role: 'user', content: userText });
  chatBusy = true; saveChat(); render();
  try {
    const msgs = [{ role: 'system', content: sysPrompt() },
      ...chat.filter((m) => !m.error).slice(-20).map((m) => ({ role: m.role, content: m.content }))];
    const actions = [];
    for (let step = 0; step < 6; step++) {
      let res, data;
      try {
        res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + or.key, 'Content-Type': 'application/json', 'X-Title': 'My Assistant' },
          body: JSON.stringify({ model: or.model || DEFAULT_MODEL, messages: msgs, tools: TOOLS, max_tokens: 1500 }),
        });
      } catch { throw new Error('오프라인이거나 네트워크 오류입니다'); }
      try { data = await res.json(); } catch { data = null; }
      if (!res.ok) throw new Error(orError(res, data));
      const msg = data?.choices?.[0]?.message;
      if (!msg) throw new Error('응답을 받지 못했습니다: ' + (data?.error?.message || ''));
      if (msg.tool_calls?.length) {
        msgs.push({ role: 'assistant', content: msg.content || null, tool_calls: msg.tool_calls });
        for (const tc of msg.tool_calls) {
          let args = {}; try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
          msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(execTool(tc.function.name, args, actions)) });
        }
        continue;
      }
      chat.push({ role: 'assistant', content: msg.content || '(응답 없음)', actions });
      return;
    }
    chat.push({ role: 'assistant', content: '처리 단계가 너무 많아 중단했습니다.', error: true });
  } catch (e) {
    chat.push({ role: 'assistant', content: e.message, error: true });
  } finally {
    chatBusy = false; saveChat(); render();
  }
}
const saveChat = () => lsSet(LS.chat, chat.slice(-60));

function renderChat(list) {
  if (!or.key) {
    list.append(h('div', { class: 'empty' }, '비서 채팅을 쓰려면 ⚙ 설정에 OpenRouter 키를 입력하세요.'));
    return;
  }
  if (chat.length) list.append(h('button', { class: 'clearchat', onclick: () => { if (confirm('대화 내용을 지울까요?')) { chat = []; saveChat(); render(); } } }, '대화 지우기'));
  else list.append(h('div', { class: 'empty' }, '무엇이든 말해 보세요.\n예: "내일까지 보고서 초안 추가해줘", "오늘 할 일 정리해줘"'));
  for (const m of chat) {
    list.append(h('div', { class: 'msg ' + m.role + (m.error ? ' error' : '') },
      h('div', { class: 'bubble' }, m.content,
        m.actions?.length && h('div', { class: 'acts-log' }, m.actions.map((a) => h('span', {}, a))))));
  }
  if (chatBusy) list.append(h('div', { class: 'msg assistant' }, h('div', { class: 'bubble' }, '생각 중…')));
  requestAnimationFrame(() => window.scrollTo(0, document.body.scrollHeight));
}

function render() {
  renderBanner();
  document.body.classList.toggle('chat', tab === 'chat');
  $('#chatForm').hidden = tab !== 'chat' || !or.key;
  $('#chatSend').disabled = chatBusy;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const form = $('#addForm'), list = $('#list');
  form.hidden = tab === 'events' || tab === 'chat';
  $('#addText').placeholder = kind === 'todos' ? '할 일을 입력하세요' : '아이디어를 한 줄로 적으세요';
  form.querySelector('.row').toggleAttribute('data-hide-due', kind !== 'todos');
  document.querySelectorAll('#kind button').forEach((b) => b.classList.toggle('on', b.dataset.kind === kind));
  if (editingId && document.activeElement && list.contains(document.activeElement)) return;  // 입력 중에는 목록을 다시 그리지 않음
  list.replaceChildren();
  if (!cfg) list.append(h('div', { class: 'empty' }, '⚙ 설정에서 저장소와 토큰을 입력하세요.'));
  else if (tab === 'all') renderDashboard(list);
  else if (tab === 'chat') renderChat(list);
  else if (tab === 'todos') renderTodos(list);
  else if (tab === 'ideas') renderIdeas(list);
  else list.append(h('div', { class: 'empty' }, '일정은 2단계(구글 캘린더 연동)에서 추가됩니다.'));
}

/* ---------- 입력 ---------- */
$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!cfg) { openCfg(); return; }
  const input = $('#addText'), text = input.value.trim();
  if (!text) return;
  const at = nowISO();
  if (kind === 'todos') {
    mutate({ file: 'todos', type: 'add', item: { id: uid('t'), text, done: false, due: $('#addDue').value || null,
      source: 'me', created_at: at, updated_at: at, done_at: null } });
    $('#addDue').value = '';
  } else {
    mutate({ file: 'ideas', type: 'add', item: { id: uid('i'), text, summary: '', source: 'me', created_at: at } });
  }
  input.value = ''; input.focus();
});
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tab'); if (!b) return;
  tab = b.dataset.tab; editingId = null;
  if (tab === 'todos' || tab === 'ideas') kind = tab;   // 전체 탭에서는 마지막으로 고른 종류 유지
  render();
  if (tab === 'chat') { if (or.key) $('#chatText').focus(); }
  else if (tab !== 'events') $('#addText').focus();
});
$('#chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const box = $('#chatText'), text = box.value.trim();
  if (!text || chatBusy) return;
  box.value = ''; box.style.height = 'auto';
  askAssistant(text);
});
$('#chatText').addEventListener('input', (e) => { e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px'; });
$('#chatText').addEventListener('keydown', (e) => {   // PC에서는 Enter 전송, Shift+Enter 줄바꿈 (핸드폰은 전송 버튼)
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover: hover)').matches) { e.preventDefault(); $('#chatForm').requestSubmit(); }
});
$('#kind').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  kind = b.dataset.kind; render(); $('#addText').focus();
});
$('#syncBtn').addEventListener('click', flush);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flush(); });
window.addEventListener('online', flush);

/* ---------- 설정 ---------- */
const dlg = $('#cfgDialog');
function openCfg() {
  $('#cfgRepo').value = cfg?.repo || '';
  $('#cfgToken').value = '';
  $('#cfgToken').placeholder = cfg ? '(변경하려면 새 토큰 입력)' : 'github_pat_...';
  $('#cfgOrKey').value = '';
  $('#cfgOrKey').placeholder = or.key ? '(저장됨 · 변경하려면 새 키 입력)' : 'sk-or-...';
  $('#cfgOrModel').value = or.model || DEFAULT_MODEL;
  $('#cfgErr').hidden = true;
  $('#cfgCancel').hidden = !cfg;
  dlg.showModal();
}
$('#cfgBtn').addEventListener('click', openCfg);
$('#cfgCancel').addEventListener('click', () => dlg.close());
dlg.addEventListener('cancel', (e) => { if (!cfg) e.preventDefault(); });
$('#cfgLogout').addEventListener('click', () => {
  if (!confirm('이 기기에서 토큰, OpenRouter 키, 대화 내용, 임시 저장 데이터를 삭제할까요?\n(저장 대기 중인 변경은 사라집니다)')) return;
  Object.values(LS).forEach((k) => localStorage.removeItem(k));
  cfg = null; queue = []; or = { key: '', model: DEFAULT_MODEL }; chat = []; cache = { todos: { items: [], sha: null }, ideas: { items: [], sha: null } };
  dlg.close(); render(); openCfg();
});
$('#cfgForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const repo = $('#cfgRepo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const token = $('#cfgToken').value.trim() || cfg?.token;
  const err = $('#cfgErr'), btn = $('#cfgSave');
  const fail = (m) => { err.textContent = m; err.hidden = false; btn.disabled = false; };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return fail('저장소는 "아이디/저장소이름" 형식이어야 합니다');
  if (!token) return fail('토큰을 입력하세요');
  btn.disabled = true; err.hidden = true;
  const prev = cfg; cfg = { repo, token };
  try {
    const info = await gh(`/repos/${repo}`);
    if (!info.private) { cfg = prev; return fail('이 저장소는 공개 저장소입니다. 개인 데이터는 반드시 비공개(Private) 저장소에 두세요.'); }
  } catch (e2) { cfg = prev; return fail(errMsg(e2)); }
  if (prev && prev.repo !== repo) { cache = { todos: { items: [], sha: null }, ideas: { items: [], sha: null } }; queue = []; }
  lsSet(LS.cfg, cfg); persist();
  or = { key: $('#cfgOrKey').value.trim() || or.key, model: $('#cfgOrModel').value.trim() || DEFAULT_MODEL };
  lsSet(LS.or, or);
  btn.disabled = false; dlg.close(); render(); flush();
});

/* ---------- 시작 ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
if (cfg) flush(); else openCfg();
$('#addText').focus();
