const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'smyata2026';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TG_CHAT  = process.env.TELEGRAM_CHAT_ID;

/* Список прокси: сначала из переменной, потом вшитый Cloudflare Worker, потом прямое подключение */
const TG_PROXY_CANDIDATES = [
    process.env.TELEGRAM_PROXY_URL,
    'https://telegram-proxy.dvoryankinas.workers.dev',
    'https://api.telegram.org'
].filter(Boolean);

if (!SUPABASE_URL || !SUPABASE_KEY) console.error('ОШИБКА: не заданы SUPABASE_URL или SUPABASE_KEY');

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const ROOT = __dirname;

function makeToken() {
    const payload = 'admin|' + (Date.now() + 1000 * 60 * 60 * 24 * 7);
    const sig = crypto.createHmac('sha256', ADMIN_PASSWORD).update(payload).digest('hex');
    return payload + '|' + sig;
}
function verifyToken(token) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('|');
    if (parts.length !== 3) return false;
    const [role, expStr, sig] = parts;
    if (role !== 'admin') return false;
    const expected = crypto.createHmac('sha256', ADMIN_PASSWORD).update(role + '|' + expStr).digest('hex');
    if (sig !== expected) return false;
    return parseInt(expStr, 10) > Date.now();
}

const INITIAL_PRODUCTS = [
    { name: "Пиньята-цифра",      descr: "Пиньята в виде цифры или буквы.", price: "от 5 000 ₽",    image: "images/cifra.jpg",  category: "cifry",  category_main: "pinyaty", category_sub: "cifry" },
    { name: "Пиньята-торт",       descr: "Многоярусная пиньята-торт.",       price: "3 500 ₽",       image: "images/tort.jpg",   category: "torti",  category_main: "pinyaty", category_sub: "torti" },
    { name: "Пиньята сложная 3D", descr: "Объемные 3D-фигуры.",              price: "2 000–5 000 ₽", image: "images/3d.jpg",     category: "3d",     category_main: "pinyaty", category_sub: "3d" },
    { name: "Пиньята-шайба",      descr: "Круглая плоская пиньята.",         price: "1 400 ₽",       image: "images/shaiba.jpg", category: "shar",   category_main: "pinyaty", category_sub: "shar" },
    { name: "Пиньята-шар 40см",   descr: "Классический шар 40 см.",          price: "1 500 ₽",       image: "images/shar40.jpg", category: "shar",   category_main: "pinyaty", category_sub: "shar" },
    { name: "Пиньята-шар 50см",   descr: "Классический шар 50 см.",          price: "1 900 ₽",       image: "images/shar50.jpg", category: "shar",   category_main: "pinyaty", category_sub: "shar" }
];

async function seedIfEmpty() {
    try {
        const { count, error } = await supabase.from('products').select('*', { count: 'exact', head: true });
        if (error) return console.error('seed:', error.message);
        if (count === 0) await supabase.from('products').insert(INITIAL_PRODUCTS);
    } catch (e) { console.error('seed:', e.message); }
}


async function dbList() {
    const { data, error } = await supabase
        .from('products')
        .select('*')
        .order('id', { ascending: true });

    if (error) {
        console.error('Ошибка загрузки товаров из Supabase:', error);
        throw error;
    }

    return (data || []).map(p => ({
        id: String(p.id),
        name: p.name,
        desc: p.descr || '',
        price: p.price || '',
        old_price: p.old_price ?? null,
        image: (p.image && p.image.startsWith('data:image')) ? ('/api/image/' + p.id) : (p.image || ''),
        button: p.button || 'Написать',
        category: p.category || 'other',
        category_main: p.category_main || 'pinyaty',
        category_sub: p.category_sub || p.category || 'other',
        inStock: !!p.in_stock
    }));
}

async function dbOrders() {
    const { data, error } = await supabase.from('orders').select('*').order('created_at', { ascending: false });
    if (error) return [];
    return data.map(o => ({
        id: String(o.id),
        name: o.name,
        phone: o.phone,
        product: o.product || '',
        orderDate: o.order_date || '',
        comment: o.comment || '',
        createdAt: o.created_at
    }));
}

async function dbReviews(onlyApproved) {
    let q = supabase.from('reviews').select('*').order('created_at', { ascending: false });
    if (onlyApproved) q = q.eq('status', 'approved');
    const { data, error } = await q;
    if (error) return [];
    return data.map(r => ({
        id: String(r.id),
        name: r.name,
        text: r.text,
        photo: r.photo || '',
        rating: r.rating || 5,
        source: r.source || 'site',
        status: r.status || 'pending',
        createdAt: r.created_at
    }));
}

