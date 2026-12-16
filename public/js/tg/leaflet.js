// The map library (150 KB), fetched only when a screen with a map needs it, or in the background once the first screen
// is up. map.js finds it as the global L.
let loading = null;

export function loadLeaflet() {
  loading ||= new Promise((resolve, reject) => {
    const at = (f) => new URL(`../../vendor/leaflet/${f}`, import.meta.url).href;
    const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: at('leaflet.css') });
    const js = Object.assign(document.createElement('script'), { src: at('leaflet.js') });
    let left = 2;
    const done = () => { if (!--left) resolve(); };
    const failed = () => { loading = null; css.remove(); js.remove(); reject(new Error("Xarita yuklanmadi. Internetni tekshirib, qayta urinib ko'ring.")); };
    for (const x of [css, js]) { x.onload = done; x.onerror = failed; }
    document.querySelector('link[rel="stylesheet"]').before(css); // ahead of app.css, which overrides it
    document.head.append(js);
  });
  return loading;
}
