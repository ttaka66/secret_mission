const roomElement = document.querySelector('#room');
const access = document.querySelector('#access');
const spectatorElement = document.querySelector('#spectator');
const tabs = Array.from(access.querySelectorAll('[role="tab"]'));
const accessError = document.querySelector('#access-error');
const phases = {
  LOBBY: 'ロビー',
  PLAYING: '秘密のミッション',
  GUESSING: 'ミッション推理',
  REVIEWING: '答え合わせ',
  RESULTS: '結果発表',
};
const labels = ['ロビー', '自由会話', '推理', '答え合わせ', '結果'];
let state;
let stream;
let reconnectTimer;
let connected = false;
let busy = false;
let roomError = '';
let notice = '';
let syncTime = 0;
let guessDraft = {};
let settingsDraft = {};

function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

async function api(path, data) {
  const response = await fetch('/api/rooms' + path, data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function player(id) {
  return escape(state.players.find(item => item.id === id)?.name ?? '');
}

function accept(next) {
  const changedPhase = next.phase !== state?.phase || next.round !== state?.round;
  if (changedPhase) {
    guessDraft = {};
    settingsDraft = {};
    roomError = '';
    notice = '';
  }
  state = next;
  syncTime = performance.now();
  render(changedPhase);
  if (changedPhase) {
    window.scrollTo(0, 0);
    roomElement.querySelector('h1').focus({ preventScroll: true });
  }
}

function openRoom(snapshot) {
  history.replaceState(null, '', roomLink('play', snapshot.code));
  document.querySelector('.landing').hidden = true;
  document.querySelector('.rules').hidden = true;
  roomElement.hidden = false;
  accept(snapshot);
  stream?.close();
  clearTimeout(reconnectTimer);
  if (snapshot.transport === 'websocket') {
    connectSocket(snapshot.code);
    return;
  }
  stream = new EventSource('/api/rooms/' + snapshot.code + '/events');
  stream.onmessage = event => {
    connected = true;
    accept(JSON.parse(event.data));
  };
  stream.onerror = () => {
    connected = false;
    updateStatus();
    if (stream.readyState === EventSource.CLOSED) {
      notice = '接続が終了しました。ページを再読み込みしてください。';
      updateStatus();
    }
  };
}

function connectSocket(code, delay = 500) {
  const url = new URL('/api/rooms/' + code + '/events', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  stream = socket;
  socket.onmessage = event => {
    if (stream !== socket) return;
    connected = true;
    delay = 500;
    accept(JSON.parse(event.data));
  };
  socket.onclose = event => {
    if (stream !== socket) return;
    connected = false;
    if (event.code === 1000) {
      notice = '接続が終了しました。ページを再読み込みしてください。';
    } else {
      reconnectTimer = setTimeout(() => connectSocket(code, Math.min(delay * 2, 8000)), delay);
    }
    updateStatus();
  };
}

function selectTab(mode, focus = false) {
  for (const tab of tabs) {
    const selected = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
    if (selected && focus) tab.focus();
  }
  accessError.textContent = '';
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab.dataset.mode));
  tab.addEventListener('keydown', event => {
    const target = {
      ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    selectTab(tabs[target].dataset.mode, true);
  });
});

function validCode(value) {
  return /^[A-Z2-9]{6}$/.test(value);
}

const params = new URL(location.href).searchParams;
const watchCode = params.get('watch')?.toUpperCase() ?? '';
const resumeCode = params.get('play')?.toUpperCase() ?? '';
const inviteCode = params.get('room')?.toUpperCase() ?? '';
if (validCode(watchCode)) {
  selectTab('watch');
  document.querySelector('#watch-code').value = watchCode;
  api('/' + watchCode + '/spectate').then(openSpectator).catch(error => {
    accessError.textContent = error.message;
  });
} else if (validCode(inviteCode) || validCode(resumeCode)) {
  selectTab('join');
  document.querySelector('#code').value = inviteCode || resumeCode;
  if (validCode(resumeCode)) api('/' + resumeCode).then(openRoom).catch(() => {});
}

access.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const form = event.target;
  const mode = form.dataset.mode;
  const values = new FormData(form);
  const code = String(values.get('code') ?? '').trim().toUpperCase();
  if (mode !== 'create' && !validCode(code)) {
    accessError.textContent = '6文字の参加コードを入力してください。';
    form.elements.code.focus();
    return;
  }
  busy = true;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  accessError.textContent = '';
  try {
    if (mode === 'watch') openSpectator(await api('/' + code + '/spectate'));
    else openRoom(await api(mode === 'join' ? '/' + code + '/join' : '', { name: values.get('name') }));
  } catch (error) {
    accessError.textContent = error.message;
  } finally {
    busy = false;
    button.disabled = false;
  }
});

