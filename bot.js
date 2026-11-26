const http = require("http");
const fs = require("fs");
const path = require("path");
const { Telegraf, Markup } = require("telegraf");

const BOT_TOKEN = process.env.BOT_TOKEN || "7959668090:AAF95n32EM7ZDMg8_EKD3XnBk7B4PWpeVy0";
const OWNER_ID = Number(process.env.OWNER_ID || "1114602155");
const PORT = Number(process.env.PORT || "10000");

if (!process.env.TZ) {
  process.env.TZ = "Asia/Dhaka";
}

const DATA_DIR = __dirname;
const USERS_FILE = path.join(DATA_DIR, "users.json");
const WINNERS_FILE = path.join(DATA_DIR, "winners.json");
const EVENT_FILE = path.join(DATA_DIR, "event.json");
const BACKUPS_DIR = path.join(DATA_DIR, "backups");
const PROOFS_DIR = path.join(DATA_DIR, "proofs");

function ensureDirs() {
  for (const dir of [BACKUPS_DIR, PROOFS_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.error(`Failed reading ${filePath}:`, err.message);
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function readUsers() {
  return readJson(USERS_FILE, []);
}

function writeUsers(users) {
  writeJson(USERS_FILE, users);
}

function readWinners() {
  return readJson(WINNERS_FILE, []);
}

function writeWinners(winners) {
  writeJson(WINNERS_FILE, winners);
}

function readEvent() {
  return readJson(EVENT_FILE, {
    title: "Monthly Group Event",
    date: "",
    time: ""
  });
}

function writeEvent(ev) {
  writeJson(EVENT_FILE, ev);
}

function createBackup(tag = "snapshot") {
  ensureDirs();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const folder = path.join(BACKUPS_DIR, `${stamp}_${tag}`);
  fs.mkdirSync(folder, { recursive: true });

  for (const file of [USERS_FILE, WINNERS_FILE, EVENT_FILE]) {
    if (fs.existsSync(file)) {
      fs.copyFileSync(file, path.join(folder, path.basename(file)));
    }
  }
  return folder;
}

function isOwner(ctx) {
  return ctx.from && Number(ctx.from.id) === OWNER_ID;
}

function formatMention(user) {
  if (user.username) {
    const clean = String(user.username).replace(/^@/, "");
    return `@${clean}`;
  }
  return user.name || "Member";
}

function parseIsoDateUtc(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "").trim())) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt;
}

function parseTimeString(timeStr) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(timeStr || "").trim());
  if (!match) return null;
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
    formatted: `${match[1]}:${match[2]}`
  };
}

function getDaysAfterEvent(dueDate, eventTime) {
  const parsed = parseIsoDateUtc(dueDate);
  if (!parsed) return 0;

  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dueUtc = parsed.getTime();
  const diffDays = Math.floor((todayUtc - dueUtc) / 86400000);

  if (diffDays > 0) return diffDays;
  if (diffDays === 0 && eventTime) {
    const t = parseTimeString(eventTime);
    if (t) {
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      const targetMinutes = t.hour * 60 + t.minute;
      if (nowMinutes > targetMinutes) return 1;
    }
  }
  return 0;
}

function formatEventLabel(user) {
  const datePart = user.dueDate || "No date";
  const timePart = user.eventTime ? ` ${user.eventTime}` : "";
  return `Due: ${datePart}${timePart}`;
}

function getRemaining(user) {
  const target = Number(user.amount || 0);
  const paid = Number(user.paid || 0);
  return Math.max(0, target - paid);
}

function syncOverdueDays(users, persist = true) {
  let changed = 0;
  for (const u of users) {
    const days = getDaysAfterEvent(u.dueDate, u.eventTime);
    if (u.overdueDays !== days) {
      u.overdueDays = days;
      changed += 1;
    }
  }
  if (persist && changed > 0) {
    writeUsers(users);
  }
  return changed;
}

function buildCalloutMessage(targets) {
  if (!targets || targets.length === 0) return null;

  const mentions = targets.map(formatMention).join(" ");
  const dayLines = targets
    .map((u) => {
      const days = getDaysAfterEvent(u.dueDate, u.eventTime);
      const rem = u.amount > 0 ? ` | Left: ${getRemaining(u)}` : "";
      const dayLabel =
        days > 0
          ? `${days} day${days === 1 ? "" : "s"} after event`
          : `${formatEventLabel(u)}`;
      return `- ${u.name} (${dayLabel}${rem})`;
    })
    .join("\n");

  return `${mentions}\nভাই টাকা কি দিবেন ? 😒\n${dayLines}`;
}

function sanitizeFolderName(name) {
  return String(name || "Member")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "_");
}

function getMonthFolder() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

const bot = new Telegraf(BOT_TOKEN);
let savedGroupId = null;

async function safeSendMessage(chatId, text, extra = {}) {
  if (!chatId || !text) return null;
  try {
    return await bot.telegram.sendMessage(chatId, text, extra);
  } catch (err) {
    console.error("Failed sending Telegram message:", err.message);
    return null;
  }
}

bot.use(async (ctx, next) => {
  if (ctx.chat && (ctx.chat.type === "group" || ctx.chat.type === "supergroup")) {
    savedGroupId = ctx.chat.id;
  }
  return next();
});

