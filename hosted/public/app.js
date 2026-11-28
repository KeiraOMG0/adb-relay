'use strict';
(async () => {
  const $ = (id) => document.getElementById(id);
  const msg = (t, kind) => { showMsg($('msg'), t, kind); if (t) window.scrollTo({ top: 0, behavior: 'smooth' }); };
  let me;
  let info = {};

  try { ({ user: me } = await api('GET', '/api/me')); } catch { location.href = '/'; return; }
  try { info = await api('GET', '/api/info'); } catch { /* ignore */ }
  $('who').textContent = `${me.username}${me.role !== 'user' ? ` (${me.role})` : ''}`;
  $('logout').addEventListener('click', async () => { await api('POST', '/api/logout', {}); location.href = '/'; });

  if (me.status !== 'active') {
    $('pendingName').textContent = me.username;
    $('pending').classList.remove('hidden');
    if (me.status === 'disabled') $('pending').querySelector('h2').textContent = 'Account disabled';
    return;
  }
  $('main').classList.remove('hidden');
  $('repoUrl').textContent = info.repo || '';
  $('serverUrl').textContent = location.origin;
  $('appLink').href = info.appDownload || '#';

  // ---- tabs -------------------------------------------------------------------
  const isAdmin = me.role === 'admin' || me.role === 'owner';
  if (isAdmin) $('adminTab').classList.remove('hidden');
  function show(tab) {
    for (const b of $('tabs').children) b.classList.toggle('active', b.dataset.tab === tab);
    for (const s of document.querySelectorAll('[data-panel]')) s.classList.toggle('hidden', s.dataset.panel !== tab);
    if (tab === 'admin') loadAdmin();
    history.replaceState(null, '', tab === 'devices' ? '/app' : `/app#${tab}`);
  }
  $('tabs').addEventListener('click', (e) => { if (e.target.dataset.tab) { msg(''); show(e.target.dataset.tab); } });
  const start = location.pathname === '/admin' ? 'admin' : location.hash.slice(1);
  if (['setup', 'account'].includes(start) || (start === 'admin' && isAdmin)) show(start);

  // ---- devices ------------------------------------------------------------------
  function statusPill(d) {
    if (!d.phonePaired || !d.pcPaired) return h('span', { class: 'pill wait' }, 'not paired');
    return d.online ? h('span', { class: 'pill on' }, d.streams ? `online · ${d.streams} adb` : 'online') : h('span', { class: 'pill off' }, 'offline');
  }

  function renderPairing(device, p) {
    const box = $('pairing');
    box.replaceChildren(
      h('div', { class: 'row spread' }, h('h2', { class: 'mt0' }, `Pair “${device.name}”`), h('button', { type: 'button', class: 'secondary', onclick: () => box.classList.add('hidden') }, 'Done')),
      h('p', { class: 'small muted' }, `Codes work once and expire at ${new Date(p.expires).toLocaleTimeString()}. Pairing again replaces the old keys.`),
      h('div', { class: 'grid2' },
        h('div', {},
          h('h3', {}, 'Phone'),
          h('div', { class: 'qr' }, svgImg(p.phone.qr, 'Pairing QR code')),
          h('p', { class: 'small' }, 'Scan with the camera, or type in the app:'),
          h('div', { class: 'code-big' }, p.phone.code)),
        h('div', {},
          h('h3', {}, 'PC'),
          h('p', { class: 'small' }, 'In the adb-relay folder:'),
          h('pre', {}, h('code', {}, `node bin/adb-bridge.js pair ${p.pc.code} --server ${location.origin}`)),
          h('button', { type: 'button', class: 'secondary', onclick: (e) => copy(`node bin/adb-bridge.js pair ${p.pc.code} --server ${location.origin}`, e.target) }, 'Copy command'),
          h('p', { class: 'small muted' }, 'Then start the client: node pc-client/adb-bridge.js'))),
    );
    box.classList.remove('hidden');
    box.scrollIntoView({ behavior: 'smooth' });
  }

  async function loadDevices() {
    const { devices, limits, usageToday } = await api('GET', '/api/devices');
    $('usage').textContent = `${devices.length}/${limits.maxDevices} phones · today ${fmtBytes(usageToday)} of ${fmtBytes(limits.dailyMB * 1048576)} · speed limit ${limits.rateKBps >= 1024 ? `${(limits.rateKBps / 1024).toFixed(1)} MB/s` : `${limits.rateKBps} KB/s`} per phone`;
    const list = $('devices');
    if (!devices.length) {
      list.replaceChildren(h('div', { class: 'card muted' }, 'No phones yet. Add one above to get pairing codes.'));
      return;
    }
    list.replaceChildren(...devices.map((d) => h('div', { class: 'card' },
      h('div', { class: 'row spread' },
        h('div', {}, h('h3', {}, d.name, ' ', statusPill(d)),
          h('p', { class: 'small muted' },
            `Phone ${d.phonePaired ? 'paired' : 'not paired'} · PC ${d.pcPaired ? 'paired' : 'not paired'} · last seen ${d.online ? 'now' : fmtAgo(d.lastSeen)}`)),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'secondary', onclick: async () => { try { renderPairing(d, (await api('POST', `/api/devices/${d.id}/pair`, {})).pairing); } catch (e) { msg(e.message); } } }, d.phonePaired && d.pcPaired ? 'Re-pair' : 'Pair'),
          d.online && h('button', { type: 'button', class: 'secondary', onclick: async () => { await api('POST', `/api/devices/${d.id}/kick`, {}); setTimeout(loadDevices, 500); } }, 'Disconnect'),
          h('button', { type: 'button', class: 'secondary', onclick: async () => {
            const name = prompt('New name', d.name);
            if (!name) return;
            try { await api('POST', `/api/devices/${d.id}/rename`, { name }); loadDevices(); } catch (e) { msg(e.message); }
          } }, 'Rename'),
          h('button', { type: 'button', class: 'danger', onclick: async () => {
            if (!confirm(`Remove “${d.name}”? The phone and PC keys stop working immediately.`)) return;
            await api('DELETE', `/api/devices/${d.id}`); loadDevices();
          } }, 'Remove'))),
      d.safetyCode && h('p', { class: 'small' }, 'Safety code ', h('code', {}, d.safetyCode), h('span', { class: 'muted' }, ': should match the app and adb-bridge status.')),
    )));
  }

  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('POST', '/api/devices', { name: $('newName').value.trim() });
      $('newName').value = '';
      renderPairing(r.device, r.pairing);
      loadDevices();
    } catch (err) { msg(err.message); }
  });

  // ---- account --------------------------------------------------------------------
  $('pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/password', { old: $('pwOld').value, password: $('pwNew').value }); e.target.reset(); msg('Password changed.', 'ok'); } catch (err) { msg(err.message); }
  });
  $('delForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!confirm('Delete your account and all phones? This cannot be undone.')) return;
    try { await api('POST', '/api/account/delete', { password: $('delPw').value }); location.href = '/'; } catch (err) { msg(err.message); }
  });

  // ---- admin ----------------------------------------------------------------------
  const limitText = (u) => `${u.limits.maxDevices} phones · ${u.limits.dailyMB} MB/day · ${u.limits.rateKBps} KB/s`;
  async function adminDo(fn) { try { await fn(); loadAdmin(); } catch (e) { msg(e.message); } }

  function userActions(u) {
    const btns = [];
    const set = (body) => adminDo(() => api('POST', `/api/admin/users/${u.id}`, body));
    if (u.id === me.id || u.role === 'owner') return '';
    if (u.status !== 'active') btns.push(h('button', { type: 'button', onclick: () => set({ status: 'active' }) }, u.status === 'pending' ? 'Approve' : 'Enable'));
    if (u.status !== 'disabled') btns.push(h('button', { type: 'button', class: 'secondary', onclick: () => set({ status: 'disabled' }) }, u.status === 'pending' ? 'Reject' : 'Disable'));
    btns.push(h('button', { type: 'button', class: 'secondary', onclick: () => {
      const cur = u.custom;
      const v = prompt('Limits as phones,MB per day,KB/s (empty = site default for each)', [cur.maxDevices ?? '', cur.dailyMB ?? '', cur.rateKBps ?? ''].join(','));
      if (v === null) return;
      const [maxDevices, dailyMB, rateKBps] = v.split(',').map((x) => x.trim());
      set({ limits: { maxDevices, dailyMB, rateKBps } });
    } }, 'Limits'));
    btns.push(h('button', { type: 'button', class: 'secondary', onclick: () => adminDo(async () => {
      const r = await api('POST', `/api/admin/users/${u.id}/reset-link`, {});
      prompt(`One-time password link for ${u.username} (valid ${r.hours} h). Send it to them privately:`, r.link);
    }) }, 'Reset link'));
    if (me.role === 'owner') btns.push(h('button', { type: 'button', class: 'secondary', onclick: () => set({ role: u.role === 'admin' ? 'user' : 'admin' }) }, u.role === 'admin' ? 'Make user' : 'Make admin'));
    btns.push(h('button', { type: 'button', class: 'danger', onclick: () => { if (confirm(`Delete ${u.username} and their phones?`)) adminDo(() => api('DELETE', `/api/admin/users/${u.id}`)); } }, 'Delete'));
    return h('div', { class: 'row' }, btns);
  }

  async function loadAdmin() {
    let data;
    try { data = await api('GET', '/api/admin/overview'); } catch (e) { msg(e.message); return; }
    const { users, devices, settings, stats } = data;
    $('adminStats').textContent = `${users.length} users (${users.filter((u) => u.status === 'pending').length} pending) · ${stats.phonesOnline} phones online · ${stats.streams} adb connections`;
    const pill = (s) => h('span', { class: `pill ${s === 'active' ? 'on' : s === 'pending' ? 'wait' : 'bad'}` }, s);
    $('usersTable').replaceChildren(
      h('tr', {}, h('th', {}, 'User'), h('th', {}, 'Status'), h('th', {}, 'Note'), h('th', {}, 'Usage today'), h('th', {}, 'Actions')),
      ...users.map((u) => h('tr', {},
        h('td', {}, h('strong', {}, u.username), u.role !== 'user' ? ` (${u.role})` : '', h('div', { class: 'small muted' }, `joined ${new Date(u.created).toLocaleDateString()} · last login ${fmtAgo(u.lastLogin)}`)),
        h('td', {}, pill(u.status)),
        h('td', { class: 'small' }, u.note || h('span', { class: 'muted' }, '-')),
        h('td', { class: 'small' }, `${fmtBytes(u.usageToday)} · ${u.devices} phones`, h('div', { class: 'muted' }, limitText(u))),
        h('td', {}, userActions(u)))),
    );
    $('devTable').replaceChildren(
      h('tr', {}, h('th', {}, 'Phone'), h('th', {}, 'Owner'), h('th', {}, 'State'), h('th', {}, '')),
      ...devices.map((d) => h('tr', {},
        h('td', {}, d.name), h('td', {}, d.username), h('td', {}, statusPill(d), h('div', { class: 'small muted' }, `last seen ${d.online ? 'now' : fmtAgo(d.lastSeen)}`)),
        h('td', {}, d.online ? h('button', { type: 'button', class: 'secondary', onclick: () => adminDo(() => api('POST', `/api/admin/devices/${d.id}/kick`, {})) }, 'Disconnect') : ''))),
    );
    const f = $('settingsForm');
    const field = (key, label, attrs) => h('div', {}, h('label', { for: `set-${key}` }, label), h('input', { id: `set-${key}`, type: 'number', value: settings[key], ...attrs }));
    f.replaceChildren(
      h('div', {}, h('label', { for: 'set-signupMode' }, 'Sign-ups'),
        h('select', { id: 'set-signupMode' }, ...[['approval', 'Need my approval'], ['open', 'Open to anyone'], ['closed', 'Closed']].map(([v, t]) => h('option', { value: v, selected: settings.signupMode === v }, t)))),
      field('maxUsers', 'Max accounts', { min: 1 }),
      field('maxDevices', 'Phones per user', { min: 0 }),
      field('dailyMB', 'Data per user per day (MB)', { min: 1 }),
      field('rateKBps', 'Speed per phone (KB/s)', { min: 16 }),
      field('maxStreamsPerDevice', 'adb connections per phone', { min: 1 }),
      field('maxStreamsTotal', 'adb connections total', { min: 1 }),
      h('div', {}, h('label', {}, ' '), h('button', { type: 'submit' }, 'Save settings')),
    );
    const { entries } = await api('GET', '/api/admin/audit');
    $('auditTable').replaceChildren(
      h('tr', {}, h('th', {}, 'When'), h('th', {}, 'User'), h('th', {}, 'Action'), h('th', {}, 'Detail'), h('th', {}, 'IP')),
      ...entries.map((a) => h('tr', { class: 'small' }, h('td', {}, new Date(a.ts).toLocaleString()), h('td', {}, a.username || '-'), h('td', {}, a.action), h('td', {}, a.detail || ''), h('td', { class: 'mono' }, a.ip || ''))),
    );
  }

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { signupMode: $('set-signupMode').value };
    for (const k of ['maxUsers', 'maxDevices', 'dailyMB', 'rateKBps', 'maxStreamsPerDevice', 'maxStreamsTotal']) body[k] = Number($(`set-${k}`).value);
    try { await api('POST', '/api/admin/settings', body); msg('Settings saved.', 'ok'); loadAdmin(); } catch (err) { msg(err.message); }
  });

  await loadDevices().catch((e) => msg(e.message));
  setInterval(() => { if (!document.hidden) loadDevices().catch(() => {}); }, 15000);
})();
