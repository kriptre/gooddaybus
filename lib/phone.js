'use strict';
// Розбір і нормалізація телефонних номерів - єдине джерело правди для клієнта й сервера.
// Сервер робить require; build-routes.js приклеює цей файл до app.js перед terser,
// де він стає глобальним PHONE. Тому тут лише ES5-синтаксис і жодних залежностей.
//
// Модуль НЕ знає про мови: при відмові повертає код причини, а текст беруть словники
// (T у public/app.js, ERR у server.js, i18n/en.json).
//
// Свідомо НЕ перевіряємо код оператора (067/050/093...): джерела на переліки кодів
// розходяться між собою, Київстар у 2024 запустив 077, і застаріла таблиця відбивала б
// живих клієнтів. Хибна відмова тут дорожча за пропущений мусор, бо це втрачена продажа.
// Код країни плюс довжина ловлять реальні проблеми: недобір цифр, опечатку, мусор
// і закордонний номер, записаний без коду країни.
var PHONE = (function () {
    'use strict';

    // len - кількість цифр національного номера БЕЗ коду країни.
    // Для країн маршрутної мережі довжини точні. Для решти - свідомо широкий діапазон.
    var WIDE = [8, 9, 10, 11, 12];
    var COUNTRIES = [
        { cc: '380', iso: 'UA', nameUk: 'Україна', nameEn: 'Ukraine', len: [9] },
        { cc: '48', iso: 'PL', nameUk: 'Польща', nameEn: 'Poland', len: [9] },
        { cc: '420', iso: 'CZ', nameUk: 'Чехія', nameEn: 'Czechia', len: [9] },
        { cc: '421', iso: 'SK', nameUk: 'Словаччина', nameEn: 'Slovakia', len: [9] },
        { cc: '49', iso: 'DE', nameUk: 'Німеччина', nameEn: 'Germany', len: [10, 11] },
        { cc: '36', iso: 'HU', nameUk: 'Угорщина', nameEn: 'Hungary', len: [9] },
        { cc: '40', iso: 'RO', nameUk: 'Румунія', nameEn: 'Romania', len: [9] },
        { cc: '373', iso: 'MD', nameUk: 'Молдова', nameEn: 'Moldova', len: [8] },
        { cc: '43', iso: 'AT', nameUk: 'Австрія', nameEn: 'Austria', len: WIDE },
        { cc: '39', iso: 'IT', nameUk: 'Італія', nameEn: 'Italy', len: [9, 10] },
        { cc: '31', iso: 'NL', nameUk: 'Нідерланди', nameEn: 'Netherlands', len: [9] },
        { cc: '32', iso: 'BE', nameUk: 'Бельгія', nameEn: 'Belgium', len: [8, 9] },
        { cc: '33', iso: 'FR', nameUk: 'Франція', nameEn: 'France', len: [9] },
        { cc: '34', iso: 'ES', nameUk: 'Іспанія', nameEn: 'Spain', len: [9] },
        { cc: '351', iso: 'PT', nameUk: 'Португалія', nameEn: 'Portugal', len: [9] },
        { cc: '370', iso: 'LT', nameUk: 'Литва', nameEn: 'Lithuania', len: [8] },
        { cc: '371', iso: 'LV', nameUk: 'Латвія', nameEn: 'Latvia', len: [8] },
        { cc: '372', iso: 'EE', nameUk: 'Естонія', nameEn: 'Estonia', len: [7, 8] },
        { cc: '44', iso: 'GB', nameUk: 'Велика Британія', nameEn: 'United Kingdom', len: [10] },
        { cc: '41', iso: 'CH', nameUk: 'Швейцарія', nameEn: 'Switzerland', len: [9] },
        { cc: '46', iso: 'SE', nameUk: 'Швеція', nameEn: 'Sweden', len: [7, 8, 9] },
        { cc: '45', iso: 'DK', nameUk: 'Данія', nameEn: 'Denmark', len: [8] },
        { cc: '47', iso: 'NO', nameUk: 'Норвегія', nameEn: 'Norway', len: [8] },
        { cc: '358', iso: 'FI', nameUk: 'Фінляндія', nameEn: 'Finland', len: [9, 10] },
        { cc: '353', iso: 'IE', nameUk: 'Ірландія', nameEn: 'Ireland', len: [9] },
        { cc: '385', iso: 'HR', nameUk: 'Хорватія', nameEn: 'Croatia', len: [8, 9] },
        { cc: '386', iso: 'SI', nameUk: 'Словенія', nameEn: 'Slovenia', len: [8] },
        { cc: '359', iso: 'BG', nameUk: 'Болгарія', nameEn: 'Bulgaria', len: [8, 9] },
        { cc: '30', iso: 'GR', nameUk: 'Греція', nameEn: 'Greece', len: [10] }
    ];

    // Найдовший збіг, інакше +370 (Литва) сплутається з коротшим кодом
    function byLongestCode(digits) {
        var best = null;
        for (var i = 0; i < COUNTRIES.length; i++) {
            var c = COUNTRIES[i];
            if (digits.indexOf(c.cc) === 0 && (!best || c.cc.length > best.cc.length)) best = c;
        }
        return best;
    }

    function parsePhone(raw) {
        var s = String(raw == null ? '' : raw).trim();
        if (!s) return { ok: false, reason: 'empty' };
        if (/[^\d\s+\-().]/.test(s)) return { ok: false, reason: 'chars' };

        var digits = (s.match(/\d/g) || []).join('');
        if (!digits) return { ok: false, reason: 'empty' };

        var plus = s.charAt(0) === '+';
        if (/^00\d{6,}$/.test(digits)) { digits = digits.slice(2); plus = true; }

        // Найчастіший випадок першим: місцевий український запис 0XXXXXXXXX
        if (!plus && /^0\d{9}$/.test(digits)) {
            return { ok: true, e164: '+380' + digits.slice(1), country: COUNTRIES[0] };
        }

        var c = byLongestCode(digits);
        if (!c) return { ok: false, reason: 'unknownCountry' };

        var nat = digits.slice(c.cc.length);
        // Подвійний префікс: +380 067... - зайвий національний нуль
        if (c.iso === 'UA' && nat.length === 10 && nat.charAt(0) === '0') nat = nat.slice(1);
        if (!nat) return { ok: false, reason: 'noNumber', cc: c.cc };
        if (c.len.indexOf(nat.length) === -1) {
            return { ok: false, reason: 'length', cc: c.cc, expected: c.len, got: nat.length };
        }
        return { ok: true, e164: '+' + c.cc + nat, country: c };
    }

    // Групування для показу людині. Український номер звично читається 2-3-2-2.
    function formatPhone(e164) {
        var r = parsePhone(e164);
        if (!r.ok) return String(e164 == null ? '' : e164);
        var cc = r.country.cc, nat = r.e164.slice(1 + cc.length), g = [];
        if (r.country.iso === 'UA' && nat.length === 9) {
            g = [nat.slice(0, 2), nat.slice(2, 5), nat.slice(5, 7), nat.slice(7)];
        } else {
            for (var i = 0; i < nat.length; i += 3) g.push(nat.slice(i, i + 3));
        }
        return '+' + cc + ' ' + g.join(' ');
    }

    return { COUNTRIES: COUNTRIES, parsePhone: parsePhone, formatPhone: formatPhone };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = PHONE;
