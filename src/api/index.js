import 'dotenv/config';
import express from 'express';
import { Telegraf, Markup } from 'telegraf';

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = Number(process.env.ADMIN_ID || 0);
const PORT = process.env.PORT || 3000;
const API = 'https://fakestoreapi.com';
const PAGE_SIZE = 5;

if (!BOT_TOKEN) {
  console.error('BOT_TOKEN topilmadi. .env faylini tekshiring.');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

// ---------- Xotira (oddiy) ----------
const carts = new Map();        // userId -> { productId: qty }
const searchState = new Map();  // userId -> { waiting: bool, results: [] }

// ---------- API yordamchilari ----------
async function api(path, options) {
  const res = await fetch(API + path, options);
  if (!res.ok) throw new Error(`API xato: ${res.status}`);
  return res.json();
}
const getProducts = () => api('/products');
const getProduct = (id) => api(`/products/${id}`);

// Dollarni so'mga o'tkazish kursi (.env dagi USD_RATE orqali o'zgartirish mumkin)
const USD_RATE = Number(process.env.USD_RATE || 12500);
const money = (usd) => {
  const som = Math.round((Number(usd) * USD_RATE) / 1000) * 1000;
  return `${String(som).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;
};

// Fake Store API mahsulotlarining o'zbekcha nomlari (id -> nom)
const UZ_NAMES = {
  1: "Fjallraven Foldsack No. 1 ryukzak (15\" noutbuk uchun)",
  2: "Erkaklar uchun premium futbolka (slim fit)",
  3: "Erkaklar paxta kurtkasi",
  4: "Erkaklar uchun oddiy ko'ylak (slim fit)",
  5: "John Hardy ayollar bilaguzugi (oltin va kumush, ajdaho)",
  6: "Sof oltin mikropave uzuk",
  7: "Oq oltin qoplamali \"Princess\" uzuk",
  8: "Pushti oltin qoplamali po'lat sirg'alar",
  9: "WD 2TB tashqi qattiq disk (USB 3.0)",
  10: "SanDisk SSD PLUS 1TB ichki SSD",
  11: "Silicon Power 256GB SSD (SATA III)",
  12: "WD 4TB o'yin uchun tashqi disk (PS4)",
  13: "Acer SB220Q 21.5 dyuymli Full HD monitor",
  14: "Samsung 49 dyuymli egri o'yin monitori (144Hz)",
  15: "Ayollar uchun 3-in-1 qishki kurtka",
  16: "Ayollar sun'iy teri moto kurtkasi (kapyushonli)",
  17: "Ayollar yomg'irpo'shi (yo'l-yo'l)",
  18: "Ayollar qisqa yengli futbolkasi (V yoqa)",
  19: "Opna ayollar sport futbolkasi (qisqa yeng)",
  20: "DANVOUY ayollar paxta futbolkasi",
};
const uzName = (p) => UZ_NAMES[p.id] || p.title;
const isAdmin = (ctx) => ADMIN_ID && ctx.from.id === ADMIN_ID;
const esc = (s) => String(s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

// ---------- Menyu ----------
const mainMenu = Markup.keyboard([
  ['📦 Mahsulotlar', '🗂 Kategoriyalar'],
  ['🔍 Qidirish', '🛒 Savat'],
]).resize();

bot.start((ctx) =>
  ctx.reply(
    `Salom, ${ctx.from.first_name}! 👋\nDo'kon botiga xush kelibsiz.\nQuyidagi menyudan tanlang:`,
    mainMenu
  )
);

bot.help((ctx) =>
  ctx.reply(
    [
      'Buyruqlar:',
      "/products - mahsulotlar ro'yxati",
      '/search - qidirish',
      '/cart - savat',
      '',
      'Admin (CRUD):',
      '/addproduct nom | narx | kategoriya | tavsif',
      '/editprice id narx',
      '/deleteproduct id',
    ].join('\n')
  )
);

// ---------- Ro'yxat (pagination) ----------
async function fetchScope(scope, userId) {
  if (scope === 'all') return getProducts();
  if (scope === 's') return (searchState.get(userId) || {}).results || [];
  return [];
}