function roomLink(parameter, code) {
  const url = new URL('/', location.origin);
  url.searchParams.set(parameter, code);
  return url.href;
}

async function copyInvite(code) {
  const url = roomLink('room', code);
  try {
    await navigator.clipboard.writeText(url);
    return '招待URLをコピーしました。';
  } catch {
    window.prompt('招待URLをコピーしてください。', url);
    return '';
  }
}

function inviteQr(code) {
  return '/api/rooms/' + code + '/qr?origin=' + encodeURIComponent(location.origin);
}

function invitePanel(code) {
  return `<div class="invite-block">
    <img class="invite-qr" width="130" height="130" src="${inviteQr(code)}" alt="ルーム参加用QRコード">
    <div>
      <p class="help">スマートフォンでQRコードを読むか、参加コードを入力してください。</p>
      <p class="code-display">${code}</p>
    </div>
  </div>`;
}

const guidance = {
  LOBBY: ['招待を受け取って、通話に集合', '参加者が3人以上揃ったら、ホストがゲームを開始します。'],
  PLAYING: ['通話の中で秘密の任務を遂行', '各自の画面で任務を確認し、できたら「達成」を押しましょう。'],
  GUESSING: ['仲間の任務を4択で推理', '各自の画面で回答を選んで送信しましょう。'],
  REVIEWING: ['任務の達成を投票で判定', '各自の画面で達成申告を確認し、承認するか投票しましょう。'],
  RESULTS: ['得点と順位を発表', 'もう一度遊ぶときは、ホストが再戦を選びます。'],
};
let watching;
let spectatorSyncTime;
let spectatorContent;
let spectatorNotice = '';

function openSpectator(snapshot) {
  history.replaceState(null, '', roomLink('watch', snapshot.code));
  document.querySelector('.landing').hidden = true;
  document.querySelector('.rules').hidden = true;
  spectatorElement.hidden = false;
  renderSpectator(snapshot);
  spectatorElement.querySelector('h1').focus();
  setTimeout(refreshSpectator, 2000);
}

async function refreshSpectator() {
  try {
    renderSpectator(await api('/' + watching.code + '/spectate'));
    spectatorElement.querySelector('.connection').textContent = '';
  } catch (error) {
    spectatorElement.querySelector('.connection').textContent = error.message;
    if (error.status === 404) return;
  }
  setTimeout(refreshSpectator, 2000);
}