bot.command("event", async (ctx) => {
  const ev = readEvent();
  await ctx.reply(
    `Event: ${ev.title || "Group Event"}\nDate: ${ev.date || "Not set"}\nTime: ${ev.time || "Not set"}`
  );
});

bot.command("accounts", async (ctx) => {
  const users = readUsers();
  if (!users.length) {
    return ctx.reply("No member accounts found.");
  }

  const lines = users.map((u) => {
    const rem = u.amount > 0 ? ` | Left: ${getRemaining(u)}` : "";
    return `- ${u.name} (${formatMention(u)}): Paid ${u.paid || 0}/${u.amount || 0}${rem}`;
  });

  await ctx.reply(lines.join("\n"));
});

bot.command("due", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can use /due.");
  }

  savedGroupId = ctx.chat ? ctx.chat.id : savedGroupId;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const nameOrUser = (parts[1] || "").replace(/^@/, "").toLowerCase();
  const newDate = parts[2];
  const eventTime = parts[3] || "";

  if (!nameOrUser || !newDate) {
    return ctx.reply("Type: /due username YYYY-MM-DD [HH:MM] (example: /due rahim_user 2026-11-26 [18:00])");
  }

  if (!parseIsoDateUtc(newDate)) {
    return ctx.reply("Please use YYYY-MM-DD date format (example: 2026-11-26).");
  }

  const parsedTime = eventTime ? parseTimeString(eventTime) : null;
  if (eventTime && !parsedTime) {
    return ctx.reply("Please use HH:MM 24-hour time format (example: 18:00).");
  }

  const users = readUsers();
  const person = users.find(
    (u) =>
      (u.username && u.username.toLowerCase() === nameOrUser) ||
      (u.name && u.name.toLowerCase() === nameOrUser)
  );

  if (!person) {
    return ctx.reply("User not found.");
  }

  createBackup("before-due");
  person.dueDate = newDate;
  person.eventTime = parsedTime ? parsedTime.formatted : "";
  syncOverdueDays(users, false);
  writeUsers(users);

  await ctx.reply(
    `Updated due date for ${person.name} to ${person.dueDate}${person.eventTime ? ` at ${person.eventTime}` : ""}.`
  );
});

bot.command("callout", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can trigger /callout.");
  }

  savedGroupId = ctx.chat ? ctx.chat.id : savedGroupId;
  await ctx.reply(
    "Choose who to call out:",
    Markup.inlineKeyboard([
      [Markup.button.callback("Past Due Only", "callout_past")],
      [Markup.button.callback("All Unpaid", "callout_all")]
    ])
  );
});

bot.action("callout_past", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const users = readUsers();
  const targets = users.filter(
    (u) => getRemaining(u) > 0 && getDaysAfterEvent(u.dueDate, u.eventTime) > 0
  );

  await ctx.answerCbQuery();
  const msg = buildCalloutMessage(targets);
  if (!msg) {
    return ctx.reply("No past-due unpaid members found.");
  }

  const targetChatId = savedGroupId || (ctx.chat && ctx.chat.id);
  await safeSendMessage(targetChatId, msg);
});

bot.action("callout_all", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const users = readUsers();
  const targets = users.filter((u) => getRemaining(u) > 0);

  await ctx.answerCbQuery();
  const msg = buildCalloutMessage(targets);
  if (!msg) {
    return ctx.reply("No unpaid members found.");
  }

  const targetChatId = savedGroupId || (ctx.chat && ctx.chat.id);
  await safeSendMessage(targetChatId, msg);
});

bot.on("photo", async (ctx) => {
  const chatType = ctx.chat && ctx.chat.type;
  if (chatType !== "group" && chatType !== "supergroup") return;

  try {
    ensureDirs();
    const photos = ctx.message.photo || [];
    const bestPhoto = photos[photos.length - 1];
    if (!bestPhoto) return;

    const fileLink = await ctx.telegram.getFileLink(bestPhoto.file_id);
    const memberLabel = sanitizeFolderName(
      ctx.from.username || ctx.from.first_name || ctx.from.id
    );
    const memberDir = path.join(PROOFS_DIR, getMonthFolder(), memberLabel);
    fs.mkdirSync(memberDir, { recursive: true });

    const res = await fetch(fileLink.href);
    const arrayBuffer = await res.arrayBuffer();
    const fileName = `${Date.now()}_${bestPhoto.file_unique_id}.jpg`;
    fs.writeFileSync(path.join(memberDir, fileName), Buffer.from(arrayBuffer));
  } catch (err) {
    console.error("Error saving payment proof:", err.message);
  }
});

async function startBotWithRetry(delayMs = 5000) {
  try {
    await bot.launch({ dropPendingUpdates: false });
    console.log("Bot started successfully.");
  } catch (err) {
    console.error(`Failed to launch bot (${err.message}). Retrying in ${delayMs / 1000}s...`);
    setTimeout(() => startBotWithRetry(Math.min(delayMs * 1.5, 30000)), delayMs);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("OK");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Health server listening on port ${PORT}`);
});

ensureDirs();
startBotWithRetry();

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason && reason.message ? reason.message : reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err && err.message ? err.message : err);
});

process.once("SIGINT", () => {
  bot.stop("SIGINT");
  server.close();
});
process.once("SIGTERM", () => {
  bot.stop("SIGTERM");
  server.close();
});
