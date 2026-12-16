import 'dotenv/config';
import express from 'express';
import dns from 'node:dns';
import { Telegraf } from 'telegraf';
import { GoogleGenAI } from '@google/genai';
import { MongoClient } from 'mongodb';

// Lokal kompyuterda DNS muammosi bo'lsa kerak; Railway'da shart emas
if (!process.env.RAILWAY_ENVIRONMENT) {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
}

// Qiymatlardagi ortiqcha bo'sh joy / \r belgilarini olib tashlaymiz
const env = (key) => (process.env[key] || '').trim();

const BOT_TOKEN = env('BOT_TOKEN');
const GEMINI_API_KEY = env('GEMINI_API_KEY');
const MONGODB_URI = env('MONGODB_URI');
const MODEL = env('GEMINI_MODEL') || 'gemini-2.5-flash';
const PORT = Number(env('PORT')) || 3000;
const HISTORY_LIMIT = 20; // AI ga yuboriladigan oxirgi xabarlar soni

// Adminlar: Telegram ID lar, vergul bilan (masalan: 123456789,987654321)
const ADMIN_IDS = env('ADMIN_ID')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter(Boolean);

// ---------- Express (Railway healthcheck) ----------
// MUHIM: server eng birinchi ishga tushadi, MongoDB/bot xatosi bo'lsa ham
// Railway "failed to respond" demaydi, xatoni esa Deploy logs'da ko'rasiz.
const app = express();
app.get('/', (req, res) => res.send('AI chat bot ishlayapti'));
app.get('/health', (req, res) => res.json({ ok: true }));
app.listen(PORT, '0.0.0.0', () => console.log(`Server ${PORT}-portda ishlayapti`));

// Tushunarsiz crash bo'lmasin: xatoni logga yozamiz
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('uncaughtException:', err));

const missing = ['BOT_TOKEN', 'GEMINI_API_KEY', 'MONGODB_URI'].filter((k) => !env(k));
if (missing.length) {
  console.error(`Railway -> Variables bo'limida yo'q: ${missing.join(', ')}`);
  process.exit(1);
}
if (!ADMIN_IDS.length) {
  console.warn("ADMIN_ID berilmagan: admin buyruqlari o'chirilgan");
}

const SYSTEM_PROMPT =
  "Sen Telegram'dagi aqlli yordamchisan. Foydalanuvchi bilan o'zbek tilida " +
  "(u boshqa tilda yozsa, o'sha tilda) qisqa va aniq suhbatlash. " +
  "Oldingi xabarlarni doim hisobga ol: foydalanuvchi qisqa yoki to'liq bo'lmagan " +
  "xabar yozsa (masalan, faqat raqamlar), uni oldingi suhbat kontekstida tushun.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- MongoDB ----------
const mongo = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
let messages;
let users;
try {
  await mongo.connect();
  const db = mongo.db('aichatbot');
  messages = db.collection('messages');
  users = db.collection('users');
  await messages.createIndex({ chatId: 1, createdAt: 1 });
  await users.createIndex({ chatId: 1 }, { unique: true });
  console.log('MongoDB ulandi');
} catch (err) {
  console.error("MongoDB'ga ulanib bo'lmadi:", err.message);
  console.error("Atlas -> Network Access -> 0.0.0.0/0 qo'shilganini va MONGODB_URI to'g'riligini tekshiring");
  process.exit(1);
}

async function getHistory(chatId) {
  const docs = await messages
    .find({ chatId })
    .sort({ createdAt: -1 })
    .limit(HISTORY_LIMIT)
    .toArray();
  // Gemini'da bot roli "assistant" emas, "model" deb nomlanadi
  const history = docs.reverse().map((d) => ({
    role: d.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: d.content }],
  }));
  // Gemini suhbat "user" bilan boshlanishini talab qiladi
  while (history.length && history[0].role !== 'user') history.shift();
  return history;
}

async function saveMessage(chatId, role, content) {
  await messages.insertOne({ chatId, role, content, createdAt: new Date() });
}

async function touchUser(ctx, inc = 0) {
  const now = new Date();
  await users.updateOne(
    { chatId: ctx.chat.id },
    {
      $set: {
        firstName: ctx.from?.first_name || '',
        username: ctx.from?.username || '',
        lastSeen: now,
      },
      $inc: { messageCount: inc },
      $setOnInsert: { createdAt: now, banned: false },
    },
    { upsert: true }
  );
}