async function showList(ctx, scope, page = 0, title = '📦 Mahsulotlar') {
  const items = await fetchScope(scope, ctx.from.id);
  if (!items.length) {
    const text = 'Hech narsa topilmadi 😕';
    return ctx.callbackQuery ? ctx.editMessageText(text) : ctx.reply(text);
  }
  const pages = Math.ceil(items.length / PAGE_SIZE);
  page = Math.max(0, Math.min(page, pages - 1));
  const slice = items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const rows = slice.map((p) => [
    Markup.button.callback(`🛒 ${uzName(p).slice(0, 32)} - ${money(p.price)}`, `add:${p.id}`),
  ]);
  const nav = [];
  if (page > 0) nav.push(Markup.button.callback('⬅️', `list:${scope}:${page - 1}`));
  nav.push(Markup.button.callback(`${page + 1}/${pages}`, 'noop'));
  if (page < pages - 1) nav.push(Markup.button.callback('➡️', `list:${scope}:${page + 1}`));
  rows.push(nav);

  const text = `${title} (${items.length} ta)\nMahsulotni bossangiz savatga qo'shiladi 🛒`;
  const kb = Markup.inlineKeyboard(rows);
  if (ctx.callbackQuery) {
    try {
      return await ctx.editMessageText(text, kb);
    } catch {
      return ctx.reply(text, kb);
    }
  }
  return ctx.reply(text, kb);
}

bot.command('products', (ctx) => showList(ctx, 'all', 0));
bot.hears('📦 Mahsulotlar', (ctx) => showList(ctx, 'all', 0));

bot.action(/^list:(.+):(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const [, scope, page] = ctx.match;
  const titles = { all: '📦 Mahsulotlar', s: '🔍 Qidiruv natijalari' };
  return showList(ctx, scope, Number(page), titles[scope]);
});

bot.action('noop', (ctx) => ctx.answerCbQuery());

// ---------- Kategoriyalar (faqat nomi, ishlamaydi) ----------
bot.hears('🗂 Kategoriyalar', (ctx) => ctx.reply("Kategoriya yo'q 🚫"));

// ---------- Qidirish ----------
function askSearch(ctx) {
  searchState.set(ctx.from.id, { waiting: true, results: [] });
  return ctx.reply("Qidirmoqchi bo'lgan mahsulot nomini yozing (masalan: kurtka, monitor, futbolka):");
}
bot.command('search', askSearch);
bot.hears('🔍 Qidirish', askSearch);

// ---------- Savat ----------
function getCart(userId) {
  if (!carts.has(userId)) carts.set(userId, {});
  return carts.get(userId);
}

bot.action(/^add:(\d+)$/, async (ctx) => {
  const cart = getCart(ctx.from.id);
  const id = ctx.match[1];
  cart[id] = (cart[id] || 0) + 1;
  return ctx.answerCbQuery("✅ Savatga qo'shildi");
});

async function renderCart(ctx, edit = false) {
  const cart = getCart(ctx.from.id);
  const ids = Object.keys(cart);
  if (!ids.length) {
    const t = "🛒 Savat bo'sh.";
    return edit ? ctx.editMessageText(t) : ctx.reply(t);
  }
  const products = await Promise.all(ids.map(getProduct));
  let total = 0;
  const lines = products.map((p, i) => {
    const qty = cart[p.id];
    const sum = qty * p.price;
    total += sum;
    return `${i + 1}. ${esc(uzName(p).slice(0, 40))}\n   ${qty} x ${money(p.price)} = <b>${money(sum)}</b>`;
  });
  const text = `🛒 <b>Savat</b>\n\n${lines.join('\n\n')}\n\n💵 Jami: <b>${money(total)}</b>`;

  const rows = products.map((p, i) => [
    Markup.button.callback('➖', `dec:${p.id}`),
    Markup.button.callback(`${i + 1}. ${cart[p.id]} ta`, 'noop'),
    Markup.button.callback('➕', `add2:${p.id}`),
    Markup.button.callback('🗑', `rm:${p.id}`),
  ]);
  rows.push([
    Markup.button.callback('🧹 Tozalash', 'clear'),
    Markup.button.callback('✅ Buyurtma berish', 'order'),
  ]);
  const opts = { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) };
  if (edit) {
    try {
      return await ctx.editMessageText(text, opts);
    } catch {
      return;
    }
  }
  return ctx.reply(text, opts);
}

bot.command('cart', (ctx) => renderCart(ctx));
bot.hears('🛒 Savat', (ctx) => renderCart(ctx));

