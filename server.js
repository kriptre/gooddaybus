const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const os = require('os');
const crypto = require('node:crypto');
const db = require('./db');
const { parsePhone } = require('./lib/phone.js'); // спільний із клієнтом розбір телефонів

// Завантажуємо секрети з файлу .env (якщо є). Node 22+ має вбудований loadEnvFile.
try { process.loadEnvFile(); } catch { /* .env необов'язковий */ }

const app = express();
// Хостинг (Railway тощо) сам видає порт через змінну PORT. Локально — 3000.
const PORT = process.env.PORT || 3000;
// За реверс-проксі (Railway/Nginx) — щоб req.ip був реальним IP клієнта (для rate-limit)
app.set('trust proxy', 1);

// Глобальні запобіжники: одна необроблена помилка в проміс-ланцюжку не повинна ронити сервіс.
// Лише логуємо й алертимо в приватний чат - процес НЕ вбиваємо (process.exit не викликаємо).
process.on('unhandledRejection', err => { console.error('[unhandledRejection]', err?.message || err); alertAdmin('unhandledRejection', err?.message || err); });
process.on('uncaughtException', err => { console.error('[uncaughtException]', err?.message || err); alertAdmin('uncaughtException', err?.message || err); });

// Локальна IP-адреса машини (Telegram не робить клікабельним "localhost",
// а ось http://192.168.x.x:PORT — робить, і відкривається з телефону в тій же Wi-Fi).
function getLanIp() {
    for (const iface of Object.values(os.networkInterfaces())) {
        for (const i of iface) {
            if (i.family === 'IPv4' && !i.internal) return i.address;
        }
    }
    return 'localhost';
}

// Безпекові заголовки. CSP: лише self + Google Fonts + GTM/GA (жодних інших CDN).
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            // Google Ads (тег AW- через GTM): конверсії й ремаркетинг ідуть на googleadservices/googlesyndication/doubleclick.
            // Без цих доменів CSP мовчки блокує збір конверсій - рекламні кліки не повʼязуються з бронюваннями.
            scriptSrc: ["'self'", "'unsafe-inline'", 'https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://googleads.g.doubleclick.net', 'https://challenges.cloudflare.com'],
            styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
            imgSrc: ["'self'", 'data:', 'https://www.googletagmanager.com', 'https://*.google-analytics.com', 'https://pagead2.googlesyndication.com', 'https://www.googleadservices.com', 'https://googleads.g.doubleclick.net', 'https://www.google.com'],
            connectSrc: ["'self'", 'https://www.google-analytics.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://www.googletagmanager.com', 'https://pagead2.googlesyndication.com', 'https://www.googleadservices.com', 'https://googleads.g.doubleclick.net', 'https://www.google.com'],
            frameSrc: ["'self'", 'https://www.googletagmanager.com', 'https://td.doubleclick.net', 'https://challenges.cloudflare.com'],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"]
        }
    },
    crossOriginEmbedderPolicy: false
}));
app.use(compression()); // gzip відповідей (HTML/JSON/CSS) — менше трафіку, швидше завантаження

// CORS: у проді дозволяємо лише наш домен; локально — будь-який (зручно для розробки).
// Сам сайт працює same-origin (фронт віддається цим же сервером), тож на нього це не впливає.
const CORS_ALLOW = (process.env.CORS_ORIGINS ||
    'https://gooddaybus.com,https://www.gooddaybus.com').split(',').map(s => s.trim());
app.use(cors({
    origin(origin, cb) {
        // origin відсутній у same-origin/мобільних/curl запитах — дозволяємо
        if (!origin || process.env.NODE_ENV !== 'production' || CORS_ALLOW.includes(origin)) return cb(null, true);
        cb(null, false);
    }
}));
app.use(express.json({ limit: '64kb' })); // захист від велетенських тіл запитів

// Виключення з аналітики: власні (тестові) заходи не повинні псувати статистику.
// 1) за IP - список у EXCLUDED_IPS (через кому);
// 2) за прапором notrack у запиті - браузер, де відкрито gooddaybus.com/?notrack=1.
const EXCLUDED_IPS = new Set((process.env.EXCLUDED_IPS || '').split(',').map(s => s.trim()).filter(Boolean));
const skipStats = req => EXCLUDED_IPS.has(req.ip) || req.body?.notrack === true;

// SEO: один канонічний домен - www.gooddaybus.com перенаправляємо на голий домен (301)
app.use((req, res, next) => {
    const host = req.headers.host || '';
    if (host.startsWith('www.')) return res.redirect(301, `https://${host.slice(4)}${req.originalUrl}`);
    next();
});

// Сторінка броні: /t/<токен>. Токен читає клієнтський JS сторінки - сервер просто віддає html
app.get('/t/:token', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'booking.html')));
// Англійська версія - той самий механізм, окремий згенерований файл (build-i18n.js)
app.get('/en/t/:token', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'en', 'booking.html')));