// ---------- Gemini ----------
const ai = new GoogleGenAI({
  apiKey: GEMINI_API_KEY,
  vertexai: true,
});



// ---------- Telegram bot ----------
const bot = new Telegraf(BOT_TOKEN);

const isAdmin = (ctx) => ADMIN_IDS.includes(ctx.from?.id);
const reply = (ctx, text) => ctx.reply(String(text).slice(0, 4000));
const getArgs = (ctx) => ctx.message.text.split(/\s+/).slice(1);

// Handler ichidagi kutilmagan xatolar botni yiqitmasin
bot.catch((err, ctx) => {
  console.error(`Bot xatosi (${ctx.updateType}):`, err);
});

// Faqat adminlar uchun buyruq (boshqalarga jim turadi)
function adminCommand(name, handler) {
  bot.command(name, async (ctx) => {
    if (!isAdmin(ctx)) return;
    try {
      await handler(ctx);
    } catch (err) {
      console.error(err);
      await reply(ctx, 'Xatolik: ' + err.message);
    }
  });
}

// Bloklangan foydalanuvchi: hech qanday xabar yoki buyruq ishlamaydi
bot.use(async (ctx, next) => {
  if (ctx.chat && !isAdmin(ctx)) {
    const user = await users.findOne({ chatId: ctx.chat.id });
    if (user?.banned) return ctx.reply('Siz bloklangansiz.');
  }
  return next();
});

bot.start(async (ctx) => {
  await touchUser(ctx);
  await ctx.reply(
    "Salom! Men AI chat botman.\nSavol bering, javob beraman va suhbatni eslab qolaman.\nSuhbatlar saqlanadi.\n\n/clear - suhbat tarixini tozalash"
  );
});

bot.command('clear', async (ctx) => {
  await messages.deleteMany({ chatId: ctx.chat.id });
  await ctx.reply('Suhbat tarixi tozalandi.');
});

// ---------- Admin buyruqlari ----------
adminCommand('admin', (ctx) =>
  reply(
    ctx,
    [
      'Admin buyruqlari:',
      '/stats - statistika',
      '/users - oxirgi 20 ta foydalanuvchi',
      '/history <id> - foydalanuvchi suhbati (oxirgi 10 ta)',
      '/cleanuser <id> - foydalanuvchi tarixini tozalash',
      '/ban <id> - bloklash',
      '/unban <id> - blokdan chiqarish',
      '/broadcast <matn> - hammaga xabar yuborish',
    ].join('\n')
  )
);

adminCommand('stats', async (ctx) => {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const [totalUsers, bannedUsers, totalMessages, todayMessages] = await Promise.all([
    users.countDocuments(),
    users.countDocuments({ banned: true }),
    messages.countDocuments(),
    messages.countDocuments({ createdAt: { $gte: startOfDay } }),
  ]);
  await reply(
    ctx,
    `Statistika:\nFoydalanuvchilar: ${totalUsers}\nBloklanganlar: ${bannedUsers}\nJami xabarlar: ${totalMessages}\nBugungi xabarlar: ${todayMessages}`
  );
});

adminCommand('users', async (ctx) => {
  const list = await users.find().sort({ lastSeen: -1 }).limit(20).toArray();
  if (!list.length) return reply(ctx, "Foydalanuvchilar yo'q");
  const lines = list.map(
    (u) =>
      `${u.chatId} | ${u.firstName || '-'} ${u.username ? '@' + u.username : ''} | ${u.messageCount || 0} xabar${u.banned ? ' | BLOK' : ''}`
  );
  await reply(ctx, lines.join('\n'));
});

adminCommand('history', async (ctx) => {
  const chatId = Number(getArgs(ctx)[0]);
  if (!Number.isFinite(chatId)) return reply(ctx, 'Ishlatilishi: /history <id>');
  const list = await messages
    .find({ chatId })
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray();
  if (!list.length) return reply(ctx, "Xabarlar yo'q");
  const lines = list
    .reverse()
    .map((m) => `${m.role === 'user' ? 'Foydalanuvchi' : 'Bot'}: ${m.content.slice(0, 300)}`);
  await reply(ctx, lines.join('\n\n'));
});

adminCommand('cleanuser', async (ctx) => {
  const chatId = Number(getArgs(ctx)[0]);
  if (!Number.isFinite(chatId)) return reply(ctx, 'Ishlatilishi: /cleanuser <id>');
  const r = await messages.deleteMany({ chatId });
  await reply(ctx, `${r.deletedCount} ta xabar o'chirildi`);
});

