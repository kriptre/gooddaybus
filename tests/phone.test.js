'use strict';
// Розбір телефонних номерів. Модуль спільний для клієнта й сервера, тому тест один.
const { test } = require('node:test');
const assert = require('node:assert');
const { COUNTRIES, parsePhone, formatPhone } = require('../lib/phone.js');

// Усі ці записи - один і той самий український номер
const UA_SAME = [
    '0671234567',
    '067 123 45 67',
    '(067) 123-45-67',
    '067-123-45-67',
    '380671234567',
    '+380671234567',
    '00380671234567',
    '+380 67 123 45 67',
    '+380 067 123 45 67',
    '  0671234567  '
];

test('усі записи українського номера дають один E.164', () => {
    for (const raw of UA_SAME) {
        const r = parsePhone(raw);
        assert.strictEqual(r.ok, true, `не розпізнано: ${raw}`);
        assert.strictEqual(r.e164, '+380671234567', `різний результат для: ${raw}`);
        assert.strictEqual(r.country.iso, 'UA', `не Україна: ${raw}`);
    }
});

test('європейські номери розпізнаються за кодом країни', () => {
    const cases = [
        ['+48501234567', 'PL', '+48501234567'],
        ['+48 501 234 567', 'PL', '+48501234567'],
        ['0048501234567', 'PL', '+48501234567'],
        ['+420777123456', 'CZ', '+420777123456'],
        ['+421905123456', 'SK', '+421905123456'],
        ['+4915112345678', 'DE', '+4915112345678'],
        ['+37369123456', 'MD', '+37369123456'],
        ['+37061234567', 'LT', '+37061234567']
    ];
    for (const [raw, iso, e164] of cases) {
        const r = parsePhone(raw);
        assert.strictEqual(r.ok, true, `не розпізнано: ${raw}`);
        assert.strictEqual(r.country.iso, iso, `країна для ${raw}`);
        assert.strictEqual(r.e164, e164, `E.164 для ${raw}`);
    }
});

// Головний баг, через який писався цей модуль: раніше normPhone робив із цього
// +38501234567 - неіснуючий український номер, і він їхав у бронь перевізника.
test('польський номер без коду НЕ стає українським', () => {
    const r = parsePhone('501234567');
    assert.strictEqual(r.ok, false, '501234567 не має прийматись');
    assert.notStrictEqual(r.e164, '+38501234567');
});

test('довший код країни виграє над коротшим', () => {
    assert.strictEqual(parsePhone('+37061234567').country.iso, 'LT');
    assert.strictEqual(parsePhone('+380671234567').country.iso, 'UA');
});

test('мусор відхиляється з конкретною причиною', () => {
    assert.strictEqual(parsePhone('123456789').reason, 'unknownCountry');
    assert.strictEqual(parsePhone('').reason, 'empty');
    assert.strictEqual(parsePhone('   ').reason, 'empty');
    assert.strictEqual(parsePhone(null).reason, 'empty');
    assert.strictEqual(parsePhone('067abc4567').reason, 'chars');
    assert.strictEqual(parsePhone('+380').reason, 'noNumber');
    // 12 цифр з нуля: не місцевий український запис і не код країни
    assert.strictEqual(parsePhone('067123456789').ok, false);
});

test('недобір і перебір цифр - reason length із деталями', () => {
    const short = parsePhone('+380 67 123 45');
    assert.strictEqual(short.ok, false);
    assert.strictEqual(short.reason, 'length');
    assert.strictEqual(short.cc, '380');
    assert.strictEqual(short.got, 7);
    assert.deepStrictEqual(short.expected, [9]);

    const long = parsePhone('+380671234567890');
    assert.strictEqual(long.ok, false);
    assert.strictEqual(long.reason, 'length');
});

test('formatPhone групує цифри для показу', () => {
    assert.strictEqual(formatPhone('+380671234567'), '+380 67 123 45 67');
    assert.strictEqual(formatPhone('+48501234567'), '+48 501 234 567');
});

test('кожна країна в таблиці має заповнені поля', () => {
    const seen = new Set();
    for (const c of COUNTRIES) {
        assert.ok(/^\d{1,4}$/.test(c.cc), `дивний код: ${c.cc}`);
        assert.ok(/^[A-Z]{2}$/.test(c.iso), `дивний iso: ${c.iso}`);
        assert.ok(c.nameUk && c.nameEn, `немає назви для ${c.iso}`);
        assert.ok(Array.isArray(c.len) && c.len.length, `немає довжин для ${c.iso}`);
        assert.ok(!seen.has(c.iso), `дубль країни: ${c.iso}`);
        seen.add(c.iso);
    }
});

test('жоден видимий текст не містить em-dash', () => {
    const src = require('node:fs').readFileSync(require.resolve('../lib/phone.js'), 'utf8');
    assert.ok(!src.includes('—'), 'у lib/phone.js є em-dash');
});