// Роздаємо ЛИШЕ публічну папку (index.html, admin.html, stats.html).
// Завдяки цьому .env, orders.db, server.js та інші файли НЕ доступні через URL.
// no-cache для HTML: браузер щоразу звіряє версію з сервером (ETag → дешеве 304),
// тому після деплою користувачі одразу бачать нову версію, а не стару з кешу.
app.use(express.static(require('path').join(__dirname, 'public'), {
    extensions: ['html'], // чисті URL без .html: /kyiv-varshava → kyiv-varshava.html
    setHeaders(res, filePath) {
        const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
        if (ext === '.html') {
            res.setHeader('Cache-Control', 'no-cache'); // звіряємо версію щоразу (дешеве 304)
        } else if (ext === '.js' || ext === '.css') {
            // версіонуються через ?v=хеш у HTML, тож кешуємо надовго - менше запитів при переходах
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (ext === '.woff2') {
            res.setHeader('Cache-Control', 'public, max-age=2592000'); // шрифти змінюються вкрай рідко - 30 днів
        } else if (ext === '.xml' || ext === '.txt' || ext === '.webmanifest') {
            res.setHeader('Cache-Control', 'public, max-age=3600'); // sitemap/robots/manifest оновлюються
        } else {
            res.setHeader('Cache-Control', 'public, max-age=86400'); // картинки/іконки (не версіонуються)
        }
    }
}));

// ==========================================
// КОНФІГ — усі секрети беруться з .env (див. .env.example)
const API_BASE_URL = 'https://api.contrabus.ua/v1';
const API_LOGIN = process.env.API_LOGIN || '';
const API_PASSWORD = process.env.API_PASSWORD || '';

// Ключ доступу до панелі менеджера
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';

// Telegram-сповіщення та кнопки керування заявками
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

// Cloudflare Turnstile (антибот на формі броні). Поки секрет не задано - верифікація
// пропускається (сайт працює як раніше); site key у розмітці - плейсхолдер до появи ключів.
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';

// Публічна адреса сайту (для посилання на панель у Telegram).
// Локально — IP машини; після викладки на домен задай PUBLIC_BASE_URL у .env.
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `http://${getLanIp()}:${PORT}`;

// Статуси українською (для Telegram, CSV тощо)
const STATUS_UA = { new: 'Новий', in_progress: 'В роботі', done: 'Опрацьовано', cancelled: 'Відмова' };
// Статуси скасованих бронювань Contrabus — не рахуємо у статистиці продажів
const CANCELLED_BOOKING = new Set(['agent_cancel', 'carrier_cancel']);

// --- Автобронювання (Фаза 2а) ---
// Вимкнено за замовчуванням: без BOOKING_ENABLED=1 сайт працює як раніше (лише заявки менеджеру).
const BOOKING_ENABLED = process.env.BOOKING_ENABLED === '1';
// Більше пасажирів за раз — лише через менеджера (захист від помилкових масових броней)
const BOOKING_MAX_PAX = Math.max(1, parseInt(process.env.BOOKING_MAX_PAX, 10) || 5);
// Тестовий режим: уся логіка працює, але create_booking НЕ викликається (фейкові квитки)
const BOOKING_DRY_RUN = process.env.BOOKING_DRY_RUN === '1';

const IS_PROD = process.env.NODE_ENV === 'production';

// Повідомлення про помилки, що доходять до КЛІЄНТА (пасажира). Мова - з ?lang=en,
// будь-яке інше значення або його відсутність означає українську (нічого не змінює для
// існуючого українського трафіку). Повідомлення для менеджера/логів/Telegram сюди НЕ входять -
// їх пасажир не бачить, перекладати не треба.
// Значення можуть бути рядком або функцією (для повідомлень з підставленими даними).
const ERR = {
    internalServerError: { uk: 'Внутрішня помилка сервера', en: 'Internal server error' },
    tooManyRequests: { uk: 'Забагато запитів. Зачекайте хвилину.', en: 'Too many requests. Please wait a minute.' },
    searchMissingParams: { uk: 'Потрібні from_id, to_id та date', en: 'from_id, to_id and date are required' },
    serviceOverloaded: { uk: 'Сервіс тимчасово перевантажений, спробуйте за хвилину', en: 'Service is temporarily overloaded, please try again in a minute' },
    suggestMissingParams: { uk: 'Потрібні from_id, to_id, date', en: 'from_id, to_id, date are required' },
    tooManyPassengers: { uk: max => `Забагато пасажирів (максимум ${max})`, en: max => `Too many passengers (maximum ${max})` },
    noPassengers: { uk: 'Додайте хоча б одного пасажира', en: 'Add at least one passenger' },
    passengerNameRequired: { uk: i => `Вкажіть ім'я та прізвище пасажира №${i}`, en: i => `Enter the first and last name of passenger #${i}` },
    passengerPhoneInvalid: { uk: i => `Перевірте телефон пасажира №${i}`, en: i => `Check the phone number of passenger #${i}` },
    passengerPhoneUnknownCountry: {
        uk: i => `Не вдалося визначити країну за номером пасажира №${i}. Почніть із коду країни, напр. +380 або +48.`,
        en: i => `Could not detect the country from the phone number of passenger #${i}. Start with a country code, e.g. +380 or +48.`
    },
    passengerPhoneLength: {
        uk: (i, cc, exp, got) => `У номері пасажира №${i} після коду +${cc} має бути ${exp} цифр, а введено ${got}.`,
        en: (i, cc, exp, got) => `The phone number of passenger #${i} must have ${exp} digits after the +${cc} country code, but ${got} were entered.`
    },
    messengerPhoneInvalid: {
        uk: i => `Перевірте номер Telegram / Viber пасажира №${i}.`,
        en: i => `Check the Telegram / Viber number of passenger #${i}.`
    },
    tooManyOrders: { uk: 'Забагато заявок. Спробуйте трохи пізніше або зателефонуйте нам.', en: 'Too many requests. Please try again later or call us.' },
    tooManyRequestsShort: { uk: 'Забагато запитів', en: 'Too many requests' },
    bookingNotFound: { uk: 'Бронь не знайдено', en: 'Booking not found' },
    ticketNotFound: { uk: 'Квиток не знайдено', en: 'Ticket not found' },
    requestTooLarge: { uk: 'Завеликий запит', en: 'Request too large' },
    invalidRequestFormat: { uk: 'Некоректний формат запиту', en: 'Invalid request format' }
};
// Навмисно без захисту від відсутнього ключа: ключ приходить із сусіднього рядка цього ж
// файлу, а не ззовні. Одруківка мусить впасти одразу, а не віддати клієнту undefined.
const errText = (req, key, ...args) => {
    const v = ERR[key][req.query.lang === 'en' ? 'en' : 'uk'];
    return typeof v === 'function' ? v(...args) : v;
};
// Те саме повідомлення, але завжди українською - для логів і будь-чого, що читає
// оператор. Мова службових записів не залежить від мови сайту, якою скористався пасажир.
const errUk = (key, ...args) => {
    const v = ERR[key].uk;
    return typeof v === 'function' ? v(...args) : v;
};

// Єдина обробка 500: деталі — лише в лог сервера; клієнту в проді — загальний текст
// (щоб не світити стек/внутрішні повідомлення). Локально віддаємо реальну помилку — зручніше дебажити.
function serverError(req, res, err, tag = 'API') {
    console.error(`[${tag}]`, err?.message || err);
    alertAdmin('5xx: ' + tag, err?.message || err);
    return res.status(500).json({ error: IS_PROD ? errText(req, 'internalServerError') : (err?.message || 'error') });
}
// ==========================================

let authToken = null;
let tokenExpiry = null;
let tokenPromise = null; // дедуплікація: паралельні запити чекають ОДИН логін, а не роблять кожен свій

// Функція отримання/оновлення токену (кешується на 50 хвилин)
function getToken() {
    if (authToken && tokenExpiry && Date.now() < tokenExpiry) {
        return Promise.resolve(authToken);
    }
    if (tokenPromise) return tokenPromise;

    tokenPromise = (async () => {
        console.log('[Auth] Отримуємо новий токен...');
        try {
            const res = await fetch(`${API_BASE_URL}/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ login: API_LOGIN, password: API_PASSWORD })
            });

            if (!res.ok) {
                const text = await res.text();
                throw new Error(`Авторизація не вдалась (${res.status}): ${text}`);
            }

            const data = await res.json();
            authToken = data.token;
            tokenExpiry = Date.now() + 50 * 60 * 1000; // 50 хвилин
            console.log('[Auth] Токен отримано успішно');
            return authToken;
        } catch (e) {
            alertAdmin('Логін contrabus', e.message);
            throw e; // не ковтаємо - виклик, що чекав токен, теж має впасти
        }
    })().finally(() => { tokenPromise = null; });
    return tokenPromise;
}

// ==========================================
// Ліміти частоти запитів за IP — захист агентського акаунта contrabus
// від вичерпання квоти та сервера від зловживань
// ==========================================
function makeRateLimiter(windowMs, max) {
    const hits = new Map(); // ip -> [мітки часу]
    return ip => {
        const now = Date.now();
        // Запобіжник памʼяті: прибираємо лише ПРОТУХЛІ записи (раніше clear() обнуляв
        // ліміти всім одразу - вузьке вікно для сплеску запитів)
        if (hits.size > 10000) {
            for (const [k, a] of hits) {
                const fresh = a.filter(t => now - t < windowMs);
                if (fresh.length) hits.set(k, fresh); else hits.delete(k);
            }
        }
        const arr = (hits.get(ip) || []).filter(t => now - t < windowMs);
        if (arr.length >= max) { hits.set(ip, arr); return true; }
        arr.push(now);
        hits.set(ip, arr);
        return false;
    };
}
const searchLimited    = makeRateLimiter(60 * 1000, 30);     // пошук: 30/хв
const suggestLimited   = makeRateLimiter(60 * 1000, 6);      // підказки (важкі): 6/хв
const discountsLimited = makeRateLimiter(60 * 1000, 30);     // знижки: 30/хв
const orderLimited     = makeRateLimiter(10 * 60 * 1000, 5); // заявки: 5 за 10 хв
const citiesLimited    = makeRateLimiter(60 * 1000, 20);     // список міст (важкий JSON): 20/хв
const visitLimited     = makeRateLimiter(60 * 1000, 10);     // лічильник візитів (пише в БД): 10/хв
const cliErrLimited    = makeRateLimiter(60 * 1000, 5);      // звіти про JS-збої: 5/хв
const bookingPageLimited = makeRateLimiter(60 * 1000, 30);   // публічна сторінка броні: 30/хв

// Глобальний стеля на вихідні запити до contrabus: боти не мають вибити квоту.
// Ковзне вікно 1 хв; при перевищенні - circuit open на 60с (деградуємо, не б'ємо API).
const CB_MAX_PER_MIN = +process.env.CB_MAX_PER_MIN || 600;
let _cbWin = { t: 0, n: 0 }, _cbOpenUntil = 0;
function cbAllowed() {
    const now = Date.now();
    if (now < _cbOpenUntil) return false;
    if (now - _cbWin.t > 60000) _cbWin = { t: now, n: 0 };
    if (_cbWin.n >= CB_MAX_PER_MIN) {
        _cbOpenUntil = now + 60000;
        alertAdmin('contrabus rate cap', `>${CB_MAX_PER_MIN} вих. запитів/хв - circuit open на 60с (можлива бот-атака)`);
        return false;
    }
    _cbWin.n++; return true;
}
class CbBusy extends Error { constructor() { super('contrabus busy'); this.code = 'CB_BUSY'; } }
async function cbFetch(url, opts) {
    if (!cbAllowed()) throw new CbBusy();
    return fetch(url, opts);
}

// Стеля автоброней на добу: навіть якщо бот пройде інші бар'єри, масового booking-bombing не буде.
const AUTOBOOK_MAX_PER_DAY = +process.env.AUTOBOOK_MAX_PER_DAY || 50;
let _abDay = '', _abCount = 0;
function autobookAllowed() {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== _abDay) { _abDay = d; _abCount = 0; }
    if (_abCount >= AUTOBOOK_MAX_PER_DAY) { alertAdmin('autobook denně limit', `Досягнуто ${AUTOBOOK_MAX_PER_DAY} автоброней/добу - подальші йдуть як заявки менеджеру`); return false; }
    _abCount++; return true;
}

// GET /api/cities — список міст (через 30-хв кеш getCities, щоб не бити
// contrabus на кожне відкриття сайту)
app.get('/api/cities', async (req, res) => {
    try {
        if (citiesLimited(req.ip || 'unknown')) {
            return res.status(429).json({ error: errText(req, 'tooManyRequests') });
        }
        // Фронту потрібні лише id та name (автокомпліт) — віддаємо мінімум (231КБ → ~вдвічі менше).
        // Повні дані (lat_lon, country_code) лишаються на сервері для /api/suggest.
        // Кеш браузера на 30 хв: повторні заходи не тягнуть список заново.
        res.set('Cache-Control', 'public, max-age=1800');
        res.json((await getCities()).map(c => ({ id: c.id, name: c.name })));
    } catch (err) {
        serverError(req, res, err, 'Cities');
    }
});

// Кеш результатів пошуку (той самий маршрут+дата) на 2 хвилини — згладжує затримки
// повільного API та навантаження від D2C-трафіку (багато людей шукають той самий рейс).
const searchCache = new Map();
const SEARCH_TTL = 2 * 60 * 1000;

// Спільний пошук рейсів з кешем: для /api/search та для перевірки перед автобронюванням
async function searchRoutes(from_id, to_id, date) {
    const cacheKey = `${from_id}|${to_id}|${date}`;
    const hit = searchCache.get(cacheKey);
    if (hit && Date.now() - hit.t < SEARCH_TTL) {
        console.log(`[Search] ${from_id} → ${to_id} на ${date} — з кешу (${hit.data.length})`);
        return hit.data;
    }
    const token = await getToken();
    console.log(`[Search] ${from_id} → ${to_id} на ${date}`);
    const response = await cbFetch(`${API_BASE_URL}/info/search`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_id, to_id, date })
    });
    let routes;
    // 404 = немає рейсів на цей напрямок/дату (не помилка)
    if (response.status === 404) {
        routes = [];
    } else if (!response.ok) {
        throw new Error(`API помилка: ${response.status}`);
    } else {
        const data = await response.json();
        routes = Array.isArray(data) ? data : [];
    }
    console.log(`[Search] Знайдено рейсів: ${routes.length}`);
    if (searchCache.size > 500) searchCache.clear();
    searchCache.set(cacheKey, { data: routes, t: Date.now() });
    return routes;
}

// "Передоплата лише для груп" (label_type='prepayment', у тексті умови є "груп"):
// для пасажирів МЕНШЕ порогу це фактично рейс без передоплати - дозволяємо автобронь.
const isGroupPrepay = rt => rt.label_type === 'prepayment' && /груп/i.test(rt.price_label || '');
// Поріг групи з тексту умови ("...для груп з трьох і більше осіб" → 3).
// Не розпарсили - повертаємо 0 (= автобронь заборонена, діємо консервативно).
function groupThreshold(rt) {
    const s = String(rt.price_label || '').toLowerCase().replace(/['’ʼ]/g, '');
    const m = s.match(/з\s+(двох|трьох|чотирьох|пяти|шести|(\d+))/);
    if (!m) return 0;
    if (m[2]) return parseInt(m[2], 10) || 0;
    return { 'двох': 2, 'трьох': 3, 'чотирьох': 4, 'пяти': 5, 'шести': 6 }[m[1]] || 0;
}

// Рейс доступний для миттєвого бронювання: УВІМКНЕНА автобронь + без передоплати
// (або передоплата лише для груп - тоді кількість пасажирів перевіряється при броні)
const isBookableRoute = rt => BOOKING_ENABLED
    && (!rt.label_type || (isGroupPrepay(rt) && groupThreshold(rt) > 1))
    && (rt.free_seats === undefined || +rt.free_seats > 0);

// POST /api/search — пошук рейсів
app.post('/api/search', async (req, res) => {
    try {
        const { from_id, to_id, date } = req.body;
        if (!from_id || !to_id || !date) {
            return res.status(400).json({ error: errText(req, 'searchMissingParams') });
        }
        if (searchLimited(req.ip || 'unknown')) {
            return res.status(429).json({ error: errText(req, 'tooManyRequests') });
        }

        const routes = await searchRoutes(from_id, to_id, date);
        // from_eu: місто відправлення поза Україною (фронту потрібно для умов на кшталт
        // "pet-only-from-eu" - тварини лише на рейсах З ЄС; country_code фронту не віддаємо)
        const cs = await getCities().catch(() => []);
        const fromCity = cs.find(x => String(x.id) === String(from_id));
        const from_eu = !!fromCity && fromCity.country_code !== 'UA';
        // Позначка bookable — лише підказка для кнопки на фронті;
        // сервер ПЕРЕД бронюванням сам перевіряє рейс ще раз за свіжими даними contrabus
        res.json(routes.map(r => ({ ...r, bookable: isBookableRoute(r), from_eu })));

        // Лог пошуку для аналітики — ПІСЛЯ відповіді, щоб не затримувати клієнта (рахуємо й кеш-хіти).
        // Власні/тестові заходи не рахуємо (за IP або прапором notrack).
        if (!skipStats(req)) try {
            const nm = id => { const c = cs.find(x => String(x.id) === String(id)); return c ? c.name : ''; };
            db.logSearch(nm(from_id), nm(to_id), date, routes.length);
        } catch (e) { /* аналітика не критична */ }
    } catch (err) {
        if (err instanceof CbBusy) {
            return res.status(503).json({ error: errText(req, 'serviceOverloaded') });
        }
        serverError(req, res, err, 'Search');
    }
});

// ==========================================
// ПІДКАЗКИ, коли на дату/напрямок рейсів немає
// ==========================================

// Кеш списку міст (з координатами) — оновлюється раз на 30 хв
let citiesCache = null, citiesCacheTime = 0;
async function getCities() {
    if (citiesCache && Date.now() - citiesCacheTime < 30 * 60 * 1000) return citiesCache;
    const token = await getToken();
    const r = await cbFetch(`${API_BASE_URL}/info/get_cities`, {
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
    });
    if (!r.ok) throw new Error(`get_cities ${r.status}`);
    citiesCache = await r.json();
    citiesCacheTime = Date.now();
    return citiesCache;
}

// Кеш результатів searchCount (щоб не довбати API повторно). TTL 30 хв.
const scCache = new Map();
async function searchCount(token, from, to, date) {
    const key = `${from}|${to}|${date}`;
    const hit = scCache.get(key);
    if (hit && Date.now() - hit.t < 30 * 60 * 1000) return hit.n;
    const r = await cbFetch(`${API_BASE_URL}/info/search`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_id: from, to_id: to, date })
    });
    let n = 0;
    if (r.status === 200) { const d = await r.json(); n = Array.isArray(d) ? d.length : 0; }
    if (scCache.size > 5000) scCache.clear(); // простий запобіжник від розростання
    scCache.set(key, { n, t: Date.now() });
    return n;
}

function addDays(ddmmyyyy, n) {
    const [d, m, y] = ddmmyyyy.split('.').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + n);
    return String(dt.getDate()).padStart(2, '0') + '.' + String(dt.getMonth() + 1).padStart(2, '0') + '.' + dt.getFullYear();
}

function haversineKm(a, b) {
    const R = 6371, toR = x => x * Math.PI / 180;
    const dLat = toR(b[0] - a[0]), dLon = toR(b[1] - a[1]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toR(a[0])) * Math.cos(toR(b[0])) * Math.sin(dLon / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

// POST /api/suggest — коли рейсів немає: найближча дата або найближчі міста.
// Найважчий ендпоінт (десятки запитів до contrabus) — тому жорсткий ліміт + кеш результату.
const suggestCache = new Map();
app.post('/api/suggest', async (req, res) => {
    try {
        const { from_id, to_id, date } = req.body;
        if (!from_id || !to_id || !date) return res.status(400).json({ error: errText(req, 'suggestMissingParams') });

        const sKey = `${from_id}|${to_id}|${date}`;
        const sHit = suggestCache.get(sKey);
        if (sHit && Date.now() - sHit.t < 10 * 60 * 1000) return res.json(sHit.d);

        if (suggestLimited(req.ip || 'unknown')) {
            return res.status(429).json({ error: errText(req, 'tooManyRequests') });
        }
        const sendAndCache = obj => {
            if (suggestCache.size > 500) suggestCache.clear();
            suggestCache.set(sKey, { d: obj, t: Date.now() });
            return res.json(obj);
        };

        const token = await getToken();
        const tStart = Date.now();

        // 1) Найближча дата з рейсами на тому самому напрямку (наступні 14 днів,
        //    чанками по 7 — щойно в чанку є рейс, повертаємо найранішу дату).
        for (let start = 1; start <= 14; start += 7) {
            const batch = [];
            for (let i = start; i < start + 7 && i <= 14; i++) batch.push(addDays(date, i));
            const counts = await Promise.all(batch.map(d => searchCount(token, from_id, to_id, d)));
            const j = counts.findIndex(c => c > 0);
            if (j !== -1) return sendAndCache({ type: 'date', date: batch[j], count: counts[j] });
        }

        // 2) Найближчі міста до пункту призначення, куди є рейси на цю дату.
        //    Перебір з обмеженням за часом (CITY_BUDGET) — щоб не зависнути на повільному API.
        const CITY_BUDGET = 5000, CHUNK = 12;
        const cities = await getCities();
        const target = cities.find(c => String(c.id) === String(to_id));
        if (target && target.lat_lon) {
            const [tlat, tlon] = target.lat_lon.split(',').map(Number);
            const pool = cities
                .filter(c => c.lat_lon && String(c.id) !== String(to_id) && String(c.id) !== String(from_id))
                .map(c => { const [la, lo] = c.lat_lon.split(',').map(Number); return { id: c.id, name: c.name, country_code: c.country_code, distance_km: haversineKm([tlat, tlon], [la, lo]) }; })
                .sort((a, b) => a.distance_km - b.distance_km)
                .slice(0, 100);

            const found = [];
            for (let i = 0; i < pool.length && found.length < 3 && (Date.now() - tStart) < CITY_BUDGET; i += CHUNK) {
                const slice = pool.slice(i, i + CHUNK);
                const counts = await Promise.all(slice.map(c => searchCount(token, from_id, c.id, date)));
                slice.forEach((c, j) => { if (counts[j] > 0) found.push({ ...c, count: counts[j] }); });
            }
            if (found.length) {
                found.sort((a, b) => a.distance_km - b.distance_km);
                return sendAndCache({ type: 'cities', alternatives: found.slice(0, 3) });
            }
        }
        return sendAndCache({ type: 'none' });
    } catch (err) {
        // CbBusy - очікуваний стан під навантаженням (перериває перебір searchCount), не помилка - без логу
        if (!(err instanceof CbBusy)) console.error('[Suggest]', err.message);
        res.json({ type: 'none' }); // підказка необов'язкова — не ламаємо UX (помилки не кешуємо)
    }
});

// ==========================================
// ЗАЯВКИ КЛІЄНТІВ (CRM)
// ==========================================

// --- Telegram: сповіщення + кнопки керування заявкою ---
const TG_API = TELEGRAM_BOT_TOKEN ? `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}` : '';
const STATUS_EMOJI = { new: '🔴', in_progress: '🟡', done: '🟢', cancelled: '⚪' };

async function tg(method, body) {
    if (!TG_API) return null;
    const r = await fetch(`${TG_API}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const j = await r.json();
    if (!j.ok) console.error(`[Telegram] ${method} помилка:`, j.description);
    return j;
}

// Офсайт-бекап: щодня шлемо свіжу копію бази в окремий приватний чат/групу Telegram
// (TELEGRAM_BACKUP_CHAT_ID у .env; без нього — нічого не відбувається).
// Маркер-файл .last-sent на томі захищає від дублів при кожному рестарті/деплої.
const TELEGRAM_BACKUP_CHAT_ID = process.env.TELEGRAM_BACKUP_CHAT_ID || '';
async function sendBackupToTelegram(file) {
    if (!TG_API || !TELEGRAM_BACKUP_CHAT_ID || !file) return;
    const fs = require('fs'), path = require('path');
    const marker = path.join(path.dirname(file), '.last-sent');
    const today = new Date().toISOString().slice(0, 10);
    try {
        if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === today) return; // сьогодні вже надіслано
        const buf = fs.readFileSync(file);
        const fd = new FormData();
        fd.append('chat_id', TELEGRAM_BACKUP_CHAT_ID);
        fd.append('caption', `💾 GoodDayBus - бекап бази ${today} · ${Math.max(1, Math.round(buf.length / 1024))} КБ`);
        fd.append('document', new Blob([buf]), path.basename(file));
        const r = await fetch(`${TG_API}/sendDocument`, { method: 'POST', body: fd });
        const j = await r.json();
        if (!j.ok) throw new Error(j.description || `HTTP ${r.status}`);
        fs.writeFileSync(marker, today);
        console.log('[Backup] Копію надіслано в Telegram');
    } catch (e) {
        console.error('[Backup] Telegram:', e.message); // не критично — локальна копія вже збережена
    }
}

// Екранування для parse_mode=HTML (надійніше за Markdown, бо у даних бувають _ * тощо).
// Лапки теж екрануємо - значення підставляються й у href="..." (Telegram розуміє &quot;).
function escHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Алерти про критичні збої в окремий приватний чат: дізнаємось про проблему раніше за пасажира.
// Якщо TELEGRAM_ALERT_CHAT_ID не задано - падаємо назад на бекап-чат (якщо є); нема жодного - мовчимо.
// Анти-спам: не частіше 1 повідомлення на тег за 10 хв (щоб шторм однакових помилок не завалив чат).
const TELEGRAM_ALERT_CHAT_ID = process.env.TELEGRAM_ALERT_CHAT_ID || TELEGRAM_BACKUP_CHAT_ID;
const _alertLast = new Map();
function alertAdmin(tag, text) {
    try {
        if (!TG_API || !TELEGRAM_ALERT_CHAT_ID) return;
        if (Date.now() - (_alertLast.get(tag) || 0) < 10 * 60 * 1000) return;
        _alertLast.set(tag, Date.now());
        // tg() кидає при мережевій помилці/невалідному JSON у відповіді - .catch(), щоб
        // збій самого алерта не впав у консоль як unhandledRejection.
        tg('sendMessage', {
            chat_id: TELEGRAM_ALERT_CHAT_ID,
            text: `🚨 <b>${escHtml(tag)}</b>\n<code>${escHtml(String(text == null ? '' : text).slice(0, 800))}</code>`,
            parse_mode: 'HTML'
        }).catch(() => {});
    } catch { /* алерт не має валити основний потік */ }
}

// Прибираємо дублювання назви міста на початку адреси станції ("Запоріжжя, Автовокзал…" → "Автовокзал…")
function stripCity(station, city) {
    const s = String(station || '').trim();
    if (city && s.toLowerCase().startsWith(String(city).toLowerCase() + ',')) {
        return s.slice(String(city).length + 1).trim();
    }
    return s;
}

function parsePassengers(order) {
    try { const a = JSON.parse(order.passengers); return Array.isArray(a) ? a : []; } catch { return []; }
}

function orderTickets(order) {
    try { const a = JSON.parse(order.tickets); return Array.isArray(a) ? a : []; } catch { return []; }
}

function seatsWord(n) {
    n = Number(n) || 1;
    if (n % 10 === 1 && n % 100 !== 11) return 'місце';
    if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) return 'місця';
    return 'місць';
}

function orderMessageText(order, footer) {
    const pax = parsePassengers(order);
    const seats = order.seats || pax.length || 1;
    // Базова ціна за місце ("4200 ₴" / "107.53 €") → число + символ валюти
    const basePrice = parseFloat(String(order.route_price || '').replace(/[^\d.,]/g, '').replace(',', '.')) || 0;
    const curSym = String(order.route_price || '').replace(/[\d.,\s]/g, '');
    const r2 = v => Math.round(v * 100) / 100;
    const paxPrice = p => r2(basePrice * (1 - (+p.discount_percent || 0) / 100));
    const hasDisc = basePrice > 0 && pax.some(p => +p.discount_percent > 0);

    const info = [
        order.route_carrier ? `🚍 ${escHtml(order.route_carrier)}` : '',
        `🎫 ${seats} ${seatsWord(seats)}`,
        order.route_price ? `💵 ${escHtml(order.route_price)}` : ''
    ].filter(Boolean).join('  ·  ');

    let t =
        `🚌 <b>Заявка #${order.id}</b>  ·  ${STATUS_EMOJI[order.status] || ''} ${STATUS_UA[order.status] || order.status}\n\n` +
        `📍 <b>${escHtml(order.route_from)} → ${escHtml(order.route_to)}</b>\n` +
        `🗓 ${escHtml(order.route_date)}${order.route_time ? ', ' + escHtml(order.route_time) : ''}\n` +
        info;
    if (order.booked) {
        const tks = orderTickets(order);
        t += `\n\n✅ <b>ЗАБРОНЬОВАНО автоматично</b> - оплата водієві при посадці`;
        if (tks.length) t += '\n' + tks.map((tk, i) => tk.pdf
            ? `🎟 <a href="${escHtml(tk.pdf)}">Квиток ${escHtml(tk.id)}</a>`
            : `🎟 Квиток ${escHtml(tk.id)}`).join('\n');
    }
    if (order.route_from_station) t += `\n\n🚏 <b>Посадка:</b> ${escHtml(stripCity(order.route_from_station, order.route_from))}`;
    if (order.route_to_station) t += `\n🏁 <b>Висадка:</b> ${escHtml(stripCity(order.route_to_station, order.route_to))}`;

    if (pax.length) {
        t += `\n\n👥 <b>Пасажири:</b>\n` +
            pax.map((p, i) => `${i + 1}. ${escHtml(p.name)} ${escHtml(p.surname)} - ${escHtml(p.phone)}` +
                // Мессенджер показуємо лише якщо він справді інший - інакше дубль номера
                (p.messenger && p.messenger !== p.phone ? ` 💬 ${escHtml(p.messenger)}` : '') +
                (p.discount_percent > 0
                    ? ` 🏷 <i>${escHtml(p.discount_label || 'знижка')}</i>${basePrice ? ` → <b>${paxPrice(p)} ${escHtml(curSym)}</b>` : ''}`
                    : '')).join('\n');
        // Обрані клієнтом місця (для менеджера при ручному оформленні; при автоброні -
        // щоб бачити побажання, якщо довелось відкотитись на автоместа)
        const seats = pax.filter(p => p.seat_name).map(p => p.seat_name);
        if (seats.length) t += `\n🪑 <b>Обрані місця:</b> ${escHtml(seats.join(', '))}`;
        // Підсумок зі знижками: разом до/після
        if (hasDisc) {
            const full = r2(basePrice * pax.length);
            const total = r2(pax.reduce((s, p) => s + paxPrice(p), 0));
            t += `\n\n💰 <b>Разом зі знижками: ${total} ${escHtml(curSym)}</b> <s>${full} ${escHtml(curSym)}</s>`;
        }
    } else {
        t += `\n\n👤 ${escHtml(order.client_name)} - ${escHtml(order.client_phone)}`;
        // Окремий мессенджер показуємо лише якщо він справді інший - інакше дубль номера
        if (order.client_messenger && order.client_messenger !== order.client_phone) {
            t += `\n💬 ${escHtml(order.client_messenger)}`;
        }
    }
    if (order.pet) t += `\n\n🐾 <b>Їде з твариною</b> - уточнити розмір і вартість перевезення`;
    if (order.comment) t += `\n\n💬 ${escHtml(order.comment)}`;
    // Звідки прийшла заявка: сторінка оформлення (клікабельно) + сторінка входу на сайт
    // (перша за сесію - саме в ній utm-мітки реклами). Посилання будуємо лише для
    // шляхів від кореня - довільні рядки від клієнта в href не потрапляють.
    if (order.page) {
        const link = String(order.page).startsWith('/')
            ? `<a href="${escHtml('https://gooddaybus.com' + order.page)}">${escHtml(order.page)}</a>`
            : escHtml(order.page);
        t += `\n\n🌐 <b>Сторінка заявки:</b> ${link}`;
        if (order.landing && order.landing !== order.page) t += `\n📣 <b>Вхід на сайт:</b> ${escHtml(order.landing)}`;
    }
    if (order.check_warning) t += `\n\n⚠️ <b>Увага:</b> ${escHtml(order.check_warning)}`;
    if (footer) t += `\n<i>${escHtml(footer)}</i>`;
    t += `\n\n<a href="${PUBLIC_BASE_URL}/admin.html">🔧 Панель менеджера</a>`;
    return t;
}

function orderKeyboard(order) {
    const b = [];
    if (order.status !== 'in_progress' && order.status !== 'done') b.push({ text: '🟡 В роботу', callback_data: `st:in_progress:${order.id}` });
    if (order.status !== 'done') b.push({ text: '🟢 Опрацьовано', callback_data: `st:done:${order.id}` });
    if (order.status !== 'cancelled') b.push({ text: '⚪ Відмова', callback_data: `st:cancelled:${order.id}` });
    const rows = b.length ? [b] : [];
    // Агентський сайт бронювання (менеджер уже залогінений у браузері під своїм акаунтом)
    rows.push([{ text: 'Contrabus', url: 'https://disp.contrabus.ua/?page=booking' }]);
    return { inline_keyboard: rows };
}

// Сповіщення про нову заявку (тихо ігнорується, якщо Telegram не налаштовано)
async function notifyTelegram(order) {
    if (!TG_API || !TELEGRAM_CHAT_ID) return;
    try {
        await tg('sendMessage', {
            chat_id: TELEGRAM_CHAT_ID, text: orderMessageText(order),
            parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: orderKeyboard(order)
        });
    } catch (err) {
        console.error('[Telegram] Не вдалося надіслати сповіщення:', err.message);
    }
    // Якщо заявка заброньована автоматично — прикріплюємо PDF квитків документами
    // (Telegram сам завантажує файл за URL; збій не критичний — посилання вже є в тексті)
    if (order.booked) {
        for (const tk of orderTickets(order)) {
            if (!tk.pdf) continue;
            try {
                await tg('sendDocument', { chat_id: TELEGRAM_CHAT_ID, document: tk.pdf, caption: `🎟 Квиток ${tk.id} · заявка #${order.id}` });
            } catch (e) { console.error('[Telegram] sendDocument:', e.message); }
        }
    }
}

// Обробка натискання кнопок (callback_query)
async function handleCallback(cq) {
    const [action, status, idStr] = (cq.data || '').split(':');
    let toast = '';
    if (action === 'st' && idStr && STATUS_UA[status]) {
        const order = db.updateOrder(Number(idStr), { status });
        if (order) {
            const who = cq.from.first_name + (cq.from.username ? ` (@${cq.from.username})` : '');
            toast = `Статус: ${STATUS_UA[status]}`;
            try {
                await tg('editMessageText', {
                    chat_id: cq.message.chat.id, message_id: cq.message.message_id,
                    text: orderMessageText(order, `${who} → ${STATUS_UA[order.status]}`),
                    parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: orderKeyboard(order)
                });
            } catch (e) { console.error('[Telegram] edit:', e.message); }
        } else toast = 'Заявку не знайдено';
    }
    try { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: toast }); } catch (e) {}
}

