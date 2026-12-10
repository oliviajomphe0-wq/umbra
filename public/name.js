// Name-screen enhancement only (progressive: the plain form works without
// JavaScript). Random fills the field and never submits. Join posts JSON
// to the nick endpoint, remembers the chosen name for this browser
// session, preserves any invite-link fragment key, then enters the room.
(function () {
  var form = document.getElementById('name-form');
  if (!form) return;
  var input = document.getElementById('name-input');
  var errorEl = document.getElementById('name-error');
  var randomBtn = document.getElementById('name-random');
  var action = form.getAttribute('action') || '';
  var slug = action.split('/')[2] || '';

  function showError() {
    if (errorEl) {
      errorEl.textContent = 'That name is taken. Pick another.';
      errorEl.hidden = false;
    }
  }

  try {
    var last = window.sessionStorage.getItem('umbra:last-name');
    if (last && input && !input.value) input.value = last;
  } catch (e) { /* storage blocked: server suggestion already in the field */ }

  var ADJECTIVES = ['quiet', 'amber', 'hollow', 'velvet', 'distant', 'pale', 'slow', 'hidden', 'silent', 'faded', 'soft', 'grey', 'gentle', 'copper', 'misty', 'still', 'winter', 'paper', 'silver', 'muted'];
  var NOUNS = ['moth', 'fern', 'harbor', 'ember', 'willow', 'river', 'stone', 'cloud', 'candle', 'meadow', 'otter', 'raven', 'field', 'dust', 'petal', 'wren', 'frost', 'island', 'pine', 'moon'];
  function pick(list) { return list[Math.floor(Math.random() * list.length)]; }

  if (randomBtn) {
    randomBtn.addEventListener('click', function (event) {
      event.preventDefault();
      if (input) {
        input.value = pick(ADJECTIVES) + '-' + pick(NOUNS);
        input.focus();
      }
    });
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var name = input ? input.value.trim() : '';
    if (errorEl) errorEl.hidden = true;
    fetch(action, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ nick: name }),
    })
      .then(function (res) { return res.json().then(function (data) { return { ok: res.ok && data && data.ok, data: data }; }); })
      .then(function (result) {
        if (!result.ok) {
          showError();
          return;
        }
        var handle = result.data.handle || name;
        try {
          window.sessionStorage.setItem('umbra:last-name', handle);
          var key = 'umbra:session:' + slug;
          var stored = {};
          try { stored = JSON.parse(window.sessionStorage.getItem(key) || '{}') || {}; } catch (e) { stored = {}; }
          stored.handle = handle;
          if (Number.isInteger(result.data.color)) stored.color = result.data.color;
          window.sessionStorage.setItem(key, JSON.stringify(stored));
        } catch (e) { /* best-effort */ }
        window.location.href = '/r/' + slug + (window.location.hash || '');
      })
      .catch(showError);
  });
})();
