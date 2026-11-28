'use strict';
(async () => {
  const $ = (id) => document.getElementById(id);
  try {
    const info = await api('GET', '/api/info');
    $('repoLink').href = info.repo;
    $('selfHost').href = info.repo;
    const modes = {
      open: 'Sign-ups are open.',
      approval: 'New accounts are approved by hand, usually within a day.',
      closed: 'Sign-ups are closed right now.',
    };
    $('signupMode').textContent = modes[info.signupMode] || '';
    if (info.signupMode === 'closed') for (const el of $('signupForm').querySelectorAll('input, textarea, button')) el.disabled = true;
  } catch { /* offline */ }

  try {
    const { user } = await api('GET', '/api/me');
    $('meName').textContent = user.username;
    $('signedIn').classList.remove('hidden');
    $('forms').classList.add('hidden');
  } catch { /* not signed in */ }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/login', { username: $('lu').value.trim(), password: $('lp').value });
      location.href = '/app';
    } catch (err) { showMsg($('loginMsg'), err.message); }
  });

  $('signupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/signup', { username: $('su').value.trim(), password: $('sp').value, note: $('sn').value, agree: $('sa').checked });
      location.href = '/app';
    } catch (err) { showMsg($('signupMsg'), err.message); }
  });
})();
