'use strict';
// GoGPS's Russian addresses as the pages and the bot write them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { latin } = require('../public/js/latin.js');

test('streets: the kind translated, the name spelled out in Latin letters', () => {
  for (const [from, to] of [
    ['10 улица Миллий Бог', "10 Milliy Bog ko'chasi"],
    ['Чинабад 2-й проезд', "Chinabad 2-tor ko'chasi"],
    ['улица Ешлик, Ташкент', "Yeshlik ko'chasi, Toshkent"],
    ['Ташкентская кольцевая автомобильная дорога', "Toshkent halqa yo'li"],
    ['Ахангаранский район', 'Axangaran tumani'],
    ['Ахангаранское шоссе', "Axangaran yo'li"],
    ['12 Паркентская улица', "12 Parkent ko'chasi"],
    ['улица Паркентская, 5', "Parkent ko'chasi, 5"],
    ['Ташкентская область', 'Toshkent viloyati'],
    ['ЧИЛАНЗАР', 'CHILANZAR'],
    ['Шайхонтоҳур кўчаси', "Shayxontohur ko'chasi"],
  ]) assert.equal(latin(from), to, from);
});

test('a word inside a longer one is left alone; Latin text and nothing at all come back as they are', () => {
  assert.equal(latin('Дорогаев'), 'Dorogayev');
  assert.equal(latin("Bog' ko'chasi 5"), "Bog' ko'chasi 5");
  assert.equal(latin(null), '');
});

test('no lookbehind: iPhones before iOS 16.4 would not load the site at all', () => {
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../public/js/latin.js'), 'utf8'), /\(\?<[!=]/);
});
