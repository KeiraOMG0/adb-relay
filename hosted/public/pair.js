'use strict';
(async () => {
  const code = decodeURIComponent(location.pathname.split('/').pop() || '').toUpperCase();
  document.getElementById('code').textContent = code;
  document.getElementById('server').textContent = location.origin;
  const q = `server=${encodeURIComponent(location.origin)}&code=${encodeURIComponent(code)}`;
  // On Android, an intent: URL makes Chrome hand the link straight to the app.
  document.getElementById('open').href = /Android/i.test(navigator.userAgent)
    ? `intent://pair?${q}#Intent;scheme=adbbridge;package=xyz.idlesys.adbbridge;end`
    : `adbbridge://pair?${q}`;
  try {
    const info = await api('GET', '/api/info');
    document.getElementById('dl').href = info.appDownload;
  } catch { /* ignore */ }
})();