async function dbYarnColors() {
    const { data, error } = await supabase.from('yarn_colors').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true });
    if (error) return [];
    return data.map(c => ({
        id: String(c.id),
        name: c.name,
        hex: c.hex,
        sortOrder: c.sort_order || 100
    }));
}

async function sendToTelegram(text) {
    if (!TG_TOKEN || !TG_CHAT) {
        console.log('Telegram: пропущено — нет TG_TOKEN или TG_CHAT');
        return;
    }

    const payload = JSON.stringify({
        chat_id: TG_CHAT,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
    });

    /* Пробуем каждый прокси по очереди, пока не сработает */
    for (let i = 0; i < TG_PROXY_CANDIDATES.length; i++) {
        const proxy = TG_PROXY_CANDIDATES[i];
        const url = proxy + '/bot' + TG_TOKEN + '/sendMessage';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);

        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payload,
                signal: controller.signal
            });

            const data = await res.json();

            if (data.ok) {
                console.log('Telegram: отправлено через ' + proxy);
                clearTimeout(timer);
                return;
            }

            console.error('Telegram API (' + proxy + '): ' + data.description);

        } catch (e) {
            console.error('Telegram (' + proxy + '): ' + (e.name === 'AbortError' ? 'таймаут' : e.message));
        } finally {
            clearTimeout(timer);
        }
    }

    console.error('Telegram: ВСЕ прокси не сработали');
}

function escHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseCookies(req) {
    const h = req.headers.cookie || '';
    const out = {};
    h.split(';').forEach(p => {
        const i = p.indexOf('=');
        if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
    });
    return out;
}
function isAuthed(req) { return verifyToken(parseCookies(req).session); }
function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', c => {
            data += c;
            if (data.length > 30 * 1024 * 1024) { reject(new Error('big')); req.destroy(); }
        });
        req.on('end', () => resolve(data));
        req.on('error', reject);
    });
}
function send(res, status, body, headers) {
    res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const MIME = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8'
};

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

/* АКЦИЯ / ПРОМОБАННЕР */
if (pathname === '/api/promo' && req.method === 'GET') {
    try {
        const { data, error } = await supabase
            .from('products')
            .select('*')
            .eq('category_main', '_promo')
            .order('id', { ascending: true })
            .limit(1);

        if (error) {
            console.error('Ошибка загрузки акции:', error);
            return send(res, 500, { error: error.message });
        }

        if (!data || !data.length) {
            return send(res, 200, null);
        }

        const p = data[0];

            return send(res, 200, {
            id: String(p.id),
            name: p.name || '',
            desc: p.descr || '',
            price: p.price || '',
            old_price: p.old_price ?? null,
            image: p.image || '',
            focal_point: p.button || 'center' // Читаем сохраненный фокус
        });

    } catch (e) {
        console.error('Ошибка /api/promo:', e);
        return send(res, 500, { error: e.message });
    }
}
/* СОХРАНИТЬ / ОБНОВИТЬ АКЦИЮ */
if (pathname === '/api/promo' && req.method === 'POST') {
    if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
    try {
        const body = JSON.parse(await readBody(req));
        const name  = String(body.name  || '').slice(0, 200);
        const descr = String(body.desc  || '').slice(0, 1000);
        const price = String(body.price || '').slice(0, 100);
        const image = body.image || '';
        const focal_point = String(body.focal_point || 'center').slice(0, 20); // НОВОЕ

        if (!name) return send(res, 400, { error: 'Нужен заголовок' });

        const { data: existing, error: err1 } = await supabase
            .from('products').select('id').eq('category_main', '_promo').limit(1);

        if (err1) return send(res, 500, { error: err1.message });

        if (existing && existing.length) {
            const { error } = await supabase
                .from('products')
                .update({ name, descr, price, image, button: focal_point }) // Сохраняем фокус
                .eq('id', existing[0].id);
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, { ok: true, id: String(existing[0].id) });
        }

        const { data, error } = await supabase
            .from('products')
            .insert({
                name, descr, price, image,
                button: focal_point, // Сохраняем фокус
                category_main: '_promo', category_sub: 'promo', category: 'promo', in_stock: false
            }).select().single();

        if (error) return send(res, 500, { error: error.message });
        return send(res, 200, { ok: true, id: String(data.id) });
    } catch (e) {
        return send(res, 400, { error: 'Bad request' });
    }
}