bot.action(/^add2:(\d+)$/, async (ctx) => {
  const cart = getCart(ctx.from.id);
  cart[ctx.match[1]] = (cart[ctx.match[1]] || 0) + 1;
  await ctx.answerCbQuery();
  return renderCart(ctx, true);
});
bot.action(/^dec:(\d+)$/, async (ctx) => {
  const cart = getCart(ctx.from.id);
  const id = ctx.match[1];
  if (cart[id] > 1) cart[id] -= 1;
  else delete cart[id];
  await ctx.answerCbQuery();
  return renderCart(ctx, true);
});
bot.action(/^rm:(\d+)$/, async (ctx) => {
  delete getCart(ctx.from.id)[ctx.match[1]];
  await ctx.answerCbQuery("O'chirildi");
  return renderCart(ctx, true);
});
bot.action('clear', async (ctx) => {
  carts.set(ctx.from.id, {});
  await ctx.answerCbQuery('Tozalandi');
  return ctx.editMessageText("🛒 Savat bo'sh.");
});

bot.action('order', async (ctx) => {
  const cart = getCart(ctx.from.id);
  const ids = Object.keys(cart);
  if (!ids.length) return ctx.answerCbQuery("Savat bo'sh");
  await ctx.answerCbQuery();
  try {
    // Fake Store API'ga savat yuborish (haqiqiy saqlanmaydi, demo)
    const res = await api('/carts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 1,
        date: new Date().toISOString().slice(0, 10),
        products: ids.map((id) => ({ productId: Number(id), quantity: cart[id] })),
      }),
    });
    carts.set(ctx.from.id, {});
    await ctx.editMessageText(`✅ Buyurtma qabul qilindi! (№${res.id})\nRahmat! 🙌`);
    if (ADMIN_ID) {
      bot.telegram
        .sendMessage(ADMIN_ID, `🆕 Yangi buyurtma: @${ctx.from.username || ctx.from.id}, ${ids.length} xil mahsulot`)
        .catch(() => {});
    }
  } catch (e) {
    console.error(e);
    ctx.reply("Buyurtmada xatolik. Keyinroq urinib ko'ring.");
  }
});

// ---------- Admin: CRUD ----------
bot.command('addproduct', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ Faqat admin uchun.');
  const parts = ctx.message.text.replace('/addproduct', '').split('|').map((s) => s.trim());
  if (parts.length < 4) return ctx.reply('Format: /addproduct nom | narx | kategoriya | tavsif');
  const [title, price, category, description] = parts;
  const res = await api('/products', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, price: Number(price), category, description, image: 'https://i.pravatar.cc' }),
  });
  ctx.reply(`✅ Qo'shildi (create). ID: ${res.id}\n(Fake Store API haqiqiy saqlamaydi, demo javob.)`);
});

bot.command('editprice', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ Faqat admin uchun.');
  const [, id, price] = ctx.message.text.split(/\s+/);
  if (!id || !price) return ctx.reply('Format: /editprice id narx');
  const res = await api(`/products/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ price: Number(price) }),
  });
  ctx.reply(`✏️ Yangilandi (update): ${JSON.stringify(res)}`);
});

bot.command('deleteproduct', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ Faqat admin uchun.');
  const id = ctx.message.text.split(/\s+/)[1];
  if (!id) return ctx.reply('Format: /deleteproduct id');
  const res = await api(`/products/${id}`, { method: 'DELETE' });
  ctx.reply(`🗑 O'chirildi (delete): ${res ? res.title : id}`);
});

// ---------- Matn: qidiruv ----------
bot.on('text', async (ctx) => {
  const state = searchState.get(ctx.from.id);
  if (state && state.waiting) {
    const q = ctx.message.text.trim().toLowerCase();
    const all = await getProducts();
    const results = all.filter(
      (p) => uzName(p).toLowerCase().includes(q) || p.title.toLowerCase().includes(q)
    );
    searchState.set(ctx.from.id, { waiting: false, results });
    return showList(ctx, 's', 0, `🔍 "${ctx.message.text}"`);
  }
  return ctx.reply('Menyudan foydalaning yoki /help yozing.', mainMenu);
});

bot.catch((err, ctx) => {
  console.error('Bot xatosi:', err);
  ctx.reply("⚠️ Xatolik yuz berdi. Qayta urinib ko'ring.").catch(() => {});
});

// ---------- Express (health + oddiy API) ----------
const app = express();
app.get('/', (req, res) => res.send('Store bot ishlayapti ✅'));
app.get('/api/products', async (req, res) => {
  try {
    res.json(await getProducts());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.listen(PORT, () => console.log(`Express ${PORT}-portda`));

bot.launch().then(() => console.log('Bot ishga tushdi 🚀'));
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));