function renderSpectator(snapshot) {
  watching = snapshot;
  spectatorSyncTime = performance.now();
  const { now, ...content } = snapshot;
  const signature = JSON.stringify(content);
  if (signature === spectatorContent) return;
  spectatorContent = signature;
  const [heading, detail] = guidance[snapshot.phase];
  spectatorElement.innerHTML = `
    <div class="spectator-header">
      <span>観戦モード ・ ${snapshot.code}</span>
      <div class="spectator-links">
        <button type="button" class="secondary" data-copy-invite>招待URLをコピー</button>
        <a href="/">トップへ戻る</a>
      </div>
    </div>
    <p class="spectator-notice" role="status">${spectatorNotice}</p>
    ${phaseProgress(snapshot.phase)}
    <p class="connection" role="status"></p>
    <article class="panel room-card spectator-stage">
      <div><p class="gold">${phases[snapshot.phase]}</p><h1 tabindex="-1">${heading}</h1><p>${detail}</p></div>
      ${timerMarkup(snapshot.deadline)}
    </article>
    <div class="spectator-grid">
      <article class="panel room-card">
        <h2>参加者 <span class="gold">${snapshot.players.length}/8</span></h2>
        <ul class="roster">${snapshot.players.map(name => `<li>${escape(name)}</li>`).join('')}</ul>
        ${snapshot.phase === 'LOBBY' ? invitePanel(snapshot.code) : ''}
        ${snapshot.standings.length ? `<h2 class="spectator-rank">ランキング</h2><ul class="roster">${snapshot.standings.map(row =>
          `<li><span>${row.rank}位 ・ ${escape(row.name)}</span><strong class="gold">${row.score} pt</strong></li>`).join('')}</ul>` : ''}
      </article>
      <article class="panel room-card">
        <h2>遊び方と得点</h2>
        <ol class="spectator-rules">
          <li>自由会話は${snapshot.minutes}分。一人${snapshot.count}件の秘密の任務に挑戦します。</li>
          <li>推理は60秒。仲間ごとに本物の任務を1つ選びます。</li>
          <li>投票は90秒。本人以外の過半数の承認で達成となります。</li>
        </ol>
        <p>任務達成は100点、誰にも見破られなければ追加50点。推理の正解は1件につき100点です。</p>
      </article>
    </div>`;
}

spectatorElement.addEventListener('click', async event => {
  if (!event.target.closest('[data-copy-invite]')) return;
  spectatorNotice = await copyInvite(watching.code);
  spectatorElement.querySelector('.spectator-notice').textContent = spectatorNotice;
});

function roster() {
  return `<aside class="panel room-card">
    <h2>参加者 <span class="gold">${state.players.length}/8</span></h2>
    <ul class="roster">${state.players.map(member => `<li>
      <span>${player(member.id)}${member.id === state.you ? '（あなた）' : ''}</span>
      <span class="status">${[member.id === state.host ? 'ホスト' : '',
        state.answered.includes(member.id) ? '回答済み' : ''].filter(Boolean).join(' ・ ')}</span>
    </li>`).join('')}</ul>
  </aside>`;
}

function lobby() {
  const isHost = state.host === state.you;
  const options = (list, value) => list.map(n => `<option value="${n}" ${n === value ? 'selected' : ''}>${n}</option>`).join('');
  return `<div class="room-stack">
    <article class="panel room-card">
      <h2>仲間を招待</h2>
      ${invitePanel(state.code)}
      <div class="invite-actions">
        <button type="button" class="secondary" data-action="copy">招待URLをコピー</button>
        <a class="secondary button-link" href="${roomLink('watch', state.code)}" target="_blank" rel="noopener">観戦画面を開く ↗</a>
      </div>
    </article>
    <article class="panel room-card">
      <h2>ゲーム設定</h2>
      ${isHost ? `<form class="settings" id="settings">
        <label>自由会話（分）<select name="minutes">${options([3,4,5,6,7,8], settingsDraft.minutes ?? state.minutes)}</select></label>
        <label>ミッション数<select name="count">${options([1,2,3], settingsDraft.count ?? state.count)}</select></label>
        <button class="secondary" type="submit">設定を保存</button>
      </form>` : `<p class="help">自由会話 ${state.minutes}分 ・ 任務 ${state.count}件</p>`}
      <p class="help">${isHost ? (state.players.length < 3 ? '3人以上でゲームを開始できます。' : '通話の準備ができたら開始しましょう。') : 'ホストがゲームを開始するまでお待ちください。'}</p>
      ${isHost ? `<button class="primary" data-action="start" ${state.players.length < 3 ? 'disabled' : ''}>ゲーム開始</button>` : ''}
    </article>
  </div>`;
}

function playing(animate) {
  return `<div class="room-stack ${animate ? 'deal' : ''}">
    <p class="help">Google Meetなどで会話し、任務に成功したら「達成」を押してください。申告は自分にだけ見えます。</p>
    ${state.own.map(card => `<article class="mission">
      <span class="mission-type">${escape(card.category)} ・ 秘密任務</span>
      <h2>${escape(card.title)}</h2>
      <button class="secondary" data-action="claim" data-id="${card.id}" data-value="${!card.claimed}" aria-pressed="${card.claimed}">${card.claimed ? '✓ 達成済み' : '達成'}</button>
    </article>`).join('')}
  </div>`;
}

