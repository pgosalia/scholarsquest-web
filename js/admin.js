// Scholar's Quest admin view (admin.html): read every tutor's saved chats.
// Uses the sign-in from tutor.html (same browser tab session). The Worker in
// _worker/ checks that the access code has the admin role and logs each view.
(function () {
  var app = document.getElementById('adminApp');
  if (!app) return;
  var API = (app.getAttribute('data-api') || '').replace(/\/+$/, '');
  var TOKEN_KEY = 'sqTutorToken';

  var status = document.getElementById('adminStatus');
  var listView = document.getElementById('adminListView');
  var chatView = document.getElementById('adminChatView');
  var tutorSelect = document.getElementById('adminTutor');
  var search = document.getElementById('adminSearch');
  var count = document.getElementById('adminCount');
  var list = document.getElementById('adminList');
  var meta = document.getElementById('adminChatMeta');
  var transcript = document.getElementById('adminTranscript');
  var refresh = document.getElementById('adminRefresh');

  var chats = [];

  function token() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch (e) { return null; }
  }

  function setStatus(text, linkToSignin) {
    status.textContent = text || '';
    if (linkToSignin) {
      var a = document.createElement('a');
      a.href = 'tutor.html';
      a.textContent = 'Go to the tutor sign-in';
      status.appendChild(document.createTextNode(' '));
      status.appendChild(a);
    }
    status.hidden = !text;
  }

  function api(path) {
    return fetch(API + path, { headers: { Authorization: 'Bearer ' + token() } }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) throw { signin: true, message: 'Your sign-in has ended. Sign in again with your admin code.' };
        if (!res.ok) throw { message: data.error || 'Something went wrong. Please try again.' };
        return data;
      });
    }, function () {
      throw { message: 'Couldn’t reach the assistant. Check your connection and try again.' };
    });
  }

  function when(t) {
    return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function loadList() {
    setStatus('Loading chats…');
    listView.hidden = true; chatView.hidden = true;
    api('/api/admin/chats').then(function (data) {
      chats = data.chats || [];
      var picked = tutorSelect.value;
      var tutors = chats.map(function (c) { return c.tutor; })
        .filter(function (n, i, all) { return all.indexOf(n) === i; }).sort();
      tutorSelect.length = 1;
      tutors.forEach(function (n) { tutorSelect.add(new Option(n, n)); });
      tutorSelect.value = tutors.indexOf(picked) !== -1 ? picked : '';
      setStatus('');
      refresh.hidden = false;
      listView.hidden = false;
      renderList();
    }).catch(function (err) { setStatus(err.message, err.signin); });
  }

  function renderList() {
    var who = tutorSelect.value;
    var words = search.value.trim().toLowerCase();
    var shown = chats.filter(function (c) {
      return (!who || c.tutor === who) && (!words || c.title.toLowerCase().indexOf(words) !== -1);
    });
    count.textContent = shown.length + (shown.length === 1 ? ' chat' : ' chats') +
      (shown.length !== chats.length ? ' of ' + chats.length : '');
    list.textContent = '';
    if (!chats.length) {
      var empty = document.createElement('p');
      empty.className = 'chat-history-empty';
      empty.textContent = 'No chats saved yet. Each tutor chat appears here after its first answer.';
      list.appendChild(empty);
      return;
    }
    shown.forEach(function (c) {
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'admin-row';
      var title = document.createElement('span');
      title.className = 'admin-row-title';
      title.textContent = c.title;
      var info = document.createElement('span');
      info.className = 'admin-row-info';
      info.textContent = c.tutor + ' · ' + c.questions + (c.questions === 1 ? ' question' : ' questions') + ' · ' + when(c.updated) +
        (c.hidden ? ' · deleted by tutor' : '');
      row.appendChild(title); row.appendChild(info);
      row.addEventListener('click', function () { openChat(c); });
      list.appendChild(row);
    });
  }

  function openChat(c) {
    setStatus('Loading chat…');
    listView.hidden = true;
    api('/api/admin/chats/' + encodeURIComponent(c.id)).then(function (record) {
      setStatus('');
      meta.textContent = record.tutor + ' · last message ' + when(record.updated) +
        (record.hidden ? ' · deleted by the tutor ' + when(record.hiddenAt) : '');
      transcript.textContent = '';
      record.messages.forEach(function (m) {
        var el = document.createElement('div');
        el.className = 'chat-msg chat-msg-raw ' + (m.role === 'user' ? 'chat-msg-user' : 'chat-msg-bot');
        var label = document.createElement('span');
        label.className = 'admin-who';
        label.textContent = m.role === 'user' ? record.tutor : 'Assistant';
        el.appendChild(label);
        el.appendChild(document.createTextNode(m.content));
        transcript.appendChild(el);
      });
      chatView.hidden = false;
      transcript.scrollTop = 0;
      window.scrollTo(0, 0);
    }).catch(function (err) {
      setStatus(err.message, err.signin);
      if (!err.signin) listView.hidden = false;
    });
  }

  document.getElementById('adminBack').addEventListener('click', function () {
    chatView.hidden = true; listView.hidden = false;
  });
  tutorSelect.addEventListener('change', renderList);
  search.addEventListener('input', renderList);
  refresh.addEventListener('click', loadList);

  if (!API) setStatus('The tutor assistant isn’t switched on yet.');
  else if (!token()) setStatus('Sign in with your admin access code first.', true);
  else loadList();
})();
