// The store pages: /store/ (the two ticks, then Stripe's payment page), /store/order/ (the buyer's code and download)
// and /store/withdraw/. Everything that matters happens in the store Worker (tools/store/worker.js); while
// _data/store.yml has no worker_url these pages have nothing to call and every button is off.
//
// Visit counting goes through js/traffic.js (window.FG_TRACK), so it obeys the same rules: nothing after Reject, and
// nothing with Global Privacy Control or Do Not Track. The order and withdrawal pages count nothing.
(function () {
  'use strict';
  const track = (event, props) => { if (typeof window.FG_TRACK === 'function') window.FG_TRACK(event, props); };
  const show = (el, on) => { if (el) el.hidden = !on; };

  async function call(worker, path, body) {
    const r = await fetch(worker + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit',
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(out.message || ''), { status: r.status, shown: !!out.message });
    return out;
  }

  // ── /store/ ───────────────────────────────────────────────
  const store = document.getElementById('store');
  const dialog = document.getElementById('store-dialog');
  if (store && dialog && store.dataset.worker) {
    const form = document.getElementById('store-form');
    const go = form.querySelector('[data-store-go]');
    const error = form.querySelector('[data-store-error]');
    let picked = null;
    store.querySelectorAll('[data-tier]').forEach((button) => button.addEventListener('click', () => {
      picked = { tier: button.dataset.tier, cents: Number(button.dataset.cents) };
      form.reset();
      show(error, false);
      dialog.querySelector('[data-store-name]').textContent = button.dataset.name;
      dialog.querySelector('[data-store-price]').textContent = button.dataset.price;
      dialog.showModal();
      track('tier_selected', picked);
    }));
    dialog.querySelector('[data-store-close]').addEventListener('click', () => dialog.close());
    form.addEventListener('change', () => show(error, false));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fail = (text) => { error.textContent = text; show(error, true); };
      if (!form.elements.licence.checked || !form.elements.terms.checked) return fail('Please tick both boxes to continue.');
      show(error, false);
      go.disabled = true;
      try {
        const visit = typeof window.FG_VISIT === 'function' ? window.FG_VISIT() : null;
        const out = await call(store.dataset.worker, '/checkout',
          { ...picked, licence: true, terms: store.dataset.terms, visit: visit || '' });
        track('checkout_started', picked);
        location.assign(out.url);
      } catch (err) {
        go.disabled = false;
        fail(err.shown ? err.message : 'We could not open the payment page. Please try again in a minute.');
      }
    });
    // Back from Stripe with the browser's Back button: the page is restored with the button still off.
    window.addEventListener('pageshow', () => { go.disabled = false; });
  }

  // ── /store/order/ ─────────────────────────────────────────
  const order = document.getElementById('order');
  if (order) {
    const state = (name) => order.querySelectorAll('[data-state]').forEach((el) => show(el, el.dataset.state === name));
    const set = (sel, text) => { order.querySelector(sel).textContent = text; };
    const hash = new URLSearchParams(location.hash.slice(1));
    const key = hash.get('k');

    const load = async () => {
      if (hash.has('pending')) return state('pending');
      if (!key || !order.dataset.worker) return state('none');
      state('loading');
      let o;
      try { o = await call(order.dataset.worker, '/order', { key }); } catch (err) { return state(err.status === 404 ? 'none' : 'error'); }
      const active = o.status === 'paid';
      set('[data-order-id]', o.id);
      set('[data-order-item]', o.item);
      set('[data-order-paid]', new Intl.NumberFormat(undefined, { style: 'currency', currency: o.currency }).format(o.total_cents / 100));
      set('[data-order-date]', new Date(o.created_ms).toLocaleDateString(undefined, { dateStyle: 'long' }));
      set('[data-code]', active ? o.code : 'No longer active');
      set('[data-code-line]', o.lifetime ? 'Lifetime access: every episode we release.' : o.tokens === 1 ? 'Good for one episode.' : `Good for ${o.tokens} episodes.`);
      const copy = order.querySelector('[data-copy]');
      copy.dataset.copy = active ? o.code : '';
      show(copy, active);
      const link = order.querySelector('[data-build-link]');
      show(link, active && !!o.build);
      if (o.build) link.href = o.build.url;
      set('[data-build-line]', !active ? 'The download is off for this order.'
        : o.build ? `Version ${o.build.version}, ${Math.max(1, Math.round(o.build.bytes / 1e6)).toLocaleString()} MB, updated ${new Date(o.build.updated_ms).toLocaleDateString(undefined, { dateStyle: 'medium' })}.`
          : 'A new build is being uploaded. Please check back soon.');
      const closed = order.querySelector('[data-order-closed]');
      closed.textContent = o.status === 'refunded' ? 'This order was refunded, so its code and download are off.'
        : o.status === 'disputed' ? 'This payment is being disputed with the bank, so its code and download are paused.'
          : o.withdrawn_ms ? 'We received your withdrawal. Your refund is on its way.' : '';
      show(closed, !!closed.textContent);
      try { sessionStorage.setItem('fg_order', o.id); } catch (e) { /* the buyer types it instead */ }
      state('ready');
    };
    order.querySelector('[data-order-retry]').addEventListener('click', load);
    load();
  }

  // ── /store/withdraw/ ──────────────────────────────────────
  const withdraw = document.getElementById('withdraw');
  if (withdraw && withdraw.dataset.worker) {
    const form = withdraw.querySelector('form');
    const error = withdraw.querySelector('[data-withdraw-error]');
    const button = form.querySelector('[type="submit"]');
    try { form.elements.order.value = sessionStorage.getItem('fg_order') || ''; } catch (e) { /* the buyer types it */ }
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fail = (text) => { error.textContent = text; show(error, true); };
      if (!form.checkValidity()) return fail('Please fill in your name, your order number and the email you paid with.');
      show(error, false);
      button.disabled = true;
      try {
        const out = await call(withdraw.dataset.worker, '/withdraw',
          { name: form.elements.name.value, order: form.elements.order.value, email: form.elements.email.value });
        withdraw.querySelector('[data-withdraw-time]').textContent =
          new Date(out.received_ms).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'long' });
        show(form, false);
        show(withdraw.querySelector('[data-withdraw-done]'), true);
      } catch (err) {
        button.disabled = false;
        fail(err.shown ? err.message : 'That did not send. Please try again, or email us: the address is on the store terms page.');
      }
    });
  }
})();