// Long-polling: слухаємо натискання кнопок (без вебхука/публічного URL)
let tgOffset = 0;
async function pollTelegram() {
    if (!TG_API) return;
    try {
        const r = await fetch(`${TG_API}/getUpdates?timeout=30&offset=${tgOffset}&allowed_updates=%5B%22callback_query%22%5D`);
        const j = await r.json();
        if (j.ok) for (const u of j.result) { tgOffset = u.update_id + 1; if (u.callback_query) await handleCallback(u.callback_query); }
    } catch (e) { /* мережеві збої ігноруємо, продовжуємо опитування */ }
    setTimeout(pollTelegram, 500);
}
async function initTelegram() {
    if (!TG_API) return;
    try {
        const j = await (await fetch(`${TG_API}/getUpdates?timeout=0&offset=-1`)).json();
        if (j.ok && j.result.length) tgOffset = j.result[j.result.length - 1].update_id + 1; // пропускаємо старі апдейти
    } catch (e) {}
    pollTelegram();
    console.log('   🔘 Telegram-кнопки керування заявками активні');
}

const cap = (v, n) => String(v == null ? '' : v).slice(0, n); // обрізаємо надто довгі рядки
// Для підстановки НЕДОВІРЕНИХ рядків у console.log: прибираємо переноси/керівні символи,
// інакше зловмисник \n-ом у полі підробляє цілі рядки лога (перевірено - працювало)
const logStr = (v, n = 200) => cap(v, n).replace(/[\x00-\x1f\x7f]+/g, ' ');

