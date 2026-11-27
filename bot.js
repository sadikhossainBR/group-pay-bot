const http = require("http");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { Telegraf, Markup } = require("telegraf");

const BOT_TOKEN = process.env.BOT_TOKEN || "7959668090:AAF95n32EM7ZDMg8_EKD3XnBk7B4PWpeVy0";
const OWNER_ID = Number(process.env.OWNER_ID || "1114602155");
const PORT = Number(process.env.PORT || "10000");

if (!process.env.TZ) {
  process.env.TZ = "Asia/Dhaka";
}

const DATA_DIR = __dirname;
const DB_FILE = path.join(DATA_DIR, "bot.db");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const WINNERS_FILE = path.join(DATA_DIR, "winners.json");
const EVENT_FILE = path.join(DATA_DIR, "event.json");
const BACKUPS_DIR = path.join(DATA_DIR, "backups");
const PROOFS_DIR = path.join(DATA_DIR, "proofs");

const pendingResetConfirmations = new Map();
const pendingWinnerResetConfirmations = new Map();

let db;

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

function getTodayIsoLocal() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function initDb() {
  ensureDirs();
  db = new DatabaseSync(DB_FILE);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      username TEXT DEFAULT '',
      account TEXT DEFAULT '',
      amount REAL DEFAULT 0,
      paid REAL DEFAULT 0,
      amountPaid REAL DEFAULT 0,
      paidStatus INTEGER DEFAULT 0,
      dueDate TEXT DEFAULT '',
      eventTime TEXT DEFAULT '',
      overdueDays INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS winners (
      month TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT DEFAULT '',
      note TEXT DEFAULT '',
      eventDate TEXT DEFAULT '',
      overallTarget REAL DEFAULT 0,
      overallCollected REAL DEFAULT 0,
      overallRemaining REAL DEFAULT 0,
      setAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS event_info (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      title TEXT NOT NULL,
      date TEXT DEFAULT '',
      time TEXT DEFAULT ''
    );
  `);

  // Safe migration if winners table existed before new columns were added
  const winnerCols = db.prepare("PRAGMA table_info(winners)").all().map((c) => c.name);
  if (!winnerCols.includes("eventDate")) {
    db.exec("ALTER TABLE winners ADD COLUMN eventDate TEXT DEFAULT ''");
  }
  if (!winnerCols.includes("overallTarget")) {
    db.exec("ALTER TABLE winners ADD COLUMN overallTarget REAL DEFAULT 0");
  }
  if (!winnerCols.includes("overallCollected")) {
    db.exec("ALTER TABLE winners ADD COLUMN overallCollected REAL DEFAULT 0");
  }
  if (!winnerCols.includes("overallRemaining")) {
    db.exec("ALTER TABLE winners ADD COLUMN overallRemaining REAL DEFAULT 0");
  }

  const userCount = db.prepare("SELECT COUNT(*) AS cnt FROM users").get().cnt;
  if (userCount === 0) {
    const legacyUsers = readJson(USERS_FILE, []);
    if (Array.isArray(legacyUsers) && legacyUsers.length > 0) {
      writeUsers(legacyUsers);
    }
  }

  const winnerCount = db.prepare("SELECT COUNT(*) AS cnt FROM winners").get().cnt;
  if (winnerCount === 0) {
    const legacyWinners = readJson(WINNERS_FILE, []);
    if (Array.isArray(legacyWinners) && legacyWinners.length > 0) {
      writeWinners(legacyWinners);
    }
  }

  const evRow = db.prepare("SELECT id FROM event_info WHERE id = 1").get();
  if (!evRow) {
    const legacyEvent = readJson(EVENT_FILE, {
      title: "Monthly Group Event",
      date: "",
      time: ""
    });
    writeEvent(legacyEvent);
  }
}

function readUsers() {
  return db.prepare("SELECT * FROM users ORDER BY id ASC").all().map((r) => ({
    ...r,
    paidStatus: Boolean(r.paidStatus)
  }));
}

function writeUsers(users) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM users").run();
    const insert = db.prepare(`
      INSERT INTO users (
        name, username, account, amount, paid, amountPaid, paidStatus, dueDate, eventTime, overdueDays
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const u of users || []) {
      const paidVal = Number(u.paid ?? u.amountPaid ?? 0);
      const targetVal = Number(u.amount ?? 0);
      const statusInt = u.paidStatus ?? (targetVal > 0 && paidVal >= targetVal) ? 1 : 0;
      insert.run(
        String(u.name || "Member"),
        String(u.username || ""),
        String(u.account || ""),
        targetVal,
        paidVal,
        paidVal,
        statusInt,
        String(u.dueDate || ""),
        String(u.eventTime || ""),
        Number(u.overdueDays || 0)
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function readWinners() {
  return db
    .prepare(
      "SELECT month, name, username, note, eventDate, overallTarget, overallCollected, overallRemaining, setAt FROM winners ORDER BY month ASC"
    )
    .all();
}

function writeWinners(winners) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM winners").run();
    const insert = db.prepare(`
      INSERT INTO winners (
        month, name, username, note, eventDate, overallTarget, overallCollected, overallRemaining, setAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const w of winners || []) {
      if (!w || !w.month) continue;
      insert.run(
        String(w.month),
        String(w.name || "Member"),
        String(w.username || ""),
        String(w.note || ""),
        String(w.eventDate || ""),
        Number(w.overallTarget || 0),
        Number(w.overallCollected || 0),
        Number(w.overallRemaining || 0),
        String(w.setAt || new Date().toISOString())
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function readEvent() {
  const row = db.prepare("SELECT title, date, time FROM event_info WHERE id = 1").get();
  return row || {
    title: "Monthly Group Event",
    date: "",
    time: ""
  };
}

function writeEvent(ev) {
  db.prepare(`
    INSERT INTO event_info (id, title, date, time)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      date = excluded.date,
      time = excluded.time
  `).run(
    String(ev.title || "Monthly Group Event"),
    String(ev.date || ""),
    String(ev.time || "")
  );
}

function createBackup(tag = "snapshot") {
  ensureDirs();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const folder = path.join(BACKUPS_DIR, `${stamp}_${tag}`);
  fs.mkdirSync(folder, { recursive: true });

  fs.writeFileSync(path.join(folder, "users.json"), JSON.stringify(readUsers(), null, 2), "utf8");
  fs.writeFileSync(path.join(folder, "winners.json"), JSON.stringify(readWinners(), null, 2), "utf8");
  fs.writeFileSync(path.join(folder, "event.json"), JSON.stringify(readEvent(), null, 2), "utf8");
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

function getPaidAmount(user) {
  if (typeof user.paid === "number") return user.paid;
  if (typeof user.amountPaid === "number") return user.amountPaid;
  return Number(user.paid || user.amountPaid || 0);
}

function getRemaining(user) {
  const target = Number(user.amount || 0);
  const paid = getPaidAmount(user);
  return Math.max(0, target - paid);
}

function getPaymentSummary(users) {
  let totalTarget = 0;
  let totalPaid = 0;
  let totalRemaining = 0;
  let paidCount = 0;

  for (const u of users || []) {
    const target = Number(u.amount || 0);
    const paid = getPaidAmount(u);
    const rem = getRemaining(u);
    totalTarget += target;
    totalPaid += paid;
    totalRemaining += rem;
    if (target > 0 && rem === 0) {
      paidCount += 1;
    }
  }

  return {
    totalUsers: (users || []).length,
    paidCount,
    totalTarget,
    totalPaid,
    totalRemaining
  };
}

// Finds the reference event/winner declaration date (no per-user due date required)
function getActiveEventAnchorDate() {
  const ev = readEvent();
  if (ev && ev.date && parseIsoDateUtc(ev.date)) {
    return ev.date;
  }
  const winners = readWinners();
  if (winners.length > 0) {
    const latest = winners[winners.length - 1];
    if (latest && latest.eventDate && parseIsoDateUtc(latest.eventDate)) {
      return latest.eventDate;
    }
    if (latest && latest.setAt) {
      const isoFromSetAt = String(latest.setAt).slice(0, 10);
      if (parseIsoDateUtc(isoFromSetAt)) return isoFromSetAt;
    }
  }
  return "";
}

// Counts days elapsed AFTER the event/winner declaration date
function getDaysAfterEvent(anchorDateOverride) {
  const anchor = anchorDateOverride || getActiveEventAnchorDate();
  const parsed = parseIsoDateUtc(anchor);
  if (!parsed) return 0;

  const todayLocal = parseIsoDateUtc(getTodayIsoLocal());
  if (!todayLocal) return 0;

  const diffDays = Math.floor((todayLocal.getTime() - parsed.getTime()) / 86400000);
  return diffDays > 0 ? diffDays : 0;
}

function syncOverdueDays(users, persist = true) {
  const days = getDaysAfterEvent();
  let changed = 0;
  for (const u of users) {
    const effectiveDays = getRemaining(u) > 0 ? days : 0;
    if (u.overdueDays !== effectiveDays) {
      u.overdueDays = effectiveDays;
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

  const anchorDate = getActiveEventAnchorDate();
  const daysAfter = getDaysAfterEvent(anchorDate);
  const mentions = targets.map(formatMention).join(" ");

  const dayLines = targets
    .map((u) => {
      const rem = getRemaining(u);
      const remText = u.amount > 0 ? ` | Left: ${rem}` : "";
      const dayLabel =
        daysAfter > 0
          ? `${daysAfter} day${daysAfter === 1 ? "" : "s"} after event`
          : anchorDate
            ? `Event day (${anchorDate})`
            : "Unpaid";
      return `- ${u.name} (${dayLabel}${remText})`;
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

function findUser(users, query) {
  const clean = String(query || "").replace(/^@/, "").trim().toLowerCase();
  if (!clean || !Array.isArray(users)) return null;

  const exact = users.find(
    (u) =>
      (u.username && String(u.username).replace(/^@/, "").trim().toLowerCase() === clean) ||
      (u.name && String(u.name).trim().toLowerCase() === clean)
  );
  if (exact) return exact;

  const partialMatches = users.filter(
    (u) => u.name && String(u.name).toLowerCase().includes(clean)
  );
  return partialMatches.length === 1 ? partialMatches[0] : null;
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

// /accounts - Show all accounts, account numbers, and amounts (no due date required)
bot.command("accounts", async (ctx) => {
  const users = readUsers();
  if (!users.length) {
    return ctx.reply("No member accounts found.");
  }

  syncOverdueDays(users, false);
  const lines = users.map((u) => {
    const paid = getPaidAmount(u);
    const target = Number(u.amount || 0);
    const rem = getRemaining(u);
    const accText = u.account ? ` | Acc: ${u.account}` : "";
    const overdueText = rem > 0 && u.overdueDays > 0 ? ` | Overdue: ${u.overdueDays}d` : "";
    return `- ${u.name} (${formatMention(u)})${accText}: Paid ${paid}/${target} | Left: ${rem}${overdueText}`;
  });

  await ctx.reply(lines.join("\n"));
});

// /pending - Show members with pending payments and days past event declaration
bot.command("pending", async (ctx) => {
  const users = readUsers();
  const pendingUsers = users.filter((u) => getRemaining(u) > 0);

  if (!pendingUsers.length) {
    return ctx.reply("No pending payments! Everyone is settled.");
  }

  const daysAfter = getDaysAfterEvent();
  const lines = pendingUsers.map((u) => {
    const paid = getPaidAmount(u);
    const target = Number(u.amount || 0);
    const rem = getRemaining(u);
    const dayText = daysAfter > 0 ? ` | ${daysAfter}d after event` : "";
    return `- ${u.name} (${formatMention(u)}): Left ${rem} (Paid ${paid}/${target})${dayText}`;
  });

  await ctx.reply(`Pending Payments (${pendingUsers.length}):\n${lines.join("\n")}`);
});

// /total - Show overall payment totals and summary
bot.command("total", async (ctx) => {
  const users = readUsers();
  if (!users.length) {
    return ctx.reply("No member accounts found.");
  }

  const summary = getPaymentSummary(users);
  const daysAfter = getDaysAfterEvent();

  await ctx.reply(
    [
      "Overall Payment Summary:",
      `Members settled: ${summary.paidCount}/${summary.totalUsers}`,
      `Overall target: ${summary.totalTarget}`,
      `Overall collected: ${summary.totalPaid}`,
      `Overall remaining: ${summary.totalRemaining}`,
      `Days after event: ${daysAfter}`
    ].join("\n")
  );
});

// /event - View or set event date/title (starts post-event overdue count)
bot.command("event", async (ctx) => {
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length === 1) {
    const ev = readEvent();
    const daysAfter = getDaysAfterEvent(ev.date);
    return ctx.reply(
      `Event: ${ev.title || "Group Event"}\nEvent Date: ${ev.date || "Not set"}\nDays After Event: ${daysAfter}`
    );
  }

  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can update the event.");
  }

  const newDate = parts[1] || "";
  const maybeTime = parts[2] && parseTimeString(parts[2]) ? parseTimeString(parts[2]).formatted : "";
  const titleStartIndex = maybeTime ? 3 : 2;
  const newTitle = parts.slice(titleStartIndex).join(" ").trim();

  if (!parseIsoDateUtc(newDate)) {
    return ctx.reply("Usage:\n/event\n/event YYYY-MM-DD [Title]");
  }

  createBackup("before-event");
  const current = readEvent();
  const updated = {
    title: newTitle || current.title || "Monthly Group Event",
    date: newDate,
    time: maybeTime || ""
  };
  writeEvent(updated);

  const users = readUsers();
  syncOverdueDays(users, true);

  await ctx.reply(
    `Event declared/updated:\nTitle: ${updated.title}\nEvent Date: ${updated.date}\nDays After Event: ${getDaysAfterEvent(updated.date)}`
  );
});

// /paid - Mark payment as paid (accepts from sender's Telegram username or specified username)
bot.command("paid", async (ctx) => {
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const senderUsername = (ctx.from && ctx.from.username) || "";
  const senderFirstName = (ctx.from && ctx.from.first_name) || "";
  const users = readUsers();

  let person = null;
  let rawAmount;

  if (parts.length === 1) {
    person = findUser(users, senderUsername) || findUser(users, senderFirstName);
    if (!person) {
      return ctx.reply(
        senderUsername
          ? `No account found for @${senderUsername}. Ask the admin or use /adduser first.`
          : "Your Telegram account does not have a @username set. Please set a Telegram username or ask the admin."
      );
    }
  } else if (isOwner(ctx)) {
    const maybeUser = findUser(users, parts[1]);
    if (maybeUser) {
      person = maybeUser;
      rawAmount = parts[2];
    } else if (!Number.isNaN(Number(parts[1]))) {
      person = findUser(users, senderUsername) || findUser(users, senderFirstName);
      rawAmount = parts[1];
      if (!person) {
        return ctx.reply(
          senderUsername
            ? `No account found for @${senderUsername}.`
            : "Your Telegram account does not have a @username set."
        );
      }
    } else {
      return ctx.reply("User not found.");
    }
  } else {
    person = findUser(users, senderUsername) || findUser(users, senderFirstName);
    if (!person) {
      return ctx.reply(
        senderUsername
          ? `No account found for @${senderUsername}. Ask the admin or use /adduser first.`
          : "Your Telegram account does not have a @username set."
      );
    }
    if (!Number.isNaN(Number(parts[1]))) {
      rawAmount = parts[1];
    } else {
      return ctx.reply("You can only mark your own payment using /paid or /paid [amount].");
    }
  }

  const target = Number(person.amount || 0);
  const currentPaid = getPaidAmount(person);

  let nextPaid;
  if (rawAmount !== undefined) {
    const addAmt = Number(rawAmount);
    if (Number.isNaN(addAmt) || addAmt <= 0) {
      return ctx.reply("Please enter a valid positive payment amount.");
    }
    nextPaid = currentPaid + addAmt;
  } else {
    nextPaid = target > 0 ? target : currentPaid;
  }

  createBackup("before-paid");
  person.paid = nextPaid;
  person.amountPaid = nextPaid;
  person.paidStatus = target > 0 ? nextPaid >= target : true;
  person.overdueDays = getRemaining(person) > 0 ? getDaysAfterEvent() : 0;
  writeUsers(users);

  const rem = getRemaining(person);
  await ctx.reply(
    `Updated ${person.name} (${formatMention(person)}): Paid ${nextPaid}/${target} | Left: ${rem}`
  );
});

// /adduser - Regular users can add a name; owner can also set amount and account number (no due date required)
bot.command("adduser", async (ctx) => {
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const name = parts[1] || "";

  if (!name) {
    return ctx.reply(
      isOwner(ctx)
        ? "Type: /adduser Name username amount [account_number]\nExample: /adduser Rahim rahim_user 10000 1911830256827"
        : "Type: /adduser YourName [account_number]\nExample: /adduser Rahim 1911830256827"
    );
  }

  const senderUsername = (ctx.from && ctx.from.username) || (ctx.from && ctx.from.first_name) || name;
  const users = readUsers();

  if (!isOwner(ctx)) {
    const username = (parts[2] && !/^\d+$/.test(parts[2]) ? parts[2] : senderUsername).replace(/^@/, "");
    const account = parts[2] && /^\d+$/.test(parts[2]) ? parts[2] : (parts[3] || "");

    let person = findUser(users, username) || findUser(users, name);
    createBackup("before-adduser");

    if (person) {
      person.name = name;
      if (account) person.account = account;
    } else {
      person = {
        name,
        username,
        account,
        amount: 0,
        paid: 0,
        amountPaid: 0,
        dueDate: "",
        eventTime: "",
        overdueDays: 0
      };
      users.push(person);
    }

    writeUsers(users);
    return ctx.reply(
      `Added member ${person.name} (@${person.username})${person.account ? ` | Acc: ${person.account}` : ""}.`
    );
  }

  const username = (parts[2] || senderUsername).replace(/^@/, "");
  const amount = parts[3] !== undefined && !Number.isNaN(Number(parts[3])) ? Number(parts[3]) : 0;
  const account =
    parts[4] ||
    (parts[3] !== undefined && Number.isNaN(Number(parts[3])) ? parts[3] : "");

  if (Number.isNaN(amount) || amount < 0) {
    return ctx.reply("Amount must be a valid number (0 or greater).");
  }

  let person = findUser(users, username) || findUser(users, name);
  createBackup("before-adduser");

  if (person) {
    person.name = name;
    person.username = username;
    person.amount = amount;
    if (account) person.account = account;
    person.overdueDays = getRemaining(person) > 0 ? getDaysAfterEvent() : 0;
  } else {
    person = {
      name,
      username,
      account,
      amount,
      paid: 0,
      amountPaid: 0,
      dueDate: "",
      eventTime: "",
      overdueDays: 0
    };
    users.push(person);
  }

  writeUsers(users);
  await ctx.reply(
    `Saved member ${person.name} (@${person.username})${person.account ? ` | Acc: ${person.account}` : ""} — Amount: ${person.amount}`
  );
});

// /deluser - Owner/Admin only: delete a member from users
bot.command("deluser", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner/admin can delete members.");
  }

  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const query = parts[1] || "";
  if (!query) {
    return ctx.reply("Type: /deluser username_or_name (example: /deluser kuku_kuku)");
  }

  const users = readUsers();
  const target = findUser(users, query);
  if (!target) {
    return ctx.reply("User not found.");
  }

  createBackup("before-deluser");
  const filtered = users.filter((u) => u !== target);
  writeUsers(filtered);

  await ctx.reply(`Deleted ${target.name} (${formatMention(target)}) from accounts.`);
});

// /reset - Owner/Admin only: reset paid amounts for a new month
bot.command("reset", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner/admin can reset the payment list.");
  }

  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pendingResetConfirmations.set(token, {
    expiresAt: Date.now() + 5 * 60 * 1000
  });

  await ctx.reply(
    "Reset all member paid amounts to 0 for a new month?",
    Markup.inlineKeyboard([
      [Markup.button.callback("Confirm Reset Payments", `confirm_reset:${token}`)],
      [Markup.button.callback("Cancel", `cancel_reset:${token}`)]
    ])
  );
});

bot.action(/^confirm_reset:(.+)$/, async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const token = ctx.match[1];
  const pending = pendingResetConfirmations.get(token);
  pendingResetConfirmations.delete(token);

  if (!pending || Date.now() > pending.expiresAt) {
    await ctx.answerCbQuery("Reset request expired.", { show_alert: true });
    return ctx.editMessageText("Reset request expired. Run /reset again if needed.");
  }

  createBackup("before-reset");
  const users = readUsers();

  for (const u of users) {
    u.paid = 0;
    u.amountPaid = 0;
    u.paidStatus = false;
    u.overdueDays = getDaysAfterEvent();
  }

  writeUsers(users);
  await ctx.answerCbQuery("Payments reset!");
  await ctx.editMessageText(`Payment list reset to 0 for ${users.length} member(s).`);
});

bot.action(/^cancel_reset:(.+)$/, async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  pendingResetConfirmations.delete(ctx.match[1]);
  await ctx.answerCbQuery("Cancelled.");
  await ctx.editMessageText("Payment reset cancelled.");
});

// /winner - Declare monthly winner, record event/declaration date, and show overall amount + unpaid overdue status
bot.command("winner", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can set the monthly winner.");
  }

  try {
    const parts = (ctx.message.text || "").trim().split(/\s+/);
    const query = parts[1] || "";
    if (!query) {
      return ctx.reply("Type: /winner username [YYYY-MM] [Note]\nExample: /winner rahim_user 2026-11");
    }

    const users = readUsers();
    const person = findUser(users, query);
    const fallbackClean = String(query).replace(/^@/, "").trim();
    const displayName = person && person.name ? String(person.name) : fallbackClean;
    const cleanUsername =
      person &&
      person.username !== undefined &&
      person.username !== null &&
      String(person.username).trim() !== ""
        ? String(person.username).replace(/^@/, "").trim()
        : fallbackClean;

    let month = getMonthFolder();
    let noteStartIdx = 2;
    if (parts[2] && /^\d{4}-\d{2}$/.test(parts[2])) {
      month = parts[2];
      noteStartIdx = 3;
    }
    const note = parts.slice(noteStartIdx).join(" ").trim();

    const currentEvent = readEvent();
    const declarationDate =
      currentEvent && currentEvent.date && parseIsoDateUtc(currentEvent.date)
        ? currentEvent.date
        : getTodayIsoLocal();

    // Update event date to declaration date if not already set so overdue days count after event declaration
    if (!currentEvent || !currentEvent.date) {
      writeEvent({
        title: (currentEvent && currentEvent.title) || `${month} Event`,
        date: declarationDate,
        time: (currentEvent && currentEvent.time) || ""
      });
    }

    const summary = getPaymentSummary(users);
    const unpaidUsers = users.filter((u) => getRemaining(u) > 0);
    const daysAfter = getDaysAfterEvent(declarationDate);
    syncOverdueDays(users, true);

    const winners = readWinners();
    createBackup("before-winner");

    const entry = {
      month,
      name: displayName,
      username: cleanUsername,
      note,
      eventDate: declarationDate,
      overallTarget: summary.totalTarget,
      overallCollected: summary.totalPaid,
      overallRemaining: summary.totalRemaining,
      setAt: new Date().toISOString()
    };

    const existingIdx = winners.findIndex((w) => w && w.month === month);
    if (existingIdx >= 0) {
      winners[existingIdx] = entry;
    } else {
      winners.push(entry);
    }

    writeWinners(winners);

    const matchStatus = person ? "" : " (not in /accounts list)";
    const unpaidLines =
      unpaidUsers.length > 0
        ? unpaidUsers.map((u) => {
            const rem = getRemaining(u);
            const dayNote = daysAfter > 0 ? `${daysAfter}d after event` : "0d after event";
            return `  • ${u.name}: Left ${rem} (${dayNote})`;
          })
        : ["  • None — all paid"];

    await ctx.reply(
      [
        `Monthly Winner (${month}): ${displayName}${cleanUsername ? ` (@${cleanUsername})` : ""}${note ? ` — ${note}` : ""}${matchStatus}`,
        `Event Date: ${declarationDate} | Days After Event: ${daysAfter}`,
        `Overall Amount: Collected ${summary.totalPaid}/${summary.totalTarget} | Left: ${summary.totalRemaining}`,
        `Unpaid (${unpaidUsers.length}):`,
        ...unpaidLines
      ].join("\n")
    );
  } catch (err) {
    console.error("Error in /winner:", err);
    await ctx.reply(`Failed to set winner: ${err.message}`);
  }
});

// /winners - View monthly winners and overall amounts
bot.command("winners", async (ctx) => {
  const winners = readWinners();
  if (!winners.length) {
    return ctx.reply("No monthly winners recorded yet.");
  }

  const lines = winners.map((w) => {
    const handle = w.username ? ` (@${String(w.username).replace(/^@/, "")})` : "";
    const notePart = w.note ? ` — ${w.note}` : "";
    const amtPart =
      w.overallTarget !== undefined
        ? ` | Overall: ${w.overallCollected || 0}/${w.overallTarget || 0} (Left: ${w.overallRemaining || 0})`
        : "";
    const datePart = w.eventDate ? ` | Event: ${w.eventDate}` : "";
    return `- ${w.month || "Unknown"}: ${w.name || "Member"}${handle}${notePart}${datePart}${amtPart}`;
  });

  await ctx.reply(`Monthly Winners:\n${lines.join("\n")}`);
});

// /delwinner - Owner only: delete a single month's winner
bot.command("delwinner", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can delete a winner.");
  }

  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const month = parts[1] || "";

  if (!/^\d{4}-\d{2}$/.test(month)) {
    return ctx.reply("Usage: /delwinner YYYY-MM\nExample: /delwinner 2026-11");
  }

  const winners = readWinners();
  const filtered = winners.filter((w) => w && w.month !== month);

  if (filtered.length === winners.length) {
    return ctx.reply(`No winner found for ${month}.`);
  }

  createBackup("before-delwinner");
  writeWinners(filtered);
  await ctx.reply(`Removed monthly winner for ${month}.`);
});

// /resetwinners - Owner only: clear all monthly winners with confirmation
bot.command("resetwinners", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can reset the winners list.");
  }

  const winners = readWinners();
  if (!winners.length) {
    return ctx.reply("Winners list is already empty.");
  }

  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pendingWinnerResetConfirmations.set(token, {
    expiresAt: Date.now() + 5 * 60 * 1000
  });

  await ctx.reply(
    `Clear all ${winners.length} recorded monthly winner(s)?`,
    Markup.inlineKeyboard([
      [Markup.button.callback("Confirm Reset Winners", `confirm_reset_winners:${token}`)],
      [Markup.button.callback("Cancel", `cancel_reset_winners:${token}`)]
    ])
  );
});

bot.action(/^confirm_reset_winners:(.+)$/, async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const token = ctx.match[1];
  const pending = pendingWinnerResetConfirmations.get(token);
  pendingWinnerResetConfirmations.delete(token);

  if (!pending || Date.now() > pending.expiresAt) {
    await ctx.answerCbQuery("Reset request expired.", { show_alert: true });
    return ctx.editMessageText("Winner reset request expired. Run /resetwinners again if needed.");
  }

  createBackup("before-reset-winners");
  writeWinners([]);

  await ctx.answerCbQuery("Winners list cleared!");
  await ctx.editMessageText("All monthly winners have been reset.");
});

bot.action(/^cancel_reset_winners:(.+)$/, async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  pendingWinnerResetConfirmations.delete(ctx.match[1]);
  await ctx.answerCbQuery("Cancelled.");
  await ctx.editMessageText("Winner reset cancelled.");
});

// /callout - Trigger callout menu (overdue after event vs all unpaid)
bot.command("callout", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can trigger /callout.");
  }

  savedGroupId = ctx.chat ? ctx.chat.id : savedGroupId;
  await ctx.reply(
    "Choose who to call out:",
    Markup.inlineKeyboard([
      [Markup.button.callback("Overdue After Event", "callout_past")],
      [Markup.button.callback("All Unpaid", "callout_all")]
    ])
  );
});

bot.action("callout_past", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const users = readUsers();
  const daysAfter = getDaysAfterEvent();
  const targets = users.filter((u) => getRemaining(u) > 0 && daysAfter > 0);

  await ctx.answerCbQuery();
  const msg = buildCalloutMessage(targets);
  if (!msg) {
    return ctx.reply("No post-event overdue unpaid members found yet.");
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

// Delete group text messages that do not start with a command ("/")
bot.on("text", async (ctx, next) => {
  const chatType = ctx.chat && ctx.chat.type;
  if (chatType !== "group" && chatType !== "supergroup") {
    return next();
  }

  if (isOwner(ctx)) {
    return next();
  }

  const text = (ctx.message && ctx.message.text) || "";
  if (text.trim().startsWith("/")) {
    return next();
  }

  try {
    await ctx.deleteMessage();
  } catch (err) {
    console.error("Failed to delete non-command message:", err.message);
  }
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

bot.catch((err, ctx) => {
  console.error(`Bot error for ${ctx.updateType}:`, err);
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
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ status: "ok", uptime: process.uptime() }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("OK");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Health server listening on port ${PORT}`);
});

initDb();
startBotWithRetry();

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason && reason.message ? reason.message : reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err && err.message ? err.message : err);
});

process.once("SIGINT", () => {
  bot.stop("SIGINT");
  if (db) db.close();
  server.close();
});
process.once("SIGTERM", () => {
  bot.stop("SIGTERM");
  if (db) db.close();
  server.close();
});
