// "‹ Bugun, 21-dekabr ›": the day a page shows. One back, one forward, never past today; pressing its name opens the
// browser's own calendar (a date field lies over it, unseen).
import { $, addDays, dayLabel, html, icon, isDay, setHtml, today, WEEKDAYS } from './ui.js';

export const dayName = (day) => (day === today() ? `Bugun, ${dayLabel(day)}` : day === addDays(today(), -1) ? `Kecha, ${dayLabel(day)}`
  : `${WEEKDAYS[(new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7]}, ${dayLabel(day, day.slice(0, 4) !== today().slice(0, 4))}`);

/** Fills `box`; `ids`: [the date field, back, forward]. Returns set(day), which changes what is shown without calling onChange. */
export function dayPicker(box, { value, ids: [field, back, forward], onChange }) {
  box.classList.add('daypick');
  setHtml(box, html`<button class="icon-btn" type="button" id="${back}" title="Oldingi kun" aria-label="Oldingi kun">‹</button>
    <label class="daypick-now">${icon('calendar')}<span class="daypick-name"></span><input type="date" id="${field}" aria-label="Kun" /></label>
    <button class="icon-btn" type="button" id="${forward}" title="Keyingi kun" aria-label="Keyingi kun">›</button>`);
  const input = $('input', box);
  let day;
  const set = (d) => {
    day = d;
    input.max = today();
    input.value = d;
    $('.daypick-name', box).textContent = dayName(d);
    $(`#${forward}`, box).disabled = d >= today();
  };
  const go = (d) => { if (d === day) return; set(d); onChange(d); };
  input.addEventListener('change', () => { if (!input.value) go(today()); else if (isDay(input.value) && input.value <= today()) go(input.value); });
  input.addEventListener('click', () => { try { input.showPicker?.(); } catch { /* the field itself works */ } });
  $(`#${back}`, box).onclick = () => go(addDays(day, -1));
  $(`#${forward}`, box).onclick = () => { if (day < today()) go(addDays(day, 1)); };
  set(value);
  return set;
}