// Нормалізація й перевірка телефону - у lib/phone.js, спільному з клієнтом. Раніше тут
// була власна копія, яка розійшлася з клієнтською, і яка з польського 501234567 робила
// неіснуючий український +38501234567.
const MAX_PASSENGERS = 30;

// ==========================================
// АВТОБРОНЮВАННЯ (Фаза 2а): рейси без передоплати бронюються одразу, оплата — водієві.
// Багатошаровий захист від бронювання платних рейсів:
//   1. Клієнт лише ПРОСИТЬ бронь. Сервер шукає рейс у СВІЖІЙ відповіді contrabus за точним
//      збігом data_bundle (підписаний JWT — підробити неможливо) і бронює лише якщо
//      label_type порожній (= без передоплати) та місць достатньо.
//   2. skip_checks:false — contrabus сам ще раз перевіряє дублі та чорний список (406 = відмова).
//   3. Будь-який сумнів чи збій → заявка йде звичайним шляхом до менеджера, клієнт не страждає.
// ==========================================

const ticketPdfLink = id => `https://contrabus.ua/partner_download?ticket2=${encodeURIComponent(id)}`;

// Корисне навантаження data_bundle (JWT contrabus) - лише для ІДЕНТИФІКАЦІЇ рейсу.
// contrabus видає новий JWT на кожен пошук, тому точний збіг рядків працює лише поки
// живий наш 2-хвилинний кеш. Якщо клієнт заповнював форму довше - знаходимо той самий
// рейс у свіжій видачі за trip_id/зупинками/датою і бронюємо вже СВІЖИМ бандлом.
// Усі рішення (передоплата, вільні місця) приймаються за свіжими даними contrabus.
function bundlePayload(b) {
    try { return JSON.parse(Buffer.from(String(b).split('.')[1], 'base64url').toString()).data || null; }
    catch { return null; }
}
// Стабільний id рейсу всередині data_bundle. Системи перевізників звуть його по-різному:
// octobus2/contrabus - rideId, likebus - ride_id. У bussystem/prex стабільного id немає
// (їхні route_id/interval_id містять час і змінюються між пошуками) - там звіряємо за
// ознаками, які бачив клієнт (перевізник + час + ціна).
const rideKey = p => {
    if (!p) return null;
    const v = p.rideId != null ? p.rideId : p.ride_id;
    return v == null || v === '' ? null : String(v);
};
const numPrice = s => parseFloat(String(s == null ? '' : s).replace(/[^\d.,]/g, '').replace(',', '.')) || 0;
const normStr = s => String(s || '').trim().toLowerCase();
// Рейс зі свіжої видачі відповідає тому, що клієнт бачив і підтвердив на сайті
const matchesShown = (r, body) =>
    normStr(r.carrier || r.company) === normStr(body.route_carrier) &&
    normStr(r.departure_time || r.time_from) === normStr(body.route_time) &&
    Math.abs(numPrice(r.price) - numPrice(body.route_price)) < 1;