function guessing() {
  const submitted = state.answered.includes(state.you);
  return `<form class="room-stack" id="guesses">
    <p class="help">${submitted ? '回答を送信しました。他の参加者の回答を待っています。' : 'それぞれが持っていた実際のミッションを1つずつ選んでください。'}</p>
    ${state.questions.map(question => `<fieldset class="panel room-card" ${submitted ? 'disabled' : ''}>
      <legend>${player(question.player)}</legend>
      ${question.options.map(option => `<label class="option">
        <input type="radio" name="${question.player}" value="${option.id}" required ${(submitted ? question.selected : guessDraft[question.player]) === option.id ? 'checked' : ''}>
        <span>${escape(option.title)}</span>
      </label>`).join('')}
    </fieldset>`).join('')}
    ${submitted ? '' : '<div><button class="primary" type="submit">回答を送信</button></div>'}
  </form>`;
}

function review() {
  return `<div class="room-stack">
    <p class="help">本人以外の過半数が承認すると達成です。投票が揃うか、制限時間に達すると結果へ進みます。</p>
    ${state.revealed.map(group => `<article class="panel room-card">
      <h2>${player(group.player)}</h2>
      ${group.cards.map(card => `<div class="review-card">
        <span class="mission-type">${card.claimed ? '達成申告あり' : '申告なし'}${card.wasQuestion ? ' ・ 4択の正解' : ''}</span>
        <p>${escape(card.title)}</p>
        ${card.claimed && group.player !== state.you ? (card.vote === null ?
          `<div class="vote-buttons">
            <button class="primary" data-action="vote" data-value="true" data-id="${card.id}">承認する</button>
            <button class="secondary" data-action="vote" data-value="false" data-id="${card.id}">承認しない</button>
          </div>` : `<small class="status">投票済み（${card.vote ? '承認' : '否認'}）</small>`) : ''}
      </div>`).join('')}
    </article>`).join('')}
    ${deductions(false)}
  </div>`;
}

function deductions(correctOnly) {
  const rows = state.guessResults.filter(result => !correctOnly || result.correct);
  return `<article class="panel room-card">
    <h2>${correctOnly ? '見破ったミッション' : '推理結果'}</h2>
    ${rows.length ? `<ul>${rows.map(row => `<li>${player(row.guesser)} → ${player(row.target)} ・ ${escape(row.title)}
      ${correctOnly ? '' : `<span class="status">${row.correct ? '正解' : '不正解'}</span>`}</li>`).join('')}</ul>` :
      '<p class="help">該当する回答はありません。</p>'}
  </article>`;
}

function results(animate) {
  return `<div class="room-stack">
    <article class="panel room-card">
      <h2>最終ランキング</h2>
      <div class="room-stack ${animate ? 'reveal' : ''}">${state.standings.map(row => `<div class="score-row">
        <div class="score-head"><h3>${row.rank}位 ・ ${player(row.id)}</h3><strong class="gold">${row.score} pt</strong></div>
        <p class="help">達成 ${row.achievement} ・ 未発覚ボーナス ${row.stealth} ・ 推理 ${row.deduction}</p>
        ${row.completed.length ? `<ul>${row.completed.map(card => `<li>${escape(card.title)}</li>`).join('')}</ul>` : '<p class="help">承認されたミッションはありません。</p>'}
      </div>`).join('')}</div>
    </article>
    ${deductions(true)}
    ${state.you === state.host ? '<div><button class="primary" data-action="rematch">同じメンバーで再戦</button></div>' :
      '<p class="help">再戦する場合は、ホストがロビーを開きます。</p>'}
  </div>`;
}

