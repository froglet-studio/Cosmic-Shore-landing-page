// /store/codes/: the team makes and switches off game codes (tools/store/worker.js, POST /codes). The key is kept for
// this tab only and is sent only to the store Worker.
(function () {
  'use strict';
  const root = document.getElementById('codes');
  if (!root || !root.dataset.worker) return;
  const $ = (sel) => root.querySelector(sel);
  const error = $('[data-codes-error]');
  let key = '';
  try { key = sessionStorage.getItem('fg_codes_key') || ''; } catch (e) { /* typed each time */ }

  async function ask(body) {
    error.hidden = true;
    try {
      const r = await fetch(root.dataset.worker + '/codes', { method: 'POST', credentials: 'omit',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(out.message || 'The code service answered with an error. Try again in a minute.');
      draw(out);
      return true;
    } catch (err) {
      error.textContent = err instanceof TypeError ? 'We could not reach the code service.' : err.message;
      error.hidden = false;
      return false;
    }
  }

  function draw(out) {
    $('[data-key-form]').hidden = true;
    $('[data-codes-main]').hidden = false;
    if (out.made.length) {
      $('[data-made]').hidden = false;
      $('[data-made-list]').textContent = out.made.join('\n');
      $('[data-made] [data-copy]').setAttribute('data-copy', out.made.join('\n'));
    }
    $('[data-codes-rows]').replaceChildren(...out.codes.map((c) => {
      const tr = document.createElement('tr');
      const players = c.kind === 'team' ? 'No limit' : `${c.players} of ${out.players_per_code}`;
      for (const text of [c.code, c.note || '–', c.kind === 'team' ? 'Team password' : 'Player', players, new Date(c.created_ms).toLocaleDateString()]) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'st-switch';
      button.textContent = c.off_ms ? 'Turn back on' : 'Turn off';
      button.addEventListener('click', () => ask({ do: 'switch', code: c.code, on: !!c.off_ms }));
      const td = document.createElement('td');
      td.append(button);
      tr.append(td);
      if (c.off_ms) tr.className = 'st-dead';
      return tr;
    }));
  }

  $('[data-key-form]').addEventListener('submit', async (e) => {
    e.preventDefault();
    key = e.target.elements.key.value.trim();
    if (await ask({ do: 'list' })) try { sessionStorage.setItem('fg_codes_key', key); } catch (err) { /* this page only */ }
  });
  $('[data-make-form]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const buttons = e.target.querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    await ask({ do: 'make', kind: e.submitter ? e.submitter.value : 'guest', count: Number(f.count.value), note: f.note.value });
    buttons.forEach((b) => { b.disabled = false; });
  });
  if (key) ask({ do: 'list' });
})();