// Чи можна бронювати цей рейс - за свіжими даними contrabus, а не зі слів клієнта
async function verifyBookable(body, paxCount) {
    if (!body.data_bundle) return { ok: false, reason: 'немає data_bundle' };
    if (paxCount > BOOKING_MAX_PAX) return { ok: false, reason: `пасажирів більше ліміту (${BOOKING_MAX_PAX})` };
    if (!body.from_id || !body.to_id || !body.route_date) return { ok: false, reason: 'немає from_id/to_id/дати' };
    let routes;
    try {
        routes = await searchRoutes(body.from_id, body.to_id, body.route_date);
    } catch (e) {
        return { ok: false, reason: 'пошук рейсу недоступний' };
    }
    // Пошук того самого рейсу у свіжій видачі. Точний збіг рядка data_bundle майже НІКОЛИ
    // не спрацьовує: contrabus підписує його JWT-ом із власним iat/exp, тож рядок різний
    // при кожному пошуку. Тому основний шлях - стабільний rideId, а де його немає -
    // ознаки, які клієнт бачив на сайті (перевізник + час + ціна).
    const want = bundlePayload(body.data_bundle);
    const wantKey = rideKey(want);
    let rt = routes.find(r => r.data_bundle === body.data_bundle);
    if (!rt && wantKey) rt = routes.find(r => rideKey(bundlePayload(r.data_bundle)) === wantKey);
    if (!rt) rt = routes.find(r => matchesShown(r, body));
    if (!rt) return { ok: false, reason: 'рейс уже недоступний (немає у свіжій видачі перевізника)' };
    // Контроль підміни: навіть знайдений рейс МУСИТЬ збігатися з обраним клієнтом за
    // ціною/перевізником/часом - інакше забронювали б не те, що людина підтвердила.
    const num = numPrice, norm = normStr;
    const okPrice = !body.route_price || !rt.price || Math.abs(num(rt.price) - num(body.route_price)) < 1;
    const okCarrier = !body.route_carrier || norm(rt.carrier || rt.company) === norm(body.route_carrier);
    const tShown = norm(body.route_time), tFresh = norm(rt.departure_time || rt.time_from);
    const okTime = !tShown || !tFresh || tShown === tFresh;
    if (!okPrice || !okCarrier || !okTime) {
        console.log(`[Booking] ⚠️ свіжий рейс ≠ обраному: ціна ${rt.price}/${body.route_price}, перевізник "${rt.carrier || rt.company}"/"${body.route_carrier}", час ${rt.departure_time || rt.time_from}/${body.route_time}`);
        return { ok: false, reason: 'свіжі дані рейсу не збігаються з обраним (ціна/перевізник/час) - оформіть вручну' };
    }
    if (rt.label_type) {
        // Передоплата лише для груп: бронюємо, поки пасажирів МЕНШЕ порогу перевізника
        if (!isGroupPrepay(rt)) return { ok: false, reason: `рейс потребує передоплати (${rt.label_type})` };
        const thr = groupThreshold(rt);
        if (!thr || paxCount >= thr) {
            return { ok: false, reason: `передоплата для груп від ${thr || '?'} осіб, у заявці ${paxCount}` };
        }
    }
    if (rt.free_seats !== undefined && +rt.free_seats < paxCount) return { ok: false, reason: `вільних місць ${rt.free_seats}, потрібно ${paxCount}` };
    return { ok: true, route: rt };
}

// Створення брони в contrabus → { ok, tickets:[{id,pdf}] } або { ok:false, reason }
// skipChecks=true - для легітимних "дублів" (зворотний рейс, мама+дитина на 1 номер),
// які ми вже самі визнали безпечними; інакше contrabus відбив би їх повторною перевіркою.
async function createBooking(data_bundle, passengers, skipChecks = false) {
    if (BOOKING_DRY_RUN) {
        console.log(`[Booking] DRY RUN — бронь НЕ створюється, фейкові квитки${skipChecks ? ' (skip_checks)' : ''}`);
        return { ok: true, tickets: passengers.map((p, i) => ({ id: `DRYRUN-${i + 1}`, pdf: '' })) };
    }
    const token = await getToken();
    const r = await fetch(`${API_BASE_URL}/bookings/create_booking`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            data_bundle,
            skip_checks: skipChecks, // false - contrabus перевіряє дублі/чорний список; true - для вже схвалених дублів
            // Повний набір полів зі схеми create_booking - як у реальних бронях диспетчера
            // (відсутність будь-якого ключа дає 400 "missing some required fields")
            passengers_data: passengers.map(p => ({
                name: p.name, surname: p.surname, phone: p.phone,
                // viber у диспетчера = телефон, якщо пасажир не вказав окремий мессенджер
                viber: p.messenger || p.phone,
                email: '',
                comments: 'Онлайн-бронь із сайту gooddaybus.com',  // видно диспетчеру - відрізнити від ручних
                ticket_type: +p.ticket_type || 0,   // id знижки з get_route_discounts (0 = повний квиток)
                discount: 0,
                prepayment: 0,
                seat: +p.seat || 0,                 // id обраного місця з get_free_seats; 0 = автоматично
                booking_type: 'free'                // резерв без оплати - як бронює диспетчер (оплата водієві)
            }))
        })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.success) {
        // Повний відгук у лог - щоб діагностувати відмови на кшталт 406 "Unable to create
        // order on remote server" (збій на боці системи перевізника, а не наш)
        console.log(`[Booking] create_booking відхилено (${r.status}): ${logStr(JSON.stringify(j), 500)}`);
        return { ok: false, reason: `contrabus ${r.status}: ${cap(j.message || j.error || 'невідома помилка', 200)}` };
    }
    const ids = Array.isArray(j.ticket_ids) ? j.ticket_ids : [];
    if (!ids.length) return { ok: false, reason: 'create_booking не повернув ticket_ids' };
    console.log(`[Booking] ✅ Створено бронь: квитки ${ids.join(', ')}`);
    // PDF-посилання: пробуємо точне з get_ticket_info, інакше будуємо за відомим шаблоном
    const tickets = [];
    for (const id of ids) {
        let pdf = ticketPdfLink(id);
        try {
            const ti = await (await fetch(`${API_BASE_URL}/bookings/get_ticket_info`, {
                method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ ticket_id: id })
            })).json();
            const info = Array.isArray(ti) ? ti[0] : ti;
            if (info && info.link_to_pdf) pdf = info.link_to_pdf;
        } catch (e) { /* лишаємо шаблонне посилання */ }
        tickets.push({ id, pdf });
    }
    return { ok: true, tickets };
}

// --- Розумна обробка "дублів" ---
// contrabus попереджає "already have a booking +-7 days" і для законних випадків
// (зворотний рейс, мама+дитина на 1 номер). Розрізняємо це від чорного списку.
const DUP_RE = /already have a booking|вже.*бронюванн/i;
const digitsOf = s => (String(s || '').match(/\d/g) || []).join('');
const cityNorm = s => String(s || '').trim().toLowerCase();

// Чи має хтось із цих телефонів УЖЕ бронь на ТОЙ САМИЙ напрямок (from→to) найближчим часом.
// Так → це справжній повтор того ж маршруту (не бронюємо авто, менеджеру).
// Ні → дубль через інший рейс/зворотний - бронювати можна. Помилка запиту → вважаємо, що має (безпечно).
async function hasSameRouteBooking(phones, from, to) {
    try {
        const token = await getToken();
        const now = new Date();
        const fmt = dt => `${String(dt.getDate()).padStart(2, '0')}.${String(dt.getMonth() + 1).padStart(2, '0')}.${dt.getFullYear()}`;
        const back = new Date(now); back.setDate(back.getDate() - 12); // вікно дубля contrabus ~±7 днів за датою броні
        const fwd = new Date(now); fwd.setDate(fwd.getDate() + 1);
        const r = await fetch(`${API_BASE_URL}/bookings/get_booking_report`, {
            method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ start_date: fmt(back), final_date: fmt(fwd), report_type: 'general', date_type: 'booking' })
        });
        if (!r.ok) return true; // не змогли перевірити - діємо консервативно (менеджеру)
        const j = await r.json();
        const all = Array.isArray(j.bookings) ? j.bookings : [];
        const pset = new Set(phones.map(digitsOf));
        const f = cityNorm(from), t = cityNorm(to);
        return all.some(b => !CANCELLED_BOOKING.has(String(b.status)) && pset.has(digitsOf(b.phone)) && cityNorm(b.from) === f && cityNorm(b.to) === t);
    } catch (e) { return true; } // консервативно
}

