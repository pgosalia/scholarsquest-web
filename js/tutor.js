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
      navigator.clipboard.writeText(text).then(function () {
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
    s = pdfSafe(s);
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

  function buildPdfContent(src) {
    var lines = src.replace(/\r\n/g, '\n').split('\n');
    // Anything before the first heading is chat preamble for the tutor; leave it out.
    var first = lines.findIndex(function (l) { return /^#{1,6}\s+/.test(l); });
    if (first > 0) lines = lines.slice(first);
    var title = 'Worksheet', content = [], para = [], list = null, code = null, titled = false, inKey = false;
    var hasKey = lines.some(function (l) { var h = l.match(/^#{1,6}\s+(.*)/); return h && isAnswerHeading(h[1]); });

    function flushPara() { if (para.length) { content.push({ text: pdfInline(para.join('\n')), style: 'body' }); para = []; } }
    function flushList() {
      if (!list) return;
      // On worksheets, leave room under each question for the student's work.
      var gap = hasKey && !inKey && list.ordered ? 34 : 6;
      var items = list.items.map(function (i) { return { text: pdfInline(i), margin: [0, 0, 0, gap] }; });
      content.push(list.ordered ? { ol: items, style: 'list' } : { ul: items, style: 'list' });
      list = null;
    }
    lines.forEach(function (line) {
      if (code !== null) {
        if (/^```/.test(line)) { content.push({ text: pdfSafe(code.join('\n')), style: 'code' }); code = null; } else code.push(line);
        return;
      }
      var m;
      if (/^```/.test(line)) { flushPara(); flushList(); code = []; }
      else if ((m = line.match(/^(#{1,6})\s+(.*)/))) {
        flushPara(); flushList();
        var text = m[2].replace(/\*\*/g, '').trim();
        if (!titled) { title = text; titled = true; content.push({ text: pdfSafe(text), style: 'title' }); content.push({ text: '', _nameLine: true }); }
        else if (isAnswerHeading(text)) { inKey = true; content.push({ text: pdfSafe(text), style: 'h2', pageBreak: 'before' }); }
        else content.push({ text: pdfSafe(text), style: m[1].length <= 2 ? 'h2' : 'h3' });
      }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { flushPara(); if (!list || list.ordered) { flushList(); list = { ordered: false, items: [] }; } list.items.push(m[1]); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { flushPara(); if (!list || !list.ordered) { flushList(); list = { ordered: true, items: [] }; } list.items.push(m[1]); }
      else if (!line.trim()) { flushPara(); flushList(); }
      else if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { flushPara(); flushList(); }
      else { flushList(); para.push(line); }
    });
    if (code !== null) content.push({ text: pdfSafe(code.join('\n')), style: 'code' });
    flushPara(); flushList();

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
