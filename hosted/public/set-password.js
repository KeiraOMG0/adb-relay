'use strict';
(async () => {
  const $ = (id) => document.getElementById(id);
  // The token is in the URL fragment, so it never reaches server logs or Referer headers.
  const token = location.hash.slice(1);
  history.replaceState(null, '', '/set-password');
  try {
    const { username } = await api('GET', `/api/link/${encodeURIComponent(token)}`);
    $('who').textContent = `Account: ${username}`;
  } catch (e) {
    showMsg($('msg'), e.message);
    for (const el of $('form').querySelectorAll('input, button')) el.disabled = true;
    return;
  }
  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('pw').value !== $('pw2').value) { showMsg($('msg'), 'The passwords do not match'); return; }
    try {
      await api('POST', '/api/set-password', { token, password: $('pw').value });
      location.href = '/app';
    } catch (err) { showMsg($('msg'), err.message); }
  });
})();
