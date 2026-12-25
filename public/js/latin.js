// GoGPS's addresses are in Russian ("10 улица Миллий Бог", "Чинабад 2-й проезд"); the pages and the bot are in Uzbek with
// Latin letters. Kinds of streets are translated, names are spelled out: "10 Milliy Bog ko'chasi", "Chinabad 2-tor ko'chasi".
// Used by the server too (src/reports.js).

// The letter before a word is captured and put back: a lookbehind would stop the whole site on iPhones before iOS 16.4.
const L = '(^|[^\\p{L}])', R = '(?![\\p{L}])';
const word = (w, to) => [new RegExp(`${L}(?:${w})${R}`, 'giu'), (m, before) => before + to];
const WORDS = [
  // "Ахангаранское шоссе", "Паркентская улица": the street is named after the town.
  [/(\p{L}{3,})ск(?:ий|ая|ое) (?=улица|проезд|переулок|тупик|проспект|шоссе|дорога|тракт|район|область|массив)/giu, '$1 '],
  [/[\u200b\u200e\u200f\ufeff]/g, ''],
  [/улица (\p{L}{3,})ская(?!\p{L})/giu, 'улица $1'],
  // "улица X" is said "X ko'chasi"
  [new RegExp(`${L}улица ([^,·]*[^,·\\s])`, 'giu'), "$1$2 ko'chasi"],
  [new RegExp(`(\\d+)-(?:й|я|ой|ий) (?:проезд|переулок)${R}`, 'giu'), "$1-tor ko'chasi"],
  [new RegExp(`(\\d+)-(?:й|я|ой|ий) тупик${R}`, 'giu'), "$1-berk ko'chasi"],
  [new RegExp(`(\\d+)-(?:й|я|ой|ий|е|ое)${R}`, 'giu'), '$1-'],
  word('Малая кольцевая дорога', "Kichik halqa yo'li"),
  word('Ташкентская кольцевая(?: автомобильная)? дорога', "Toshkent halqa yo'li"),
  word('кольцевая дорога', "halqa yo'li"),
  word('улица|кучаси|кўчаси', "ko'chasi"),
  word('куча|кўча', "ko'cha"),
  word('проезд|переулок', "tor ko'chasi"),
  word('тупик', "berk ko'chasi"),
  word('проспект', "shoh ko'chasi"),
  word('шоссе|дорога|тракт|йули|йўли', "yo'li"),
  word('кольцевая', 'halqa'),
  word('площадь', 'maydoni'),
  word('массив', 'mavzesi'),
  word('район', 'tumani'),
  word('область', 'viloyati'),
  word('Ташкент', 'Toshkent'),
  word('Узбекистан', "O'zbekiston"),
  word('Самарканд', 'Samarqand'),
  word('Сергели', "Sirg'ali"),
];
const LETTERS = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x',
  ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: "'", ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: "o'", қ: 'q', ғ: "g'", ҳ: 'h' };

export function latin(text) {
  let s = String(text ?? '');
  if (!/[а-яё]/i.test(s)) return s;
  for (const [from, to] of WORDS) s = s.replace(from, to);
  return s.replace(/[а-яёўқғҳ]/gi, (c, i) => {
    const low = c.toLowerCase(), up = c !== low;
    // "Ешлик": ye at the start of a word and after a vowel.
    const x = low === 'е' ? (/(^|[^\p{L}]|[аеёиоуэюяыaeiou])$/iu.test(s.slice(0, i)) ? 'ye' : 'e') : LETTERS[low];
    if (!up) return x;
    const next = s[i + 1]; // "ЧИЛАНЗАР" stays all capitals, "Чиланзар" only its first letter
    return next && /\p{L}/u.test(next) && next === next.toUpperCase() ? x.toUpperCase() : x.charAt(0).toUpperCase() + x.slice(1);
  });
}
