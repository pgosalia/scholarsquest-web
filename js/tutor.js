// Scholar's Quest tutor assistant (tutor.html).
// Talks to the Cloudflare Worker in _worker/, whose address goes in the
// data-api attribute on <main id="tutorApp">. The Worker holds the Claude API
// key and checks tutor access codes; nothing secret lives in this file.
(function () {
  var app = document.getElementById('tutorApp');
  if (!app) return;
  var API = (app.getAttribute('data-api') || '').replace(/\/+$/, '');
  var TOKEN_KEY = 'sqTutorToken', NAME_KEY = 'sqTutorName';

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
    signin.hidden = true;
    chat.hidden = false;
    input.focus();
  }

  function signOut(message) {
    store(TOKEN_KEY, null); store(NAME_KEY, null);
    newChat();
    chat.hidden = true;
    signin.hidden = false;
    showError(message || '');
  }

  function newChat() {
    history = [];
    Array.prototype.slice.call(log.querySelectorAll('.chat-msg')).forEach(function (el) { el.remove(); });
    starters.hidden = false;
  }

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
        store(TOKEN_KEY, data.token); store(NAME_KEY, data.name);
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

  function addCopyButton(el, text) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'chat-copy'; b.textContent = 'Copy';
    b.addEventListener('click', function () {
      navigator.clipboard.writeText(text).then(function () {
        b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1500);
      }, function () { b.textContent = 'Couldn’t copy'; });
    });
    el.appendChild(b);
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
    var bot = addBubble('bot', '');
    bot.classList.add('is-thinking');
    bot.textContent = 'Thinking…';
    var reply = '';

    fetch(API + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + load(TOKEN_KEY) },
      body: JSON.stringify({ messages: history })
    }).then(function (res) {
      if (res.status === 401) { signOut('Your session ended. Please sign in again.'); throw null; }
      if (!res.ok) return res.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || 'Something went wrong.'); });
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
        addCopyButton(bot, reply);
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

  // ---- Minimal, safe Markdown: escapes all HTML first, then adds a few tags.
  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function inline(s) {
    return escapeHtml(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  }
  function renderMarkdown(src) {
    var lines = src.replace(/\r\n/g, '\n').split('\n');
    var html = '', para = [], list = null, code = null;
    function flushPara() { if (para.length) { html += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; } }
    function flushList() { if (list) { html += '<' + list.tag + '>' + list.items.map(function (i) { return '<li>' + inline(i) + '</li>'; }).join('') + '</' + list.tag + '>'; list = null; } }
    lines.forEach(function (line) {
      if (code !== null) {
        if (/^```/.test(line)) { html += '<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>'; code = null; }
        else code.push(line);
        return;
      }
      var m;
      if (/^```/.test(line)) { flushPara(); flushList(); code = []; }
      else if ((m = line.match(/^#{1,6}\s+(.*)/))) { flushPara(); flushList(); html += '<h4>' + inline(m[1]) + '</h4>'; }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { flushPara(); if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; } list.items.push(m[1]); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { flushPara(); if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; } list.items.push(m[1]); }
      else if (!line.trim()) { flushPara(); flushList(); }
      else { flushList(); para.push(line); }
    });
    if (code !== null) html += '<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>';
    flushPara(); flushList();
    return html;
  }
})();
