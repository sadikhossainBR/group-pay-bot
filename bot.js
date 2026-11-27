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

const pendingResetConfirmations = new Map();
const pendingWinnerResetConfirmations = new Map();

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
  const data = readJson(USERS_FILE, []);
  return Array.isArray(data) ? data : [];
}

function writeUsers(users) {
  writeJson(USERS_FILE, users);
}

function readWinners() {
  const data = readJson(WINNERS_FILE, []);
  return Array.isArray(data) ? data : [];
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

// /accounts - Show all accounts, account numbers, amounts, and due dates
bot.command("accounts", async (ctx) => {
  const users = readUsers();
  if (!users.length) {
    return ctx.reply("No member accounts found.");
  }

  const lines = users.map((u) => {
    const paid = getPaidAmount(u);
    const target = Number(u.amount || 0);
    const rem = getRemaining(u);
    const dueText = u.dueDate ? `${u.dueDate}${u.eventTime ? ` ${u.eventTime}` : ""}` : "No due date";
    const accText = u.account ? ` | Acc: ${u.account}` : "";
    return `- ${u.name} (${formatMention(u)})${accText}: Paid ${paid}/${target} | Left: ${rem} | Due: ${dueText}`;
  });

  await ctx.reply(lines.join("\n"));
});

// /pending - Show members with pending payments
bot.command("pending", async (ctx) => {
  const users = readUsers();
  const pendingUsers = users.filter((u) => getRemaining(u) > 0);

  if (!pendingUsers.length) {
    return ctx.reply("No pending payments! Everyone is settled.");
  }

  const lines = pendingUsers.map((u) => {
    const paid = getPaidAmount(u);
    const target = Number(u.amount || 0);
    const rem = getRemaining(u);
    const dueText = u.dueDate ? `${u.dueDate}${u.eventTime ? ` ${u.eventTime}` : ""}` : "No due date";
    return `- ${u.name} (${formatMention(u)}): Left ${rem} (Paid ${paid}/${target}) | Due: ${dueText}`;
  });

  await ctx.reply(`Pending Payments (${pendingUsers.length}):\n${lines.join("\n")}`);
});

// /total - Show payment totals and summary
bot.command("total", async (ctx) => {
  const users = readUsers();
  if (!users.length) {
    return ctx.reply("No member accounts found.");
  }

  let totalTarget = 0;
  let totalPaid = 0;
  let totalRemaining = 0;
  let paidCount = 0;

  for (const u of users) {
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

  await ctx.reply(
    [
      "Payment Summary:",
      `Members settled: ${paidCount}/${users.length}`,
      `Total target: ${totalTarget}`,
      `Total collected: ${totalPaid}`,
      `Total remaining: ${totalRemaining}`
    ].join("\n")
  );
});

// /due - Set or update a due date and event time
bot.command("due", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.reply("Only the bot owner can use /due.");
  }

  savedGroupId = ctx.chat ? ctx.chat.id : savedGroupId;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const nameOrUser = parts[1] || "";
  const newDate = parts[2] || "";
  const eventTime = parts[3] || "";

  if (!nameOrUser || !newDate) {
    return ctx.reply("Type: /due username YYYY-MM-DD [HH:MM] (example: /due rahim_user 2026-11-26 18:00)");
  }

  if (!parseIsoDateUtc(newDate)) {
    return ctx.reply("Please use YYYY-MM-DD date format (example: 2026-11-26).");
  }

  const parsedTime = eventTime ? parseTimeString(eventTime) : null;
  if (eventTime && !parsedTime) {
    return ctx.reply("Please use HH:MM 24-hour time format (example: 18:00).");
  }

  const users = readUsers();
  const person = findUser(users, nameOrUser);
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

// /event - View or set event date and time
bot.command("event", async (ctx) => {
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length === 1) {
    const ev = readEvent();
    return ctx.reply(
      `Event: ${ev.title || "Group Event"}\nDate: ${ev.date || "Not set"}\nTime: ${ev.time || "Not set"}`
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
    return ctx.reply("Usage:\n/event\n/event YYYY-MM-DD [HH:MM] [Title]");
  }

  createBackup("before-event");
  const current = readEvent();
  const updated = {
    title: newTitle || current.title || "Monthly Group Event",
    date: newDate,
    time: maybeTime || ""
  };
  writeEvent(updated);

  await ctx.reply(
    `Event updated:\nTitle: ${updated.title}\nDate: ${updated.date}\nTime: ${updated.time || "Not set"}`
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
  writeUsers(users);

  const rem = getRemaining(person);
  await ctx.reply(
    `Updated ${person.name} (${formatMention(person)}): Paid ${nextPaid}/${target} | Left: ${rem}`
  );
});

// /adduser - Regular users can add a name; owner can also set amount, due date, and account number
bot.command("adduser", async (ctx) => {
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const name = parts[1] || "";

  if (!name) {
    return ctx.reply(
      isOwner(ctx)
        ? "Type: /adduser Name username amount [YYYY-MM-DD] [account_number]\nExample: /adduser Rahim rahim_user 10000 2026-11-26 1911830256827"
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
  const amount = parts[3] !== undefined ? Number(parts[3]) : 0;
  const dueDate = parts[4] && parseIsoDateUtc(parts[4]) ? parts[4] : "";
  const account = dueDate ? (parts[5] || "") : (parts[4] || "");

  if (Number.isNaN(amount) || amount < 0) {
    return ctx.reply("Amount must be a valid number (0 or greater).");
  }

  if (parts[4] && !dueDate && /^\d{4}-\d{2}-\d{2}$/.test(parts[4])) {
    return ctx.reply("Due date must use YYYY-MM-DD format (example: 2026-11-26).");
  }

  let person = findUser(users, username) || findUser(users, name);
  createBackup("before-adduser");

  if (person) {
    person.name = name;
    person.username = username;
    person.amount = amount;
    if (dueDate) person.dueDate = dueDate;
    if (account) person.account = account;
    person.overdueDays = getDaysAfterEvent(person.dueDate, person.eventTime);
  } else {
    person = {
      name,
      username,
      account,
      amount,
      paid: 0,
      amountPaid: 0,
      dueDate,
      eventTime: "",
      overdueDays: dueDate ? getDaysAfterEvent(dueDate, "") : 0
    };
    users.push(person);
  }

  writeUsers(users);
  await ctx.reply(
    `Saved member ${person.name} (@${person.username})${person.account ? ` | Acc: ${person.account}` : ""} — Amount: ${person.amount}${person.dueDate ? ` | Due: ${person.dueDate}` : ""}`
  );
});

// /deluser - Owner/Admin only: delete a member from users.json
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

  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const newDueDate = parts[1] || "";

  if (newDueDate && !parseIsoDateUtc(newDueDate)) {
    return ctx.reply("Usage: /reset [YYYY-MM-DD]\nExample: /reset 2026-12-25");
  }

  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pendingResetConfirmations.set(token, {
    newDueDate,
    expiresAt: Date.now() + 5 * 60 * 1000
  });

  await ctx.reply(
    `Reset all member paid amounts to 0 for a new month${newDueDate ? ` (new due date: ${newDueDate})` : ""}?`,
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
    if (pending.newDueDate) {
      u.dueDate = pending.newDueDate;
    }
    u.overdueDays = getDaysAfterEvent(u.dueDate, u.eventTime);
  }

  writeUsers(users);
  await ctx.answerCbQuery("Payments reset!");
  await ctx.editMessageText(
    `Payment list reset to 0 for ${users.length} member(s)${pending.newDueDate ? ` | Due date set to ${pending.newDueDate}` : ""}.`
  );
});

bot.action(/^cancel_reset:(.+)$/, async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  pendingResetConfirmations.delete(ctx.match[1]);
  await ctx.answerCbQuery("Cancelled.");
  await ctx.editMessageText("Payment reset cancelled.");
});

// /winner - Set monthly winner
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

    const winners = readWinners();
    createBackup("before-winner");

    const entry = {
      month,
      name: displayName,
      username: cleanUsername,
      note,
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
    await ctx.reply(
      `Monthly winner for ${month} set to ${displayName}${cleanUsername ? ` (@${cleanUsername})` : ""}${note ? ` — ${note}` : ""}${matchStatus}.`
    );
  } catch (err) {
    console.error("Error in /winner:", err);
    await ctx.reply(`Failed to set winner: ${err.message}`);
  }
});

// /winners - View monthly winners
bot.command("winners", async (ctx) => {
  const winners = readWinners();
  if (!winners.length) {
    return ctx.reply("No monthly winners recorded yet.");
  }

  const lines = winners.map((w) => {
    const handle = w.username ? ` (@${String(w.username).replace(/^@/, "")})` : "";
    const notePart = w.note ? ` — ${w.note}` : "";
    return `- ${w.month || "Unknown"}: ${w.name || "Member"}${handle}${notePart}`;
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

// /callout - Trigger callout menu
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