/* УДАЛИТЬ АКЦИЮ */
if (pathname === '/api/promo' && req.method === 'DELETE') {
    if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
    const { error } = await supabase
        .from('products')
        .delete()
        .eq('category_main', '_promo');
    if (error) return send(res, 500, { error: error.message });
    return send(res, 200, { ok: true });
}
    /* ОТДАЧА КАРТИНОК ИЗ БАЗЫ (без кэша, чтобы изменения применялись сразу) */
const imgMatch = pathname.match(/^\/api\/image\/([^\/]+)$/);
if (imgMatch && req.method === 'GET') {
    try {
        const { data, error } = await supabase
            .from('products')
            .select('image')
            .eq('id', imgMatch[1])
            .single();

        if (error || !data || !data.image || !data.image.startsWith('data:image')) {
            return send(res, 404, { error: 'Image not found' });
        }

        const parts = data.image.split(',');
        const mimeMatch = parts[0].match(/data:(.*?);/);
        const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const buffer = Buffer.from(parts[1], 'base64');

        res.writeHead(200, {
            'Content-Type': mime,
            'Cache-Control': 'no-store, no-cache, must-revalidate' // Запрещаем кэш
        });
        return res.end(buffer);
    } catch (e) {
        return send(res, 500, { error: 'Image error' });
    }
}
    /* =========================================================
   БЛОК НА ГЛАВНОЙ СТРАНИЦЕ (НОВИНКИ / ОБЪЯВЛЕНИЕ)
   ========================================================= */
/* БЛОКИ НА ГЛАВНОЙ (МНОЖЕСТВЕННЫЕ) */
if (pathname === '/api/promo-home' && req.method === 'GET') {
    try {
        const { data } = await supabase.from('products').select('*').eq('category_main', '_promo_home').order('id', { ascending: true });
        if (!data) return send(res, 200, []);
        const list = data.map(p => ({
            id: String(p.id),
            name: p.name || '',
            desc: p.descr || '',
            image: p.image || '',
            theme: p.category_sub || 'newyear',
            btn_text: p.price || 'Смотреть новинки',
            btn_link: p.button || 'catalog.html'
        }));
        return send(res, 200, list);
    } catch (e) { return send(res, 500, { error: e.message }); }
}

if (pathname === '/api/promo-home' && req.method === 'POST') {
    if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
    try {
        const body = JSON.parse(await readBody(req));
        const id = body.id; // Если есть ID — обновляем
        const name = String(body.name || '').slice(0, 200);
        const descr = String(body.desc || '').slice(0, 1000);
        const image = body.image || '';
        const category_sub = String(body.theme || 'newyear').slice(0, 30);
        const price = String(body.btn_text || '').slice(0, 100);
        const button = String(body.btn_link || 'catalog.html').slice(0, 255);

        if (!name) return send(res, 400, { error: 'Нужен заголовок' });

        if (id) {
            await supabase.from('products').update({ name, descr, image, category_sub, price, button }).eq('id', id);
            return send(res, 200, { ok: true });
        } else {
            const { data, error } = await supabase.from('products').insert({
                name, descr, image, category_sub, price, button,
                category_main: '_promo_home', category: 'promo', in_stock: false
            }).select().single();
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, { ok: true, id: String(data.id) });
        }
    } catch (e) { return send(res, 400, { error: 'Bad request' }); }
}

