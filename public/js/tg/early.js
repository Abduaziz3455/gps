// Runs the moment it arrives, without waiting for Telegram's script or the app's own files: asks the server for the
// login and the first screen, and puts on Telegram's colours so the app doesn't open in the wrong ones.
// Telegram hands both over in the address; on a reload they are gone from there, and main.js does the asking.
(() => {
  const launch = new URLSearchParams(location.hash.slice(1));
  const root = document.documentElement;
  try {
    const colors = JSON.parse(launch.get('tgWebAppThemeParams') || '{}');
    for (const [name, v] of Object.entries(colors)) if (/^#[0-9a-f]{6}$/i.test(v)) root.style.setProperty(`--tg-theme-${name.replace(/_/g, '-')}`, v);
    const bg = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(colors.bg_color);
    if (bg) {
      const [r, g, b] = bg.slice(1).map((x) => parseInt(x, 16));
      root.dataset.theme = r * 0.299 + g * 0.587 + b * 0.114 < 128 ? 'dark' : 'light';
      root.classList.add('tg-themed');
    }
  } catch { /* Telegram's script sets the colours a moment later */ }

  const initData = launch.get('tgWebAppData');
  if (!initData) return;
  window.tgLogin = {
    initData,
    answer: fetch('/api/auth/telegram', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ initData, screen: true }),
    }).then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) }), () => null),
  };
})();