// POST /api/order — клієнт залишає заявку зі списком пасажирів (публічний)
app.post('/api/order', async (req, res) => {
    try {
        const { passengers, hp } = req.body;

        // 1) Honeypot: приховане поле, яке заповнюють боти. Раніше такі заявки мовчки
        //    відкидались - але автозаповнення браузера зрідка заповнює його і в реальних
        //    людей, і клієнт губився безслідно. Тепер заявка СТВОРЮЄТЬСЯ з позначкою
        //    менеджеру (без автоброні - щоб бот не міг сам створити бронь у contrabus).
        //    Шум від ботів обмежують rate-limit (5 за 10 хв) і валідація полів нижче.
        const hpFlag = !!hp;
        if (hpFlag) console.log('[Order] ⚠️ Honeypot заповнено - заявку створюємо з позначкою, без автоброні');

        // 2) Готуємо й перевіряємо список пасажирів (з обмеженням довжин і кількості — захист від сміття/DoS)
        // Кожна відмова логуються з деталями: "тиха" відмова без сліду в логах уже коштувала
        // нам клієнта, який не зміг оформити заявку (див. reject400 нижче).
        // Приймає КЛЮЧ, а не готовий текст: клієнту йде повідомлення його мовою, а в лог -
        // завжди українське. Лог читає україномовний оператор, і мова цього рядка не
        // повинна залежати від того, якою версією сайту скористався пасажир.
        const reject400 = (key, ...args) => {
            const p0 = Array.isArray(passengers) && passengers[0] ? passengers[0] : {};
            console.log(`[Order] ✋ Відхилено (400): ${errUk(key, ...args)} · перший пасажир: "${logStr(p0.name, 40)} ${logStr(p0.surname, 40)}", тел "${logStr(p0.phone, 24)}" · ${logStr(req.body.route_from, 40)} → ${logStr(req.body.route_to, 40)} ${logStr(req.body.route_date, 16)}`);
            return res.status(400).json({ error: errText(req, key, ...args) });
        };
        if (Array.isArray(passengers) && passengers.length > MAX_PASSENGERS) {
            return reject400('tooManyPassengers', MAX_PASSENGERS);
        }
        const list = (Array.isArray(passengers) ? passengers : [])
            .slice(0, MAX_PASSENGERS)
            .map(p => ({
                name: cap(String(p.name || '').trim(), 80), surname: cap(String(p.surname || '').trim(), 80),
                phone: cap(String(p.phone || '').trim(), 32),         // нормалізуються нижче,
                messenger: cap(String(p.messenger || '').trim(), 32), // після перевірки
                ticket_type: cap(p.ticket_type || '', 40), discount_label: cap(String(p.discount_label || '').trim(), 80), discount_percent: +p.discount_percent || 0,
                // Обране місце (id для create_booking + номер для людей); 0 = автоматично
                seat: Math.max(0, parseInt(p.seat, 10) || 0), seat_name: cap(String(p.seat_name || '').trim(), 8)
            }))
            .filter(p => p.name || p.surname || p.phone);

        if (!list.length) {
            return reject400('noPassengers');
        }
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            if (p.name.length < 1 || p.surname.length < 1) {
                return reject400('passengerNameRequired', i + 1);
            }
            const r = parsePhone(p.phone);
            if (!r.ok) {
                if (r.reason === 'length') {
                    return reject400('passengerPhoneLength', i + 1, r.cc, r.expected.join(' або '), r.got);
                }
                if (r.reason === 'unknownCountry') {
                    return reject400('passengerPhoneUnknownCountry', i + 1);
                }
                return reject400('passengerPhoneInvalid', i + 1);
            }
            p.phone = r.e164; // далі всюди йде лише E.164

            // Мессенджер необовʼязковий: порожнє поле валідне, заповнене - перевіряємо
            if (p.messenger) {
                const mg = parsePhone(p.messenger);
                if (!mg.ok) return reject400('messengerPhoneInvalid', i + 1);
                p.messenger = mg.e164;
            }
        }
        // Основний контакт заявки - перший пасажир, як і client_name/client_phone
        const client_messenger = list[0].messenger || '';

        // 3) Обмеження частоти за IP
        const ip = req.ip || req.connection?.remoteAddress || 'unknown';
        if (orderLimited(ip)) {
            console.log(`[Order] Перевищено ліміт заявок з IP ${ip}`);
            return res.status(429).json({ error: errText(req, 'tooManyOrders') });
        }

        // 4) Перший пасажир — основний контакт заявки
        const client_name = `${list[0].name} ${list[0].surname}`.trim();
        const client_phone = list[0].phone;

        // 5) Якщо просять автобронь - СПОЧАТКУ звіряємо рейс зі свіжою видачею contrabus:
        //    це дає і дозвіл на бронь, і свіжий data_bundle (клієнтський живе ~6 годин
        //    і перестає збігатися після перевипуску кешу пошуку).
        // З твариною автобронь неможлива (ціна за тварину залежить від перевізника) - лише менеджер.
        // З honeypot-позначкою теж не бронюємо автоматично - лише через менеджера.
        let wantBook = !!(req.body.book && BOOKING_ENABLED) && !req.body.pet && !hpFlag;
        // Денний ліміт автоброней (запобіжник booking-bombing): якщо стеля вичерпана - НЕ
        // намагаємось бронювати (і не гаємо зайвий виклик contrabus на verifyBookable), заявка
        // йде тим самим шляхом, що і при вимкненій автоброні (BOOKING_ENABLED=0), лише з поясненням у check_warning.
        const autobookCapped = wantBook && !autobookAllowed();
        if (autobookCapped) wantBook = false;

        // 5б) Cloudflare Turnstile: перевіряємо ТІЛЬКИ намір автоброні (реальна бронь у
        //    перевізника) - звичайна заявка менеджеру Turnstile не потребує. Якщо секрет
        //    не задано - код "спить" (як і раніше). Провал перевірки чи мережевий збій до
        //    Cloudflare НЕ відхиляє клієнта - лише знижує запит до звичайної заявки менеджеру
        //    (з рештою анти-бот шарів - honeypot, rate-limit, денний ліміт автоброней).
        let turnstileFailed = false;
        if (wantBook && TURNSTILE_SECRET) {
            try {
                const tv = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        secret: TURNSTILE_SECRET,
                        response: String(req.body.ts || ''),
                        remoteip: req.ip || ''
                    })
                });
                const tj = await tv.json();
                if (!tj.success) {
                    console.log(`[Order] ✋ Turnstile-перевірка не пройшла - автобронь знижено до заявки менеджеру: ${logStr(JSON.stringify(tj['error-codes'] || []))}`);
                    turnstileFailed = true;
                }
            } catch (e) {
                // Мережа до Cloudflare недоступна - не блокуємо клієнта, лише знижуємо автобронь до звичайної заявки.
                console.error('[Order] Turnstile siteverify - мережева помилка, автобронь знижено до заявки менеджеру:', e?.message || e);
                turnstileFailed = true;
            }
            if (turnstileFailed) wantBook = false;
        }

        let verdict = null;
        if (wantBook) verdict = await verifyBookable(req.body, list.length);

        // 6) Перевірка телефонів на чорний список / дублі (ДО створення - щоб зберегти позначку).
        //    Заявку НЕ блокуємо: вона приходить, але з позначкою. Для автоброні беремо свіжий бандл.
        let check_warning = hpFlag ? 'Спрацював анти-бот (honeypot) - можливо, автозаповнення браузера. Звʼяжіться з клієнтом і оформіть вручну.'
            : autobookCapped ? 'Досягнуто денний ліміт автоброней - заявка передана менеджеру для ручної обробки.'
            : turnstileFailed ? 'Автобронювання не виконано (не пройдено перевірку) - заявку передано менеджеру.' : '';
        const checkBundle = (verdict && verdict.ok) ? verdict.route.data_bundle : req.body.data_bundle;
        if (checkBundle) {
            try {
                const token = await getToken();
                const r = await fetch(`${API_BASE_URL}/bookings/booking_allow_check`, {
                    method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data_bundle: checkBundle, phones: list.map(p => p.phone) })
                });
                const j = await r.json();
                if (j && j.message && !/no possible|not found|немає/i.test(j.message)) {
                    check_warning = (check_warning ? check_warning + ' · ' : '') + j.message;
                    console.log(`[Order] ⚠️ allow_check: ${logStr(j.message)}`);
                }
            } catch (e) { /* перевірка не критична */ }
        }

        // 7) Автобронювання (Фаза 2а). Будь-яка відмова - НЕ помилка: заявка просто
        //    зберігається звичайною, менеджер бачить причину в check_warning,
        //    а клієнт отримує стандартне "менеджер зв'яжеться" (причину не розкриваємо).
        let booked = false, tickets = [], seat_note = '';
        let bookFail = null; // деталі провалу автоброні - для алерта адміну (шлемо ПІСЛЯ створення заявки, коли є order.id)
        if (wantBook) {
            // Кілька пасажирів з одним номером (мама+дитина) - законно; contrabus може
            // вважати дублем, тож бронюємо з skip_checks, щоб і він не відбив.
            const repeatedPhone = new Set(list.map(p => digitsOf(p.phone))).size < list.length;
            const doBook = async (skip) => {
                let b = await createBooking(verdict.route.data_bundle, list, skip).catch(e => ({ ok: false, reason: cap(e.message, 200) }));
                // Обрані місця могли зайняти, поки клієнт заповнював форму: повторюємо
                // з автоматичними місцями (краще бронь без бажаного місця, ніж без броні)
                const wantedSeats = list.filter(p => +p.seat > 0).map(p => p.seat_name || p.seat);
                if (!b.ok && wantedSeats.length) {
                    console.log(`[Booking] Відмова з обраними місцями (${wantedSeats.join(', ')}) - повтор з автоместами`);
                    const autoList = list.map(p => ({ ...p, seat: 0 }));
                    b = await createBooking(verdict.route.data_bundle, autoList, skip).catch(e => ({ ok: false, reason: cap(e.message, 200) }));
                    if (b.ok) {
                        seat_note = 'Обрані місця виявились недоступні - місця призначено автоматично.';
                        check_warning = `⚠️ Клієнт обирав місця (${wantedSeats.join(', ')}), але вони вже зайняті - бронь пройшла з автоматичними місцями. За можливості пересадіть.`;
                    }
                }
                if (b.ok) { booked = true; tickets = b.tickets; if (!seat_note) check_warning = ''; }
                else {
                    check_warning = `Автобронь не вдалася: ${b.reason}. Обробіть вручну.`;
                    // Логуємо ще й перевізника/рейс - щоб побачити, чи 406 повторюється саме
                    // в одного перевізника (тоді збій на його боці, а не наш)
                    const rt = verdict.route || {};
                    console.log(`[Booking] Збій автоброні: ${b.reason} · перевізник "${logStr(rt.carrier || rt.company)}" · ${logStr(req.body.route_from)}→${logStr(req.body.route_to)} ${logStr(req.body.route_date)} ${logStr(req.body.route_time)}`);
                    bookFail = `${rt.carrier || rt.company || '?'}: ${b.reason}`;
                }
            };
            if (!verdict.ok) {
                check_warning = (check_warning ? check_warning + ' · ' : '') + `Автобронь недоступна: ${verdict.reason}. Обробіть вручну.`;
                console.log(`[Booking] Відмова у автоброні: ${verdict.reason}`);
            } else if (check_warning && !DUP_RE.test(check_warning)) {
                // Чорний список / незнайоме попередження - лише менеджер
                check_warning += ' · Автобронь пропущено через це попередження';
                console.log('[Booking] Попередження не схоже на дубль - менеджеру');
            } else if (check_warning && DUP_RE.test(check_warning)) {
                // Дубль: бронюємо В БУДЬ-ЯКОМУ разі (політика: краще забронювати і, якщо це справді
                // помилковий повтор, вручну скасувати в Contrabus - ніж відмовити реальному клієнту,
                // який їде тим самим напрямком ще раз). skip_checks, інакше contrabus відіб'є.
                const sameRoute = await hasSameRouteBooking(list.map(p => p.phone), req.body.route_from, req.body.route_to);
                console.log(sameRoute
                    ? '[Booking] Дубль того самого маршруту - бронюємо, менеджеру позначка звірити'
                    : '[Booking] Дубль іншого маршруту/зворотний - бронюємо (skip_checks)');
                await doBook(true);
                if (booked && sameRoute) {
                    check_warning = '⚠️ Можливий ПОВТОР тієї самої броні (той самий напрямок нещодавно вже бронювався цим телефоном). Звірте із попередніми замовленнями - якщо це помилковий дубль, скасуйте зайву бронь у Contrabus.'
                        + (check_warning ? ' · ' + check_warning : '');
                }
            } else {
                // Без попереджень: якщо в заявці однаковий номер у кількох - skip_checks
                await doBook(repeatedPhone);
            }
        }

        const bookToken = crypto.randomBytes(16).toString('hex'); // 32 hex - не підбирається перебором
        const order = db.createOrder({
            ...req.body,
            comment: cap(req.body.comment, 1000),
            route_from: cap(req.body.route_from, 200), route_to: cap(req.body.route_to, 200),
            route_from_station: cap(req.body.route_from_station, 200), route_to_station: cap(req.body.route_to_station, 200),
            route_date: cap(req.body.route_date, 40), route_time: cap(req.body.route_time, 40),
            route_price: cap(req.body.route_price, 40), route_carrier: cap(req.body.route_carrier, 120),
            page: cap(req.body.page, 300), landing: cap(req.body.landing, 300),
            // client_messenger - ПЕРЕВІРЕНЕ значення; мусить стояти після ...req.body,
            // інакше в базу поїде сирий рядок із браузера в обхід parsePhone
            passengers: list, client_name, client_phone, client_messenger, check_warning, booked, tickets,
            pet: !!req.body.pet, token: bookToken
        });
        console.log(`[Order] Нова заявка #${order.id} — ${logStr(client_name, 80)}, ${logStr(client_phone, 24)}, пасажирів: ${list.length}`
            + ` · ${logStr(req.body.route_from, 40)} → ${logStr(req.body.route_to, 40)} ${logStr(req.body.route_date, 16)} ${logStr(req.body.route_time, 8)}`
            + ` · ${logStr(req.body.route_carrier, 60)} · ${logStr(req.body.route_price, 20)}${booked ? ' · ЗАБРОНЬОВАНО' : ''}`);

        // смоук-тести: заявку створюємо, але менеджерів не турбуємо
        if (order.route_carrier !== 'SMOKE-TEST') notifyTelegram(order); // не чекаємо — відправляється у фоні
        if (bookFail) alertAdmin('Автобронь не вдалася', `#${order.id} ${bookFail}`);
        res.status(201).json({ ok: true, id: order.id, booked, tickets: booked ? tickets : undefined, seat_note: seat_note || undefined, token: bookToken });
    } catch (err) {
        serverError(req, res, err, 'Order');
    }
});

