// The Telegram app around the page (https://core.telegram.org/bots/webapps). Everything goes through here, so the
// rest of the mini app works the same when Telegram's script is missing or old: the features it lacks just do nothing.

const W = () => window.Telegram?.WebApp || null;
const at = (v) => { const w = W(); return !!w && (!w.isVersionAtLeast || w.isVersionAtLeast(v)); };

/** Telegram puts its data in the address the first time the page opens; its script reads it from there. */
const launch = new URLSearchParams(location.hash.slice(1));
const query = new URLSearchParams(location.search);

/** The signed description of who opened the app, or '' outside Telegram. */
export function initData() {
  return W()?.initData || launch.get('tgWebAppData') || '';
}

/** What the t.me link asked for: e123 (a gate event), v45 (a vehicle), a (alerts). */
export function startParam() {
  return W()?.initDataUnsafe?.start_param || launch.get('tgWebAppStartParam') || query.get('tgWebAppStartParam') || '';
}

export const platform = () => W()?.platform || launch.get('tgWebAppPlatform') || 'unknown';

/** The first screen is drawn: Telegram takes its own loading picture away. */
export function ready() { try { W()?.ready(); } catch (e) { console.warn(e); } }

export function open() {
  const w = W();
  if (!w) return;
  try {
    w.expand();
    if (at('7.7')) w.disableVerticalSwipes(); // the map and the lists scroll; a swipe down must not close the app
  } catch (e) { console.warn(e); }
}

/** Light or dark as Telegram shows it; follows changes. */
export function onTheme(fn) {
  const w = W();
  const apply = () => fn(w?.colorScheme || document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  apply();
  w?.onEvent?.('themeChanged', apply);
}

/** Whether Telegram told us its colours: its script keeps them in the page as --tg-theme-* (css/tg.css uses them). */
export const themed = () => !!document.documentElement.style.getPropertyValue('--tg-theme-bg-color');

/** Telegram's header, background and bottom bar in the page's colours, so the app and Telegram look like one. */
export function colors({ page, bar }) {
  const w = W();
  if (!at('6.1')) return;
  // Before 6.9 the header takes only Telegram's own colour names.
  try { w.setHeaderColor(at('6.9') ? page : 'secondary_bg_color'); w.setBackgroundColor(page); if (at('7.10')) w.setBottomBarColor(bar); } catch { /* old client */ }
}

let backFn = null;
/** Telegram's back button in its header: shown with a handler, hidden with null. */
export function back(fn) {
  const w = W();
  if (!w?.BackButton || !at('6.1')) return;
  if (backFn) w.BackButton.offClick(backFn);
  backFn = fn;
  if (fn) { w.BackButton.onClick(fn); w.BackButton.show(); } else w.BackButton.hide();
}

/** "Settings" in Telegram's ⋮ menu. */
export function settings(fn) {
  const b = W()?.SettingsButton;
  if (!b || !at('7.0')) return;
  b.onClick(fn);
  b.show();
}

let mainFn = null;
/** Telegram's big button under the app: shown with a text and a handler, hidden with null. False when there is none. */
export function mainButton(text, fn) {
  const b = W()?.MainButton;
  if (!b) return false;
  if (mainFn) b.offClick(mainFn);
  mainFn = text ? fn : null;
  if (text) { b.setText(text); b.onClick(fn); b.show(); } else b.hide();
  return true;
}

/** A choice of up to two buttons [{id, text}] in Telegram's own dialog; the id, or null. The first one on old clients. */
export function choose(message, buttons) {
  const w = W();
  if (!w?.showPopup || !at('6.2')) return Promise.resolve(buttons[0].id);
  return new Promise((resolve) => {
    try { w.showPopup({ message, buttons: [...buttons.map((b) => ({ id: b.id, type: 'default', text: b.text })), { type: 'cancel' }] }, (id) => resolve(buttons.some((b) => b.id === id) ? id : null)); } catch { resolve(null); } // one is already open
  });
}

/** Whether this phone could get the app's icon on its home screen and, as far as Telegram knows, has none yet. */
export function canAddToHome() {
  const w = W();
  if (!w?.checkHomeScreenStatus || !at('8.0')) return Promise.resolve(false);
  return new Promise((resolve) => { try { w.checkHomeScreenStatus((s) => resolve(s === 'missed' || s === 'unknown')); } catch { resolve(false); } });
}
export function addToHome() { try { W()?.addToHomeScreen?.(); } catch (e) { console.warn(e); } }

export function haptic(kind = 'light') {
  const h = W()?.HapticFeedback;
  if (!h || !at('6.1')) return;
  try { if (['success', 'warning', 'error'].includes(kind)) h.notificationOccurred(kind); else if (kind === 'select') h.selectionChanged(); else h.impactOccurred(kind); } catch { /* ignore */ }
}

/** Yes or no, in Telegram's own dialog when it has one. */
export function confirm(text) {
  const w = W();
  if (w?.showConfirm && at('6.2')) return new Promise((resolve) => w.showConfirm(text, (ok) => resolve(!!ok)));
  return Promise.resolve(window.confirm(text));
}

/** A link outside Telegram: the browser, or a maps app. */
export function openLink(url) {
  const w = W();
  if (w?.openLink) w.openLink(url); else window.open(url, '_blank', 'noopener');
}

/** A point in a maps app: Yandex (most used here) or Google, the person picks. */
export async function openMaps(v) {
  const lat = v.lat.toFixed(6), lng = v.lng.toFixed(6);
  const app = await choose("Qaysi xaritada ochilsin?", [{ id: 'yandex', text: 'Yandex' }, { id: 'google', text: 'Google' }]);
  if (app === 'yandex') openLink(`https://yandex.uz/maps/?pt=${lng},${lat}&z=16&l=map`);
  if (app === 'google') openLink(`https://www.google.com/maps/search/?api=1&query=${lat},${lng}`);
}

export function close() { W()?.close?.(); }