adminCommand('ban', async (ctx) => {
  const chatId = Number(getArgs(ctx)[0]);
  if (!Number.isFinite(chatId)) return reply(ctx, 'Ishlatilishi: /ban <id>');
  const r = await users.updateOne({ chatId }, { $set: { banned: true } });
  await reply(ctx, r.matchedCount ? `${chatId} bloklandi` : 'Bunday foydalanuvchi topilmadi');
});

adminCommand('unban', async (ctx) => {
  const chatId = Number(getArgs(ctx)[0]);
  if (!Number.isFinite(chatId)) return reply(ctx, 'Ishlatilishi: /unban <id>');
  const r = await users.updateOne({ chatId }, { $set: { banned: false } });
  await reply(ctx, r.matchedCount ? `${chatId} blokdan chiqarildi` : 'Bunday foydalanuvchi topilmadi');
});

adminCommand('broadcast', async (ctx) => {
  const text = ctx.message.text.replace(/^\/broadcast(@\w+)?\s*/, '').trim();
  if (!text) return reply(ctx, 'Ishlatilishi: /broadcast <matn>');
  const list = await users.find({ banned: { $ne: true } }).toArray();
  await reply(ctx, `${list.length} ta foydalanuvchiga yuborilmoqda...`);
  let sent = 0;
  let failed = 0;
  for (const u of list) {
    try {
      await bot.telegram.sendMessage(u.chatId, text);
      sent++;
    } catch {
      failed++; // masalan, foydalanuvchi botni bloklagan
    }
    await sleep(50); // Telegram limitidan oshmaslik uchun
  }
  await reply(ctx, `Tayyor. Yuborildi: ${sent}, xato: ${failed}`);
});

// ---------- Oddiy matn: AI javob ----------
const lastRequest = new Map(); // har bir foydalanuvchining oxirgi so'rov vaqti

bot.on('text', async (ctx) => {
  const chatId = ctx.chat.id;
  const text = ctx.message.text;

  try {
    // Tezlik cheklovi: 3 soniyada bittadan ko'p so'rov yo'q
    const now = Date.now();
    if (now - (lastRequest.get(chatId) || 0) < 3000) {
      return ctx.reply('Sekinroq yozing, iltimos.');
    }
    lastRequest.set(chatId, now);

    await touchUser(ctx, 1);
    await ctx.sendChatAction('typing');

    const history = await getHistory(chatId);
    const response = await ai.models.generateContent({
      model: MODEL,
      contents: [...history, { role: 'user', parts: [{ text }] }],
      config: { systemInstruction: SYSTEM_PROMPT },
    });

    const answer = response.text?.trim() || 'Javob olinmadi.';

    await saveMessage(chatId, 'user', text);
    await saveMessage(chatId, 'assistant', answer);

    await reply(ctx, answer);

    // Adminga foydalanuvchi xabari va bot javobini yuborish
    for (const adminId of ADMIN_IDS) {
      if (adminId === chatId) continue; // adminning o'z xabari o'ziga qaytmasin
      bot.telegram
        .sendMessage(
          adminId,
          `${ctx.from.first_name || '-'} ${ctx.from.username ? '@' + ctx.from.username : ''} (${chatId}):\n${text}\n\nBot: ${answer}`.slice(0, 4000)
        )
        .catch(() => {});
    }
  } catch (err) {
    console.error(err);
    if (err?.status === 429) {
      return ctx.reply("Hozir so'rovlar ko'p, 1 daqiqadan keyin qayta yozing.");
    }
    await ctx.reply("Xatolik yuz berdi, birozdan keyin qayta urinib ko'ring.");
  }
});

// ---------- Ishga tushirish ----------
// launch() polling davomida tugamaydi, shuning uchun await qilinmaydi.
// Token xato bo'lsa yoki 409 Conflict (bot boshqa joyda ham ishlayapti) bo'lsa logga chiqadi.
bot
  .launch({ dropPendingUpdates: true }, () => console.log('Bot ishga tushdi'))
  .catch((err) => {
    console.error('Botni ishga tushirib bo‘lmadi:', err.message);
    process.exit(1);
  });

let stopping = false;
const shutdown = async (signal) => {
  if (stopping) return;
  stopping = true;
  try {
    bot.stop(signal);
  } catch {
    /* bot hali ishga tushmagan bo'lishi mumkin */
  }
  await mongo.close().catch(() => {});
  process.exit(0);
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));