function render(animate = false) {
  const previous = roomElement.contains(document.activeElement) ? document.activeElement : null;
  const previousInput = previous?.matches('input, select') ? previous : null;
  const previousButton = previous?.dataset.action ? previous : null;
  const content = { LOBBY: lobby, PLAYING: playing, GUESSING: guessing, REVIEWING: review, RESULTS: results };
  roomElement.innerHTML = `${phaseProgress(state.phase)}
    <div class="room-top">
      <div><p class="connection" role="status"></p><h1 tabindex="-1">${phases[state.phase]}</h1></div>
      ${timerMarkup(state.deadline)}
    </div>
    <p class="error" role="alert"></p>
    <div class="room-grid">${content[state.phase](animate)}${roster()}</div>`;
  updateStatus();
  tick();
  if (previousInput) {
    Array.from(roomElement.querySelectorAll('input, select')).find(input =>
      input.name === previousInput.name && (input.tagName === 'SELECT' || input.value === previousInput.value))?.focus({ preventScroll: true });
  }
  if (previousButton) {
    Array.from(roomElement.querySelectorAll('button[data-action]')).find(button =>
      button.dataset.action === previousButton.dataset.action && button.dataset.id === previousButton.dataset.id &&
      button.dataset.value === previousButton.dataset.value)?.focus({ preventScroll: true });
  }
}

function updateStatus() {
  const status = roomElement.querySelector('.connection');
  if (status) status.textContent = notice || (connected ? '' : '接続を確認中…');
  const error = roomElement.querySelector('.error');
  if (error) error.textContent = roomError;
}

function phaseProgress(active) {
  return `<ol class="progress" aria-label="ゲーム進行">${Object.keys(phases).map((phase, index) =>
    `<li ${active === phase ? 'aria-current="step"' : ''}>${labels[index]}</li>`).join('')}</ol>`;
}

function timerMarkup(deadline) {
  return deadline === null ? '' : '<div class="timer" role="timer" aria-live="off"><small>残り時間</small><span>--:--</span></div>';
}

function paintTimer(container, snapshot, syncedAt) {
  const timer = container.querySelector('.timer');
  if (!timer) return;
  const remaining = Math.max(0, Math.ceil((snapshot.deadline - snapshot.now - performance.now() + syncedAt) / 1000));
  timer.querySelector('span').textContent = [Math.floor(remaining / 60), remaining % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  timer.classList.toggle('urgent', remaining <= 15);
}
function tick() {
  if (state) paintTimer(roomElement, state, syncTime);
  if (watching) paintTimer(spectatorElement, watching, spectatorSyncTime);
}
setInterval(tick, 200);

async function action(data) {
  if (busy) return false;
  busy = true;
  roomError = '';
  notice = '';
  updateStatus();
  try {
    await api('/' + state.code + '/action', { ...data, round: state.round });
    return true;
  } catch (error) {
    roomError = error.message;
    updateStatus();
    return false;
  } finally {
    busy = false;
  }
}

roomElement.addEventListener('change', event => {
  const input = event.target;
  if (input.form?.id === 'guesses') guessDraft[input.name] = Number(input.value);
  if (input.form?.id === 'settings') settingsDraft[input.name] = Number(input.value);
});

roomElement.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const values = Object.fromEntries(Array.from(new FormData(form), ([key, value]) => [key, Number(value)]));
  if (form.id === 'guesses') await action({ type: 'guess', answers: values });
  if (form.id === 'settings' && await action({ type: 'settings', ...values })) {
    settingsDraft = {};
    notice = 'ゲーム設定を保存しました。';
    updateStatus();
  }
});

roomElement.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action: type, id, value } = button.dataset;
  if (type === 'copy') {
    notice = await copyInvite(state.code);
    updateStatus();
    return;
  }
  if (type === 'claim' || type === 'vote') {
    await action({ type, mission: Number(id), [type === 'claim' ? 'claimed' : 'approve']: value === 'true' });
    return;
  }
  if (type === 'start' && Object.keys(settingsDraft).length) {
    const saved = await action({ type: 'settings', minutes: state.minutes, count: state.count, ...settingsDraft });
    if (!saved) return;
  }
  await action({ type });
});