// POST /api/visit — лічильник відвідувань (публічний, без даних користувача).
// Ліміт за IP: без нього скриптом можна за ніч роздути лічильник і зіпсувати статистику.
app.post('/api/visit', (req, res) => {
    if (!visitLimited(req.ip || 'unknown') && !skipStats(req)) { try { db.logVisit(); } catch (e) {} }
    res.status(204).end();
});

// POST /api/client-error — звіт про JS-збій у браузері клієнта (тільки в лог сервера).
// Без цього помилка на боці клієнта - невидима зона: людина "не може забронювати",
// а в логах порожньо. Нічого не зберігаємо в БД, лише console.log під rate-limit.
app.post('/api/client-error', (req, res) => {
    if (!cliErrLimited(req.ip || 'unknown')) {
        const b = req.body || {};
        console.log(`[ClientError] ${logStr(b.msg, 300)} @ ${logStr(b.src)}:${+b.line || 0} · сторінка ${logStr(b.page, 100)} · ${logStr(b.ua, 140)}`);
    }
    res.status(204).end();
});

// GET /api/health — здоров'я для зовнішнього монітора (UptimeRobot тощо): дешево, без звернень до contrabus
app.get('/api/health', (req, res) => {
    const dbOk = db.ping();
    res.status(dbOk ? 200 : 500).json({ ok: dbOk, db: dbOk, up: Math.round(process.uptime()) });
});

// POST /api/discounts — знижки конкретного рейсу (за data_bundle з пошуку). Кеш 6 год.
const discCache = new Map();
app.post('/api/discounts', async (req, res) => {
    try {
        const { data_bundle } = req.body;
        if (!data_bundle) return res.json([]);
        // Ключ - хеш ПОВНОГО bundle. Перші 60 символів у всіх рейсів однакові (JWT-заголовок
        // + iat-мітка часу), тож старий ключ .slice(0,60) збивав кеш ВСІХ рейсів в один запис:
        // клієнти бачили знижки чужого рейсу або "немає знижок" (реальний випадок - заявка #31).
        const key = crypto.createHash('md5').update(String(data_bundle)).digest('hex');
        const hit = discCache.get(key);
        if (hit && Date.now() - hit.t < 6 * 60 * 60 * 1000) return res.json(hit.d);
        if (discountsLimited(req.ip || 'unknown')) return res.json([]); // ліміт — тихо без знижок
        const token = await getToken();
        const r = await cbFetch(`${API_BASE_URL}/info/get_route_discounts`, {
            method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ data_bundle })
        });
        const j = await r.json();
        const d = Array.isArray(j) ? j : [];
        if (discCache.size > 500) discCache.clear();
        discCache.set(key, { d, t: Date.now() });
        res.json(d);
    } catch (e) { res.json([]); }
});

// POST /api/seats — схема салону та вільні місця рейсу (get_free_seats за data_bundle).
// Кеш дуже короткий (20 с): місця займаються в реальному часі, застаріла схема шкідлива.
// Перед бронню contrabus однаково перевіряє місце ще раз - схема лише для вибору.
const seatsCache = new Map();
app.post('/api/seats', async (req, res) => {
    try {
        const { data_bundle } = req.body;
        const empty = { select_possible: false, scheme: null };
        if (!data_bundle) return res.json(empty);
        const key = crypto.createHash('md5').update(String(data_bundle)).digest('hex');
        const hit = seatsCache.get(key);
        if (hit && Date.now() - hit.t < 20 * 1000) return res.json(hit.d);
        if (discountsLimited(req.ip || 'unknown')) return res.json(empty); // спільний ліміт зі знижками: 30/хв
        const token = await getToken();
        const r = await cbFetch(`${API_BASE_URL}/info/get_free_seats`, {
            method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ data_bundle })
        });
        const j = await r.json().catch(() => ({}));
        const d = (j && j.success && j.select_possible && Array.isArray(j.seat_scheme))
            ? { select_possible: true, scheme: j.seat_scheme }
            : empty;
        if (seatsCache.size > 300) seatsCache.clear();
        seatsCache.set(key, { d, t: Date.now() });
        res.json(d);
    } catch (e) { res.json({ select_possible: false, scheme: null }); }
});

// GET /api/booking/:token — публічна сторінка броні: віддаємо все, що треба пасажиру,
// без прямих pdf-лінків (телефони пасажирів віддаємо - рішення власника).
app.get('/api/booking/:token', (req, res) => {
    if (bookingPageLimited(req.ip || 'unknown')) return res.status(429).json({ error: errText(req, 'tooManyRequestsShort') });
    const t = String(req.params.token || '');
    if (!/^[a-f0-9]{32}$/.test(t)) return res.status(404).json({ error: errText(req, 'bookingNotFound') });
    const o = db.getOrderByToken(t);
    if (!o) return res.status(404).json({ error: errText(req, 'bookingNotFound') });
    let passengers = [];
    try { passengers = (JSON.parse(o.passengers) || []).filter(p => p && typeof p === 'object').map(p => ({ first_name: p.name || '', last_name: p.surname || '', phone: p.phone || '', seat_name: p.seat_name || '' })); } catch { }
    let tickets = [];
    try { tickets = (JSON.parse(o.tickets) || []).filter(tk => tk && typeof tk === 'object' && tk.id != null).map(tk => ({ id: tk.id })); } catch { }
    res.json({
        ok: true, order: {
            id: o.id, created_at: o.created_at, booked: !!o.booked,
            route_from: o.route_from, route_to: o.route_to, route_date: o.route_date, route_time: o.route_time,
            route_carrier: o.route_carrier, route_price: o.route_price,
            route_from_station: o.route_from_station, route_to_station: o.route_to_station,
            seats: o.seats, passengers, tickets
        }
    });
});