if (pathname === '/api/promo-home' && req.method === 'DELETE') {
    if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
    const id = url.searchParams.get('id');
    if (id) {
        await supabase.from('products').delete().eq('id', id);
    } else {
        await supabase.from('products').delete().eq('category_main', '_promo_home');
    }
    return send(res, 200, { ok: true });
}
    /* ТОВАРЫ */
  if (pathname === '/api/products' && req.method === 'GET') {
    try {
        return send(res, 200, await dbList());
    } catch (e) {
        console.error('Ошибка /api/products:', e);
        return send(res, 500, {
            error: 'Не удалось загрузить товары',
            details: e.message
        });
    }
}
    if (pathname === '/api/products' && req.method === 'POST') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        try {
            const body = JSON.parse(await readBody(req));
            if (!body.name || !body.price) return send(res, 400, { error: 'Нужны name и price' });
            const item = {
                name: String(body.name).slice(0, 200),
                descr: String(body.desc || '').slice(0, 1000),
                price: String(body.price).slice(0, 100),
                image: body.image || '',
                button: 'Написать',
                category: String(body.category_sub || body.category || 'other').slice(0, 30),
                category_main: String(body.category_main || 'pinyaty').slice(0, 30),
                category_sub: String(body.category_sub || 'other').slice(0, 30),
                in_stock: !!body.in_stock
            };
            const { data, error } = await supabase.from('products').insert(item).select().single();
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, data);
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }

    const itemMatch = pathname.match(/^\/api\/products\/([^\/]+)$/);
    if (itemMatch && req.method === 'DELETE') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        const { error } = await supabase.from('products').delete().eq('id', itemMatch[1]);
        if (error) return send(res, 500, { error: error.message });
        return send(res, 200, { ok: true });
    }
    if (itemMatch && req.method === 'PUT') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        try {
            const body = JSON.parse(await readBody(req));
            const update = {};
            if (body.price !== undefined) update.price = String(body.price);
            if (body.old_price !== undefined) {
    update.old_price =
        body.old_price === null || body.old_price === ''
            ? null
            : Number(body.old_price);
}
            if (body.name !== undefined) update.name = String(body.name);
            if (body.desc !== undefined) update.descr = String(body.desc);
            if (body.category_main !== undefined) update.category_main = String(body.category_main).slice(0, 30);
            if (body.category_sub !== undefined) update.category_sub = String(body.category_sub).slice(0, 30);
            if (body.category !== undefined) update.category = String(body.category).slice(0, 30);
            if (body.in_stock !== undefined) update.in_stock = !!body.in_stock;
            const { error } = await supabase.from('products').update(update).eq('id', itemMatch[1]);
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }

    /* ЗАЯВКИ */
    if (pathname === '/api/order' && req.method === 'POST') {
        try {
            const body = JSON.parse(await readBody(req));
            const name = String(body.name || '').trim().slice(0, 100);
            const phone = String(body.phone || '').trim().slice(0, 50);
            const product = String(body.product || '').trim().slice(0, 500);
            const order_date = String(body.date || '').trim().slice(0, 100);
            const comment = String(body.comment || '').trim().slice(0, 2000);
            if (!name || !phone) return send(res, 400, { error: 'Укажите имя и телефон' });

            const { error } = await supabase.from('orders').insert({ name, phone, product, order_date, comment });
            if (error) return send(res, 500, { error: error.message });

            const txt = '🎉 <b>Новая заявка</b>\n\n👤 ' + escHtml(name) + '\n📞 ' + escHtml(phone) +
                (product ? '\n🎁 ' + escHtml(product) : '') +
                (order_date ? '\n📅 ' + escHtml(order_date) : '') +
                (comment ? '\n💬 ' + escHtml(comment.slice(0, 500)) : '');
            sendToTelegram(txt).catch(() => {});
            return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }
    if (pathname === '/api/orders' && req.method === 'GET') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        return send(res, 200, await dbOrders());
    }
    const orderMatch = pathname.match(/^\/api\/orders\/([^\/]+)$/);
    if (orderMatch && req.method === 'DELETE') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        const { error } = await supabase.from('orders').delete().eq('id', orderMatch[1]);
        if (error) return send(res, 500, { error: error.message });
        return send(res, 200, { ok: true });
    }

    /* ОТЗЫВЫ */
    if (pathname === '/api/reviews' && req.method === 'GET') return send(res, 200, await dbReviews(true));
    if (pathname === '/api/admin/reviews' && req.method === 'GET') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        return send(res, 200, await dbReviews(false));
    }
    if (pathname === '/api/reviews' && req.method === 'POST') {
        try {
            const body = JSON.parse(await readBody(req));
            const name = String(body.name || '').trim().slice(0, 100);
            const text = String(body.text || '').trim().slice(0, 2000);
            const photo = body.photo || '';
            const rating = Math.max(1, Math.min(5, parseInt(body.rating || 5, 10)));
            const source = String(body.source || 'site').slice(0, 20);
            if (!name || !text) return send(res, 400, { error: 'Укажите имя и текст' });
            /* ✅ Отзыв публикуется сразу */
            const { error } = await supabase.from('reviews').insert({ name, text, photo, rating, source, status: 'approved' });
            if (error) return send(res, 500, { error: error.message });
            const t = '⭐ <b>Новый отзыв</b>\n\n👤 ' + escHtml(name) + '\n⭐ ' + rating + '/5\n💬 ' + escHtml(text.slice(0, 300));
            sendToTelegram(t).catch(() => {});
            return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }
    const revMatch = pathname.match(/^\/api\/reviews\/([^\/]+)$/);
    if (revMatch && req.method === 'PUT') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        try {
            const body = JSON.parse(await readBody(req));
            const update = {};
            if (body.status !== undefined) update.status = String(body.status);
            if (body.name !== undefined) update.name = String(body.name);
            if (body.text !== undefined) update.text = String(body.text);
            if (body.rating !== undefined) update.rating = parseInt(body.rating, 10);
            if (body.source !== undefined) update.source = String(body.source);
            if (body.photo !== undefined) update.photo = String(body.photo);
            const { error } = await supabase.from('reviews').update(update).eq('id', revMatch[1]);
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }
    if (revMatch && req.method === 'DELETE') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        const { error } = await supabase.from('reviews').delete().eq('id', revMatch[1]);
        if (error) return send(res, 500, { error: error.message });
        return send(res, 200, { ok: true });
    }

    /* ЦВЕТА НИТОК */
    if (pathname === '/api/yarn-colors' && req.method === 'GET') return send(res, 200, await dbYarnColors());
    if (pathname === '/api/yarn-colors' && req.method === 'POST') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        try {
            const body = JSON.parse(await readBody(req));
            const name = String(body.name || '').trim().slice(0, 60);
            const hex = String(body.hex || '').trim().slice(0, 9);
            const sort_order = parseInt(body.sortOrder || 100, 10);
            if (!name || !hex) return send(res, 400, { error: 'Нужны name и hex' });
            const { data, error } = await supabase.from('yarn_colors').insert({ name, hex, sort_order }).select().single();
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, { id: String(data.id), name: data.name, hex: data.hex, sortOrder: data.sort_order });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }
    const yarnMatch = pathname.match(/^\/api\/yarn-colors\/([^\/]+)$/);
    if (yarnMatch && req.method === 'PUT') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        try {
            const body = JSON.parse(await readBody(req));
            const update = {};
            if (body.name !== undefined) update.name = String(body.name).slice(0, 60);
            if (body.hex !== undefined) update.hex = String(body.hex).slice(0, 9);
            if (body.sortOrder !== undefined) update.sort_order = parseInt(body.sortOrder, 10);
            const { error } = await supabase.from('yarn_colors').update(update).eq('id', yarnMatch[1]);
            if (error) return send(res, 500, { error: error.message });
            return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }
    if (yarnMatch && req.method === 'DELETE') {
        if (!isAuthed(req)) return send(res, 401, { error: 'Не авторизован' });
        const { error } = await supabase.from('yarn_colors').delete().eq('id', yarnMatch[1]);
        if (error) return send(res, 500, { error: error.message });
        return send(res, 200, { ok: true });
    }

    /* СЕССИЯ */
    if (pathname === '/api/session' && req.method === 'GET') return send(res, 200, { authed: isAuthed(req) });
    if (pathname === '/api/login' && req.method === 'POST') {
        try {
            const body = JSON.parse(await readBody(req));
            if (body.password !== ADMIN_PASSWORD) return send(res, 401, { error: 'Неверный пароль' });
            const token = makeToken();
            res.setHeader('Set-Cookie', 'session=' + token + '; HttpOnly; Path=/; Max-Age=' + (60 * 60 * 24 * 7) + '; SameSite=Lax; Secure');
            return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    }
    if (pathname === '/api/logout' && req.method === 'POST') {
        res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; Max-Age=0');
        return send(res, 200, { ok: true });
    }

    /* СТАТИКА */
    let filePath = pathname === '/' ? '/index.html' : pathname;
    filePath = path.join(ROOT, filePath);
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
    });
});

server.listen(PORT, async () => {
    console.log('');
    console.log('  Сервер:  http://localhost:' + PORT);
    console.log('  Supabase: ' + (SUPABASE_URL ? 'ok' : 'НЕТ'));
    console.log('  Telegram: ' + (TG_TOKEN ? 'ok' : 'НЕТ'));
    console.log('  TG прокси: ' + TG_PROXY_CANDIDATES.join(' → '));
    console.log('');
    await seedIfEmpty();
});
