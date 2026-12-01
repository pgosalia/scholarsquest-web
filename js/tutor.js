// Scholar's Quest tutor assistant (tutor.html).
// Talks to the Cloudflare Worker in _worker/, whose address goes in the
// data-api attribute on <main id="tutorApp">. The Worker holds the Claude API
// key and checks tutor access codes; nothing secret lives in this file.
(function () {
  var app = document.getElementById('tutorApp');
  if (!app) return;
  var API = (app.getAttribute('data-api') || '').replace(/\/+$/, '');
  var TOKEN_KEY = 'sqTutorToken', NAME_KEY = 'sqTutorName', ADMIN_KEY = 'sqTutorAdmin';

  var signin = document.getElementById('tutorSignin');
  var loginForm = document.getElementById('tutorLoginForm');
  var loginError = document.getElementById('tutorLoginError');
  var chat = document.getElementById('tutorChat');
  var log = document.getElementById('chatLog');
  var starters = document.getElementById('chatStarters');
  var form = document.getElementById('chatForm');
  var input = document.getElementById('chatText');
  var send = document.getElementById('chatSend');

  var history = []; // [{role, content}] for the current chat
  var chatId = null; // id of the current chat in saved history
  var busy = false;

  // sessionStorage can throw in private windows; fall back to memory.
  var memory = {};
  function store(key, value) {
    try { value == null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, value); }
    catch (e) { value == null ? delete memory[key] : (memory[key] = value); }
  }
  function load(key) {
    try { return sessionStorage.getItem(key); } catch (e) { return memory[key] || null; }
  }

  function showError(msg) { loginError.textContent = msg; loginError.hidden = !msg; }

  function showChat(name) {
    document.getElementById('tutorName').textContent = name || 'there';
    document.getElementById('chatAdmin').hidden = load(ADMIN_KEY) !== '1';
    signin.hidden = true;
    chat.hidden = false;
    input.focus();
  }

  function signOut(message) {
    store(TOKEN_KEY, null); store(NAME_KEY, null); store(ADMIN_KEY, null);
    newChat();
    chat.hidden = true;
    signin.hidden = false;
    showError(message || '');
  }

  function clearLog() {
    Array.prototype.slice.call(log.querySelectorAll('.chat-msg, .chat-note')).forEach(function (el) { el.remove(); });
  }
  function newChat() {
    history = []; chatId = null;
    clearLog();
    starters.hidden = false;
    closeHistory();
  }

  // ---- Saved chats ---------------------------------------------------------
  // The Worker keeps every chat, so the list follows a tutor across devices.
  // A copy also goes in this browser (localStorage), which covers chats from
  // before server records existed and any time the server can't be reached.
  var MAX_SAVED = 50;
  var historyBtn = document.getElementById('chatHistoryBtn');
  var historyPanel = document.getElementById('chatHistory');
  var historyList = document.getElementById('chatHistoryList');
  var historyNote = document.getElementById('chatHistoryNote');
  function savedKey() { return 'sqTutorChats:' + (load(NAME_KEY) || 'tutor').toLowerCase(); }
  function readSaved() {
    try { var v = JSON.parse(localStorage.getItem(savedKey()) || '[]'); return Array.isArray(v) ? v : []; }
    catch (e) { return []; }
  }
  function writeSaved(list) {
    list = list.slice(0, MAX_SAVED);
    for (;;) {
      try { localStorage.setItem(savedKey(), JSON.stringify(list)); return; }
      catch (e) {
        if (list.length <= 1) return; // storage blocked or full; keep going without saving
        list = list.slice(0, list.length - 1); // drop the oldest and retry
      }
    }
  }
  function chatTitle(msgs) {
    var first = (msgs[0] && msgs[0].content || 'Chat').replace(/\s+/g, ' ').trim();
    return first.length > 70 ? first.slice(0, 67) + '\u2026' : first;
  }
  function saveCurrent() {
    if (!history.length) return;
    var list = readSaved().filter(function (c) { return c.id !== chatId; });
    list.unshift({ id: chatId, title: chatTitle(history), updated: Date.now(), messages: history.slice() });
    writeSaved(list);
  }
  function chatsApi(path, method) {
    return fetch(API + '/api/chats' + path, { method: method || 'GET', headers: { Authorization: 'Bearer ' + load(TOKEN_KEY) } })
      .then(function (res) {
        if (res.status === 401) { signOut('Your session ended. Please sign in again.'); throw null; }
        if (!res.ok) throw new Error('chats ' + res.status);
        return res.json();
      });
  }
  // c is a list item: { id (chat id), key (server record, if any), title, updated, messages (local only) }
  function deleteSaved(c) {
    writeSaved(readSaved().filter(function (x) { return x.id !== c.id; }));
    var done = c.key ? chatsApi('/' + encodeURIComponent(c.key), 'DELETE') : Promise.resolve();
    done.catch(function () {}).then(function () {
      if (c.id === chatId) newChat();
      renderHistory();
    });
  }
  function showSaved(id, messages) {
    clearLog();
    starters.hidden = true;
    history = messages.slice(); chatId = id;
    history.forEach(function (m) {
      var el = addBubble(m.role === 'user' ? 'user' : 'bot', m.content);
      if (m.role !== 'user') addActions(el, m.content);
    });
    closeHistory();
    log.scrollTop = log.scrollHeight;
    input.focus();
  }
  function openSaved(c, row) {
    if (busy) return;
    if (c.messages) { showSaved(c.id, c.messages); return; }
    row.classList.add('is-loading');
    chatsApi('/' + encodeURIComponent(c.key)).then(function (r) { showSaved(r.chatId, r.messages); })
      .catch(function (err) { if (err) historyNote.textContent = 'Couldn\u2019t open that chat. Try again.'; })
      .then(function () { row.classList.remove('is-loading'); });
  }
  function whenLabel(t) {
    var d = new Date(t), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function drawHistory(list) {
    historyList.innerHTML = '';
    if (!list.length) {
      var empty = document.createElement('p');
      empty.className = 'chat-history-empty';
      empty.textContent = 'No saved chats yet. Chats are saved here after each answer.';
      historyList.appendChild(empty);
      return;
    }
    list.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'chat-history-row' + (c.id === chatId ? ' is-current' : '');
      var open = document.createElement('button');
      open.type = 'button'; open.className = 'chat-history-open';
      var t = document.createElement('span'); t.className = 'chat-history-title'; t.textContent = c.title;
      var w = document.createElement('span'); w.className = 'chat-history-when'; w.textContent = whenLabel(c.updated);
      open.appendChild(t); open.appendChild(w);
      open.addEventListener('click', function () { openSaved(c, row); });
      var del = document.createElement('button');
      del.type = 'button'; del.className = 'chat-history-del'; del.textContent = 'Delete';
      del.setAttribute('aria-label', 'Delete chat: ' + c.title);
      del.addEventListener('click', function () { deleteSaved(c); });
      row.appendChild(open); row.appendChild(del);
      historyList.appendChild(row);
    });
  }
  // Shows this browser's copy at once, then the full list from the server.
  function renderHistory() {
    var local = readSaved();
    drawHistory(local);
    historyNote.textContent = 'Loading\u2026';
    chatsApi('').then(function (data) {
      var seen = {};
      var list = (data.chats || []).map(function (c) {
        seen[c.chatId] = true;
        return { id: c.chatId, key: c.id, title: c.title, updated: c.updated };
      });
      // Chats from before server records existed live only in this browser.
      local.forEach(function (c) { if (!seen[c.id]) list.push(c); });
      list.sort(function (a, b) { return b.updated - a.updated; });
      drawHistory(list.slice(0, 100));
      historyNote.textContent = 'On all your devices';
    }).catch(function (err) {
      if (err !== null) historyNote.textContent = 'Saved on this device only';
    });
  }
  function closeHistory() { historyPanel.hidden = true; historyBtn.setAttribute('aria-expanded', 'false'); }
  historyBtn.addEventListener('click', function () {
    if (historyPanel.hidden) { renderHistory(); historyPanel.hidden = false; historyBtn.setAttribute('aria-expanded', 'true'); }
    else closeHistory();
  });

  if (!API) {
    showError('The tutor assistant isn’t switched on yet. Check back soon.');
    loginForm.querySelector('button[type=submit]').disabled = true;
  } else if (load(TOKEN_KEY)) {
    showChat(load(NAME_KEY));
  }

  loginForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var code = document.getElementById('tutorCode').value.trim();
    if (!code) { showError('Enter your access code.'); return; }
    var btn = loginForm.querySelector('button[type=submit]');
    btn.disabled = true; showError('');
    fetch(API + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || !data.token) throw new Error(data.error || 'Sign-in failed. Please try again.');
        store(TOKEN_KEY, data.token); store(NAME_KEY, data.name); store(ADMIN_KEY, data.admin ? '1' : null);
        loginForm.reset();
        showChat(data.name);
      });
    }).catch(function (err) {
      showError(err.message && err.message !== 'Failed to fetch' ? err.message : 'Couldn’t reach the assistant. Check your connection and try again.');
    }).then(function () { btn.disabled = false; });
  });

  document.getElementById('chatSignout').addEventListener('click', function () { signOut(); });
  document.getElementById('chatNew').addEventListener('click', function () { if (!busy) { newChat(); input.focus(); } });

  starters.addEventListener('click', function (e) {
    var chip = e.target.closest('.starter-chip');
    if (!chip) return;
    input.value = chip.textContent;
    input.focus();
  });

  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  input.addEventListener('input', function () {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
  });

  function addBubble(role, text) {
    var el = document.createElement('div');
    el.className = 'chat-msg chat-msg-' + role;
    if (role === 'user') el.textContent = text; else el.innerHTML = renderMarkdown(text);
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function addActions(el, text) {
    var row = document.createElement('div');
    row.className = 'chat-actions';

    var pdf = document.createElement('button');
    pdf.type = 'button'; pdf.className = 'chat-action'; pdf.textContent = 'Download PDF';
    pdf.addEventListener('click', function () {
      pdf.disabled = true; pdf.textContent = 'Making PDF…';
      downloadPdf(text).then(function () {
        pdf.textContent = 'Download PDF';
      }, function (err) {
        console.error(err);
        pdf.textContent = 'Couldn’t make PDF. Try again';
      }).then(function () { pdf.disabled = false; });
    });

    var copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'chat-action'; copy.textContent = 'Copy text';
    copy.addEventListener('click', function () {
      navigator.clipboard.writeText(plainLinks(text)).then(function () {
        copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy text'; }, 1500);
      }, function () { copy.textContent = 'Couldn’t copy'; });
    });

    row.appendChild(pdf); row.appendChild(copy);
    el.appendChild(row);
  }

  // ---- PDF handouts -------------------------------------------------------
  // Builds a printable PDF from a reply with pdfmake (vendored in js/vendor,
  // loaded only when a tutor first asks for a PDF). Layout: logo top right on
  // every page, title, Name/Date line for worksheets, answer key on its own page.
  var PDFMAKE = 'js/vendor/pdfmake-0.2.20/';
  var pdfReady = null;
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = function () { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }
  function toDataUrl(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('Could not load logo');
      return r.blob();
    }).then(function (blob) {
      return new Promise(function (resolve) { var fr = new FileReader(); fr.onload = function () { resolve(fr.result); }; fr.readAsDataURL(blob); });
    });
  }
  function loadPdfTools() {
    if (!pdfReady) {
      pdfReady = loadScript(PDFMAKE + 'pdfmake.min.js')
        .then(function () { return loadScript(PDFMAKE + 'vfs_fonts.js'); })
        .then(function () { return toDataUrl('assets/logo-pdf.png'); }) // high-res logo for print
        .catch(function (err) { pdfReady = null; throw err; });
    }
    return pdfReady;
  }

  // The bundled font (Roboto) lacks a few symbols; swap in readable text.
  var PDF_SWAPS = { '\u2153': '1/3', '\u2154': '2/3', '\u215B': '1/8', '\u2192': '->', '\u2190': '<-', '\u2220': 'angle ', '\u25B3': 'triangle ', '\u2234': 'so ' };
  function pdfSafe(s) {
    return s.replace(/[⅓⅔⅛→←∠△∴]/g, function (c) { return PDF_SWAPS[c]; });
  }

  // **bold**, *italic* / _italic_, `code` -> pdfmake inline runs.
  function pdfInline(s) {
    var runs = [], re = /(\*\*([^*]+)\*\*|`([^`]+)`|(^|[^*\w])\*([^*\n]+)\*(?!\w)|(^|[^_\w])_([^_\n]+)_(?!\w))/g, last = 0, m;
    s = pdfSafe(plainLinks(s));
    while ((m = re.exec(s))) {
      var lead = m[4] || m[6] || '';
      if (m.index + lead.length > last) runs.push({ text: s.slice(last, m.index) + lead });
      if (m[2] != null) runs.push({ text: m[2], bold: true });
      else if (m[3] != null) runs.push({ text: m[3], background: '#F5F1F3' });
      else runs.push({ text: m[5] != null ? m[5] : m[7], italics: true });
      last = re.lastIndex;
    }
    if (last < s.length) runs.push({ text: s.slice(last) });
    return runs.length ? runs : [{ text: '' }];
  }

  function isAnswerHeading(t) { return /^(answer key|answers|solutions|answer sheet)\b/i.test(t.replace(/[*_:]/g, '').trim()); }

  // ---- Shared Markdown block parser (used by the chat view and the PDF) ----
  // Keeps each numbered question's own number, so a list split up by blank
  // lines, answer choices or work space still reads 1, 2, 3 instead of 1, 1, 1.
  // Blocks: {type:'h', level, text} {type:'p', lines} {type:'hr'} {type:'code', text}
  //         {type:'list', ordered, start, items:[text]} (item text may contain \n)
  var CHOICE_RE = /^\s*(?:[A-Ea-e][.)]|\(?[A-Ea-e]\))\s+/;
  function parseBlocks(src) {
    var lines = src.replace(/\r\n/g, '\n').split('\n');
    var blocks = [], para = null, list = null, code = null, blankSince = false;
    var lastOl = null, sinceOl = []; // for lists that restart at "1." after answer choices
    function endPara() { if (para) { blocks.push(para); sinceOl.push(para); para = null; } }
    function endList() { if (list) { blocks.push(list); if (list.ordered) { lastOl = list; sinceOl = []; } list = null; } }
    function resetOl() { lastOl = null; sinceOl = []; }
    function onlyChoicesSince() {
      return sinceOl.every(function (b) { return b.type === 'p' && b.lines.every(function (l) { return CHOICE_RE.test(l) || /^[\s_.]+$/.test(l); }); });
    }
    lines.forEach(function (line) {
      if (code) {
        if (/^```/.test(line)) { blocks.push(code); code = null; } else code.text.push(line);
        return;
      }
      var m, indented = /^(\s{2,}|\t)\S/.test(line);
      if (/^```/.test(line)) { endPara(); endList(); code = { type: 'code', text: [] }; }
      else if ((m = line.match(/^(#{1,6})\s+(.*)/))) { endPara(); endList(); resetOl(); blocks.push({ type: 'h', level: m[1].length, text: m[2] }); }
      else if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) { endPara(); endList(); blocks.push({ type: 'hr' }); }
      else if (list && list.ordered && indented && /^\s*[-*•]\s+/.test(line)) {
        // A sub-bullet under a numbered question stays part of that question.
        list.items[list.items.length - 1] += '\n• ' + line.replace(/^\s*[-*•]\s+/, '');
      }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)/))) {
        endPara();
        if (!list || list.ordered) { endList(); list = { type: 'list', ordered: false, items: [] }; }
        list.items.push(m[1]);
      }
      else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)/))) {
        endPara();
        var n = parseInt(m[1], 10);
        if (!list || !list.ordered) {
          endList();
          // Lazy "1." numbering after a run of answer choices: keep counting.
          if (n === 1 && lastOl && sinceOl.length && onlyChoicesSince()) n = lastOl.start + lastOl.items.length;
          list = { type: 'list', ordered: true, start: n, items: [] };
        }
        list.items.push(m[2]);
      }
      else if (!line.trim()) { endPara(); blankSince = true; return; }
      else if (list && (indented || !blankSince || (list.ordered && CHOICE_RE.test(line)))) {
        // Continuation of the last item: answer choices, a hint, a work line.
        list.items[list.items.length - 1] += '\n' + line.trim();
      }
      else {
        endList();
        if (!para) para = { type: 'p', lines: [] };
        para.lines.push(line);
      }
      blankSince = false;
    });
    if (code) blocks.push(code);
    endPara(); endList();
    // A blank line between items of the same list doesn't split it.
    var merged = [];
    blocks.forEach(function (b) {
      var prev = merged[merged.length - 1];
      if (b.type === 'list' && prev && prev.type === 'list' && prev.ordered === b.ordered &&
          (!b.ordered || b.start === prev.start + prev.items.length)) {
        prev.items = prev.items.concat(b.items);
      } else merged.push(b);
    });
    return merged;
  }

  function buildPdfContent(src) {
    var blocks = parseBlocks(src);
    // Anything before the first heading is chat preamble for the tutor; leave it out.
    var first = blocks.findIndex(function (b) { return b.type === 'h'; });
    if (first > 0) blocks = blocks.slice(first);
    var hasKey = blocks.some(function (b) { return b.type === 'h' && isAnswerHeading(b.text); });
    var title = 'Worksheet', content = [], titled = false, inKey = false;

    blocks.forEach(function (b) {
      if (b.type === 'h') {
        var text = b.text.replace(/\*\*/g, '').trim();
        if (!titled) { title = text; titled = true; content.push({ text: pdfSafe(text), style: 'title' }); content.push({ text: '', _nameLine: true }); }
        else if (isAnswerHeading(text)) { inKey = true; content.push({ text: pdfSafe(text), style: 'h2', pageBreak: 'before' }); }
        else content.push({ text: pdfSafe(text), style: b.level <= 2 ? 'h2' : 'h3' });
      } else if (b.type === 'p') {
        content.push({ text: pdfInline(b.lines.join('\n')), style: 'body' });
      } else if (b.type === 'code') {
        content.push({ text: pdfSafe(b.text.join('\n')), style: 'code' });
      } else if (b.type === 'list') {
        // On worksheets, leave room under each question for the student's work.
        var gap = hasKey && !inKey && b.ordered ? 34 : 6;
        var items = b.items.map(function (i) { return { text: pdfInline(i), margin: [0, 0, 0, gap] }; });
        content.push(b.ordered ? { ol: items, start: b.start, style: 'list' } : { ul: items, style: 'list' });
      }
    });

    // Worksheets (anything with an answer key) get a Name / Date line under the title.
    var slot = content.findIndex(function (b) { return b._nameLine; });
    if (slot !== -1) {
      if (hasKey) {
        content[slot] = {
          columns: [
            { text: 'Name: ________________________________', style: 'nameLine' },
            { text: 'Date: ________________', style: 'nameLine', width: 'auto' }
          ], columnGap: 24, margin: [0, 4, 0, 18]
        };
      } else content.splice(slot, 1);
    }
    if (!titled) content.unshift({ text: title, style: 'title' });
    return { title: title, content: content };
  }

  function downloadPdf(text) {
    return loadPdfTools().then(function (logo) {
      var doc = buildPdfContent(text);
      var file = (doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'worksheet') + '.pdf';
      window.pdfMake.createPdf({
        pageSize: 'LETTER',
        pageMargins: [54, 92, 54, 60],
        info: { title: doc.title, author: 'Scholar’s Quest' },
        header: function () {
          return { columns: [{ text: '' }, { image: logo, width: 120 }], margin: [54, 26, 54, 0] };
        },
        footer: function (page, pages) {
          return {
            columns: [
              { text: 'scholars.quest', color: '#8E8796', fontSize: 9 },
              { text: 'Page ' + page + ' of ' + pages, alignment: 'right', color: '#8E8796', fontSize: 9 }
            ], margin: [54, 24, 54, 0]
          };
        },
        content: doc.content,
        defaultStyle: { font: 'Roboto', fontSize: 11.5, lineHeight: 1.3, color: '#2C2833' },
        styles: {
          title: { fontSize: 20, bold: true, color: '#141218', margin: [0, 0, 0, 10] },
          nameLine: { fontSize: 11, color: '#4B4551' },
          h2: { fontSize: 14.5, bold: true, color: '#177F7D', margin: [0, 14, 0, 6] },
          h3: { fontSize: 12.5, bold: true, color: '#141218', margin: [0, 10, 0, 4] },
          body: { margin: [0, 0, 0, 8] },
          list: { margin: [0, 2, 0, 10] },
          code: { fontSize: 10.5, background: '#F5F1F3', margin: [0, 0, 0, 10] }
        }
      }).download(file);
    });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text || busy) return;
    busy = true; send.disabled = true;
    starters.hidden = true;
    input.value = ''; input.style.height = 'auto';

    addBubble('user', text);
    history.push({ role: 'user', content: text });
    if (!chatId) chatId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    var bot = addBubble('bot', '');
    bot.classList.add('is-thinking');
    bot.textContent = 'Thinking…';
    var reply = '';

    fetch(API + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + load(TOKEN_KEY) },
      body: JSON.stringify({ messages: history, chatId: chatId })
    }).then(function (res) {
      if (res.status === 401) { signOut('Your session ended. Please sign in again.'); throw null; }
      if (!res.ok) return res.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || 'Something went wrong.'); });
      var removed = Number(res.headers.get('X-Redacted')) || 0;
      if (removed) {
        var note = document.createElement('div');
        note.className = 'chat-note';
        note.textContent = 'Removed ' + removed + (removed === 1 ? ' email or phone number' : ' emails or phone numbers') + ' before sending, to protect student privacy.';
        log.insertBefore(note, bot);
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) return;
          reply += decoder.decode(chunk.value, { stream: true });
          bot.classList.remove('is-thinking');
          bot.innerHTML = renderMarkdown(reply);
          var nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
          if (nearBottom) log.scrollTop = log.scrollHeight;
          return pump();
        });
      }
      return pump();
    }).then(function () {
      if (reply) {
        history.push({ role: 'assistant', content: reply });
        addActions(bot, reply);
        saveCurrent();
      } else {
        history.pop(); bot.remove();
      }
    }).catch(function (err) {
      if (err === null) return; // signed out above
      history.pop();
      bot.classList.remove('is-thinking');
      bot.innerHTML = '<p><em>' + escapeHtml(err && err.message && err.message !== 'Failed to fetch' ? err.message : 'Couldn’t reach the assistant. Check your connection and try again.') + '</em></p>';
      input.value = text;
    }).then(function () {
      busy = false; send.disabled = false;
      if (!chat.hidden) input.focus();
    });
  });

  // ---- Worksheet library ---------------------------------------------------
  // Claude links library sheets as [Title](worksheet:<id>). The PDFs are private,
  // so a click fetches the file with the tutor's sign-in and opens it in a new tab.
  var WS_LINK = /\[([^\]\n]+)\]\(worksheet:([a-z0-9-]{1,120})\)/g;
  function plainLinks(s) { return s.replace(WS_LINK, '$1'); }

  log.addEventListener('click', function (e) {
    var link = e.target.closest('.ws-link');
    if (!link) return;
    e.preventDefault();
    if (link.classList.contains('is-loading')) return;
    // Open the tab now, while the click still counts, so pop-up blockers allow it.
    var tab = window.open('', '_blank');
    if (tab) tab.document.title = 'Opening worksheet…';
    link.classList.add('is-loading');
    link.removeAttribute('data-error');
    fetch(API + '/api/worksheets/' + encodeURIComponent(link.getAttribute('data-ws')), {
      headers: { Authorization: 'Bearer ' + load(TOKEN_KEY) }
    }).then(function (res) {
      if (res.status === 401) { signOut('Your session ended. Please sign in again.'); throw null; }
      if (!res.ok) return res.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || 'Couldn’t open that worksheet.'); });
      var name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
      return res.blob().then(function (blob) {
        var url = URL.createObjectURL(blob);
        if (tab) tab.location.href = url;
        else { // pop-up blocked: download instead
          var a = document.createElement('a');
          a.href = url; a.download = name ? name[1] : 'worksheet.pdf';
          document.body.appendChild(a); a.click(); a.remove();
        }
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      });
    }).catch(function (err) {
      if (tab) tab.close();
      if (err === null) return;
      link.setAttribute('data-error', err && err.message && err.message !== 'Failed to fetch' ? err.message : 'Couldn’t reach the library. Try again.');
    }).then(function () { link.classList.remove('is-loading'); });
  });

  // ---- Minimal, safe Markdown: escapes all HTML first, then adds a few tags.
  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function inline(s) {
    return escapeHtml(s)
      .replace(WS_LINK, '<a href="#" class="ws-link" data-ws="$2">$1</a>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  }
  function renderMarkdown(src) {
    return parseBlocks(src).map(function (b) {
      if (b.type === 'h') return '<h4>' + inline(b.text) + '</h4>';
      if (b.type === 'p') return '<p>' + b.lines.map(inline).join('<br>') + '</p>';
      if (b.type === 'hr') return '';
      if (b.type === 'code') return '<pre><code>' + escapeHtml(b.text.join('\n')) + '</code></pre>';
      var tag = b.ordered ? 'ol' : 'ul';
      var open = b.ordered && b.start !== 1 ? '<ol start="' + b.start + '">' : '<' + tag + '>';
      return open + b.items.map(function (i) { return '<li>' + i.split('\n').map(inline).join('<br>') + '</li>'; }).join('') + '</' + tag + '>';
    }).join('');
  }
})();