// GET /api/booking/:token/ticket/:tid — PDF квитка через наш сервер: посилання живе вічно,
// навіть якщо лінк contrabus протух - перекачуємо заново через get_ticket_info
app.get('/api/booking/:token/ticket/:tid', async (req, res) => {
    if (bookingPageLimited(req.ip || 'unknown')) return res.status(429).json({ error: errText(req, 'tooManyRequestsShort') });
    try {
        const o = /^[a-f0-9]{32}$/.test(req.params.token) ? db.getOrderByToken(req.params.token) : null;
        let list = []; try { list = JSON.parse(o?.tickets) || []; } catch { }
        const tk = list.find(x => String(x.id) === String(req.params.tid));
        if (!tk) return res.status(404).json({ error: errText(req, 'ticketNotFound') });

        const fetchPdf = async url => {
            const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
            if (!r.ok) throw new Error(`PDF HTTP ${r.status}`);
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length < 1000 || buf.subarray(0, 4).toString() !== '%PDF') throw new Error('не PDF');
            return buf;
        };
        let buf;
        try { buf = await fetchPdf(tk.pdf); }
        catch {
            // протухло - беремо свіже посилання у contrabus
            const token = await getToken();
            const ti = await (await fetch(`${API_BASE_URL}/bookings/get_ticket_info`, {
                method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ ticket_id: tk.id }),
                signal: AbortSignal.timeout(15000)
            })).json();
            const info = Array.isArray(ti) ? ti[0] : ti;
            buf = await fetchPdf(info?.link_to_pdf || ticketPdfLink(tk.id));
        }
        res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="kvytok-${tk.id}.pdf"` });
        res.send(buf);
    } catch (err) { serverError(req, res, err, 'TicketPdf'); }
});

// --- Захист панелі менеджера простим ключем ---
// Порівняння за постійний час (timingSafeEqual): звичайне !== відповідає швидше на
// перший неправильний символ, що теоретично дозволяє підбирати ключ за таймінгом.
const timingSafeEq = (a, b) => {
    const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
// Анти-брутфорс: після 20 невдалих спроб з одного IP за 10 хв — блокування на час вікна.
const adminFails = new Map(); // ip -> [мітки часу невдалих спроб]
function requireAdmin(req, res, next) {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    if (adminFails.size > 10000) adminFails.clear(); // запобіжник пам'яті
    const fails = (adminFails.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    if (fails.length >= 20) {
        adminFails.set(ip, fails);
        return res.status(429).json({ error: 'Забагато невдалих спроб. Спробуйте за 10 хвилин.' });
    }
    const key = req.get('x-admin-key'); // лише заголовок — ключ не потрапляє в URL/логи/історію
    if (!timingSafeEq(key, ADMIN_KEY)) {
        fails.push(now);
        adminFails.set(ip, fails);
        return res.status(401).json({ error: 'Невірний ключ доступу' });
    }
    next();
}

// Лічильники для бейджів панелі (статуси + кількість клієнтів)
function countsPayload() {
    return Object.assign(db.statusCounts(), { clients: db.clientsCount() });
}

// GET /api/orders — список заявок (?status=... &q=пошук за ім'ям/телефоном)
app.get('/api/orders', requireAdmin, (req, res) => {
    try {
        res.json({
            orders: db.listOrders(req.query.status, req.query.q),
            counts: countsPayload()
        });
    } catch (err) {
        serverError(req, res, err);
    }
});

// GET /api/stats — зведена аналітика для дашборду
app.get('/api/stats', requireAdmin, (req, res) => {
    try {
        res.json(db.getStats(req.query.from, req.query.to));
    } catch (err) {
        serverError(req, res, err);
    }
});

// POST /api/analytics/reset — обнулити пошуки/візити (заявки не чіпаємо). Лише для менеджера.
app.post('/api/analytics/reset', requireAdmin, (req, res) => {
    try {
        const r = db.resetAnalytics();
        console.log(`[Analytics] Скинуто: пошуків ${r.searches}, візитів ${r.visits}`);
        res.json({ ok: true, ...r });
    } catch (err) {
        serverError(req, res, err);
    }
});

// GET /api/sales-report — реальні продажі/комісія з Contrabus за період (read-only)
const repCache = new Map();
let commissionCache = null;
app.get('/api/sales-report', requireAdmin, async (req, res) => {
    try {
        const from = req.query.from || '2020-01-01';
        const to = req.query.to || new Date().toISOString().slice(0, 10);
        const key = from + '|' + to;
        const hit = repCache.get(key);
        if (hit && Date.now() - hit.t < 60 * 1000) return res.json(hit.d);

        const token = await getToken();
        const conv = d => d.split('-').reverse().join('.'); // YYYY-MM-DD -> DD.MM.YYYY
        const r = await fetch(`${API_BASE_URL}/bookings/get_booking_report`, {
            method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ start_date: conv(from), final_date: conv(to), report_type: 'general', date_type: 'booking' })
        });
        if (!r.ok) throw new Error(`report ${r.status}`);
        const j = await r.json();
        // Виключаємо скасовані брони (agent_cancel/carrier_cancel) — рахуємо лише реальні продажі.
        const all = Array.isArray(j.bookings) ? j.bookings : [];
        const bookings = all.filter(b => !CANCELLED_BOOKING.has(String(b.status)));
        const routeMap = {};
        bookings.forEach(b => { const k = `${b.from} → ${b.to}`; routeMap[k] = (routeMap[k] || 0) + 1; });
        const topRoutes = Object.entries(routeMap).map(([route, n]) => ({ route, n })).sort((a, b) => b.n - a.n).slice(0, 8);
        // Суми рахуємо самі з не-скасованих (sum_* від API може містити скасовані).
        // Ціна у звіті приходить з комою ("210,00") — нормалізуємо перед parseFloat.
        const num = v => parseFloat(String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.')) || 0;
        const sums = {};
        bookings.forEach(b => { const c = b.currency || 'UAH'; sums[c] = Math.round(((sums[c] || 0) + num(b.price)) * 100) / 100; });

        // Відсоток комісії з акаунту (кеш 1 год)
        if (!commissionCache || Date.now() - commissionCache.t > 3600 * 1000) {
            try {
                const ar = await fetch(`${API_BASE_URL}/info/get_account_details`, {
                    method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
                });
                const aj = await ar.json();
                commissionCache = { v: +aj.comission_percent || 0, t: Date.now() };
            } catch { commissionCache = { v: 0, t: Date.now() }; }
        }

        const data = { count: bookings.length, sums, topRoutes, commission_percent: commissionCache.v };
        if (repCache.size > 200) repCache.clear();
        repCache.set(key, { d: data, t: Date.now() });
        res.json(data);
    } catch (err) {
        serverError(req, res, err);
    }
});

// Реальні бронювання з Contrabus (агентський акаунт). Кеш 60 с.
let cbCache = null, cbCacheT = 0;
async function getContrabusBookings() {
    if (cbCache && Date.now() - cbCacheT < 60 * 1000) return cbCache;
    const token = await getToken();
    const r = await fetch(`${API_BASE_URL}/bookings/get_bookings_list`, {
        method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({})
    });
    if (!r.ok) throw new Error(`bookings ${r.status}`);
    const j = await r.json();
    cbCache = Array.isArray(j.list) ? j.list : [];
    cbCacheT = Date.now();
    return cbCache;
}

// GET /api/bookings — реальні бронювання з Contrabus (тільки читання)
app.get('/api/bookings', requireAdmin, async (req, res) => {
    try {
        const list = await getContrabusBookings();
        // Не підтверджені диспетчерською (status="undefined") - не потрапляють у звіт contrabus.
        const unconfirmed = list.filter(b => !CANCELLED_BOOKING.has(String(b.status)) && String(b.status) === 'undefined').length;
        res.json({ bookings: list, unconfirmed });
    } catch (err) {
        serverError(req, res, err);
    }
});

// POST /api/bookings/:ticketId/cancel — скасування броні в contrabus (лише менеджер).
// Дія незворотна: місце звільняється у перевізника.
app.post('/api/bookings/:ticketId/cancel', requireAdmin, async (req, res) => {
    const id = String(req.params.ticketId || '').trim();
    if (!id || id.length > 64) return res.status(400).json({ error: 'Некоректний ticket_id' });
    try {
        const token = await getToken();
        const r = await fetch(`${API_BASE_URL}/bookings/cancel_booking`, {
            method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket_id: id })
        });
        const j = await r.json().catch(() => ({}));
        if (!j.success) {
            console.log(`[Booking] Скасування ${logStr(id, 64)} відхилено: ${logStr(JSON.stringify(j), 200)}`);
            return res.status(400).json({ error: cap(j.message || 'Не вдалося скасувати', 200) });
        }
        console.log(`[Booking] ❌ Скасовано бронь ${logStr(id, 64)} (менеджер через адмінку)`);
        alertAdmin('Скасування броні', `Квиток ${id} скасовано менеджером через адмінку`);
        cbCache = null; // скидаємо кеш списку: інакше ще ~60с бронь показувалась би активною
        res.json({ ok: true });
    } catch (err) { serverError(req, res, err, 'CancelBooking'); }
});

// GET /api/clients — унікальні клієнти з історією (?q=пошук)
app.get('/api/clients', requireAdmin, (req, res) => {
    try {
        res.json({
            clients: db.listClients(req.query.q),
            counts: countsPayload()
        });
    } catch (err) {
        serverError(req, res, err);
    }
});

// GET /api/orders/export.csv — вивантаження всіх заявок у CSV (відкривається в Excel)
app.get('/api/orders/export.csv', requireAdmin, (req, res) => {
    try {
        const rows = db.listOrders(req.query.status, req.query.q);
        const headers = ['ID', 'Створено', 'Статус', "Ім'я", 'Телефон', 'Telegram/Viber', 'Звідки', 'Куди',
                         'Станція звідки', 'Станція куди', 'Дата рейсу', 'Час', 'Місць', 'Пасажири', 'Ціна', 'Перевізник', 'Коментар', 'Нотатка менеджера'];
        // Захист від CSV-інʼєкції: значення, що починається з = + - @ (або tab/CR),
        // Excel може виконати як формулу. Префіксуємо апострофом — клітинка лишається текстом.
        const esc = v => {
            let s = String(v == null ? '' : v);
            if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
            return `"${s.replace(/"/g, '""')}"`;
        };
        const fmtDt = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('uk-UA'); };
        const paxStr = o => { try { const a = JSON.parse(o.passengers); return Array.isArray(a) ? a.map(p => `${p.name} ${p.surname} (${p.phone}${p.messenger && p.messenger !== p.phone ? ', Telegram/Viber: ' + p.messenger : ''})`).join('; ') : ''; } catch { return ''; } };
        const lines = [headers.map(esc).join(',')];
        rows.forEach(o => lines.push([
            o.id, fmtDt(o.created_at), STATUS_UA[o.status] || o.status,
            o.client_name, o.client_phone, o.client_messenger || '', o.route_from, o.route_to,
            o.route_from_station, o.route_to_station,
            o.route_date, o.route_time, o.seats || 1, paxStr(o), o.route_price, o.route_carrier, o.comment, o.manager_note
        ].map(esc).join(',')));
        // BOM (﻿) — щоб Excel коректно показав кирилицю
        const csv = '﻿' + lines.join('\r\n');
        const fname = `gooddaybus-zayavky-${new Date().toISOString().slice(0, 10)}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
        res.send(csv);
    } catch (err) {
        serverError(req, res, err);
    }
});

// PATCH /api/orders/:id — зміна статусу / нотатки менеджера
app.patch('/api/orders/:id', requireAdmin, (req, res) => {
    try {
        const order = db.updateOrder(Number(req.params.id), req.body);
        if (!order) return res.status(404).json({ error: 'Заявку не знайдено' });
        res.json(order);
    } catch (err) {
        serverError(req, res, err);
    }
});

// DELETE /api/orders/:id — видалити одну заявку
app.delete('/api/orders/:id', requireAdmin, (req, res) => {
    try {
        const n = db.deleteOrder(Number(req.params.id));
        if (!n) return res.status(404).json({ error: 'Заявку не знайдено' });
        res.json({ ok: true, deleted: n });
    } catch (err) {
        serverError(req, res, err);
    }
});

// DELETE /api/clients?phone=... — видалити клієнта разом з усіма заявками
app.delete('/api/clients', requireAdmin, (req, res) => {
    try {
        const phone = req.query.phone;
        if (!phone) return res.status(400).json({ error: 'Потрібен phone' });
        const n = db.deleteClient(phone, req.query.name);
        console.log(`[Delete] Клієнт ${logStr(req.query.name, 80)} ${logStr(phone, 24)} — змінено заявок: ${n}`);
        res.json({ ok: true, deleted: n });
    } catch (err) {
        serverError(req, res, err);
    }
});

// Єдиний обробник помилок (має бути ОСТАННІМ). Без нього Express на битий JSON /
// завелике тіло віддає HTML зі стектрейсом - шляхи файлів і структура node_modules.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: errText(req, 'requestTooLarge') });
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
        return res.status(400).json({ error: errText(req, 'invalidRequestFormat') });
    }
    console.error('[Unhandled]', err?.message || err);
    return res.status(500).json({ error: IS_PROD ? errText(req, 'internalServerError') : (err?.message || 'error') });
});

const server = app.listen(PORT, () => {
    console.log(`✅ GoodDayBus запущено (порт ${PORT})`);
    console.log(`   Сайт:   ${PUBLIC_BASE_URL}/`);
    console.log(`   Панель: ${PUBLIC_BASE_URL}/admin.html`);
    // Локальний запуск (без PUBLIC_BASE_URL у .env) - підказуємо адресу й для цього ПК
    if (!process.env.PUBLIC_BASE_URL) console.log(`   Цей ПК: http://localhost:${PORT}/ (адреса вище - для телефону в тій же Wi-Fi)`);
    console.log(`   БД:     ${process.env.DATA_DIR || '(default __dirname)'}`);
    if (!API_LOGIN || !API_PASSWORD) console.log('   ⚠️  Не задано API_LOGIN/API_PASSWORD у .env — пошук рейсів не працюватиме!');
    if (!TELEGRAM_BOT_TOKEN) console.log('   ℹ️  Telegram вимкнено (не задано TELEGRAM_BOT_TOKEN у .env)');
    if (!process.env.ADMIN_KEY || ADMIN_KEY === 'change-me' || ADMIN_KEY.length < 12) {
        console.log('   ⚠️  ADMIN_KEY відсутній або заслабкий — задай довгий випадковий ключ (≥16 символів)!');
    }
    // У проді слабкий ключ - це не просто підказка, а діра в адмінці: кричимо через console.error,
    // але не падаємо (сайт має продовжувати працювати навіть з дефолтним ключем).
    if (IS_PROD && (!process.env.ADMIN_KEY || ADMIN_KEY === 'change-me' || ADMIN_KEY.length < 16)) {
        console.error('   ❌ НЕБЕЗПЕКА: у production задано слабкий/дефолтний/відсутній ADMIN_KEY — негайно задай довгий випадковий ключ (≥16 символів) у Railway!');
    }
    if (!TURNSTILE_SECRET) console.log('   ℹ️  Turnstile вимкнено (не задано TURNSTILE_SECRET у .env) — антибот-перевірка форми броні пропускається');
    console.log(BOOKING_ENABLED
        ? `   🎫 Автобронювання УВІМКНЕНО: рейси без передоплати, до ${BOOKING_MAX_PAX} пас.${BOOKING_DRY_RUN ? ' · ⚠️ DRY RUN (брони не створюються)' : ''}`
        : '   ℹ️  Автобронювання вимкнено (BOOKING_ENABLED=1 щоб увімкнути)');

    // Резервна копія бази: одразу при старті та далі раз на добу (+ копія в Telegram, якщо налаштовано)
    sendBackupToTelegram(db.backupDb());
    setInterval(() => sendBackupToTelegram(db.backupDb()), 24 * 60 * 60 * 1000);

    // Слухаємо натискання Telegram-кнопок
    initTelegram();
});

// Граціозне завершення: Railway шле SIGTERM старому контейнеру при кожному деплої.
// Виходимо чисто (код 0), щоб npm не сипав у логи червоне "command failed signal SIGTERM".
for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
        console.log(`⏻ Отримано ${sig} - завершуємо роботу`);
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref(); // не чекаємо вічно на відкриті з'єднання
    });
}
