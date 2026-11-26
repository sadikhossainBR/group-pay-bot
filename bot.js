const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { Telegraf } = require("telegraf");
const cron = require("node-cron");

const BOT_TOKEN = process.env.BOT_TOKEN || "7959668090:AAF95n32EM7ZDMg8_EKD3XnBk7B4PWpeVy0";
const OWNER_ID = Number(process.env.OWNER_ID || 1114602155);
const TIMEZONE = "Asia/Dhaka";

const bot = new Telegraf(BOT_TOKEN);
const filePath = path.join(__dirname, "users.json");
const winnersPath = path.join(__dirname, "winners.json");
const eventPath = path.join(__dirname, "event.json");
const proofsDir = path.join(__dirname, "proofs");
const backupsDir = path.join(__dirname, "backups");

const VALID_COMMANDS = new Set([
  "adduser",
  "accounts",
  "pending",
  "total",
  "summary",
  "due",
  "event",
  "callout",
  "paid",
  "winner",
  "winners",
  "reset"
]);

let savedGroupId = null;

function ensureDirs() {
  fs.mkdirSync(proofsDir, { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });
  if (!fs.existsSync(winnersPath)) {
    fs.writeFileSync(winnersPath, JSON.stringify({}, null, 2));
  }
  if (!fs.existsSync(eventPath)) {
    fs.writeFileSync(eventPath, JSON.stringify({ eventDate: "", eventTime: "" }, null, 2));
  }
}

function getTodayParts() {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const [year, month, day] = formatter.format(new Date()).split("-").map(Number);
  return { year, month, day };
}

function getTodayDateString() {
  const { year, month, day } = getTodayParts();
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function getNowDhakaEpochMs() {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const parts = formatter.formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
  return Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
}

function getCurrentMonthKey() {
  const { year, month } = getTodayParts();
  return `${year}-${String(month).padStart(2, "0")}`;
}

function isValidMonthKey(monthKey) {
  return typeof monthKey === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey.trim());
}

function sanitizeSegment(value, fallback = "unknown") {
  const cleaned = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function readWinners() {
  ensureDirs();
  try {
    const raw = JSON.parse(fs.readFileSync(winnersPath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeWinners(winnersObj) {
  ensureDirs();
  fs.writeFileSync(winnersPath, JSON.stringify(winnersObj, null, 2));
}

function parseIsoDateUtc(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, utcMs };
}

function parseTimeString(timeStr) {
  if (!timeStr || typeof timeStr !== "string") return null;
  const match = timeStr.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return {
    hour,
    minute,
    formatted: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
  };
}

function readEventConfig() {
  ensureDirs();
  try {
    if (fs.existsSync(eventPath)) {
      const parsed = JSON.parse(fs.readFileSync(eventPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        return {
          eventDate: parsed.eventDate || "",
          eventTime: parsed.eventTime || ""
        };
      }
    }
  } catch {
    // Fallback below
  }
  return { eventDate: "", eventTime: "" };
}

function writeEventConfig(cfg) {
  ensureDirs();
  fs.writeFileSync(
    eventPath,
    JSON.stringify(
      {
        eventDate: cfg.eventDate || "",
        eventTime: cfg.eventTime || ""
      },
      null,
      2
    )
  );
}

// Event day is the wheel-spin date. If no time is set, unpaid members count as post-event starting the day AFTER eventDate.
function parseEventDateTime(eventDateStr, eventTimeStr) {
  const datePart = parseIsoDateUtc(eventDateStr);
  if (!datePart) return null;

  let hasExplicitTime = false;
  let hour = 23;
  let minute = 59;
  let second = 59;

  if (eventTimeStr && typeof eventTimeStr === "string") {
    const tPart = parseTimeString(eventTimeStr);
    if (!tPart) return null;
    hasExplicitTime = true;
    hour = tPart.hour;
    minute = tPart.minute;
    second = 0;
  }

  const eventUtcMs = Date.UTC(
    datePart.year,
    datePart.month - 1,
    datePart.day,
    hour,
    minute,
    second
  );

  return {
    ...datePart,
    hasExplicitTime,
    eventUtcMs
  };
}

function isAfterEvent(eventDateStr, eventTimeStr) {
  const ev = parseEventDateTime(eventDateStr, eventTimeStr);
  if (!ev) return false;
  if (!ev.hasExplicitTime) {
    return getTodayDateString() > eventDateStr.trim();
  }
  return getNowDhakaEpochMs() > ev.eventUtcMs;
}

function getDaysAfterEvent(eventDateStr, eventTimeStr) {
  const ev = parseEventDateTime(eventDateStr, eventTimeStr);
  if (!ev || !isAfterEvent(eventDateStr, eventTimeStr)) return 0;

  const today = getTodayParts();
  const todayUtcMs = Date.UTC(today.year, today.month - 1, today.day);
  const diffDays = Math.floor((todayUtcMs - ev.utcMs) / 86400000);
  return Math.max(1, diffDays);
}

function readUsers() {
  const cfg = readEventConfig();
  return JSON.parse(fs.readFileSync(filePath, "utf8")).map((u) => {
    const amount = Number(u.amount || 0);
    const amountPaid = Number(u.amountPaid ?? (u.paid ? amount : 0));
    const paid = amount > 0 ? amountPaid >= amount : Boolean(u.paid);
    const dueDate = u.dueDate || cfg.eventDate || "No event date";
    const eventTime = u.eventTime ?? cfg.eventTime ?? "";
    const daysOverdue = paid ? 0 : getDaysAfterEvent(dueDate, eventTime);
    return {
      ...u,
      amount,
      amountPaid,
      dueDate,
      eventTime,
      daysOverdue,
      paid
    };
  });
}

function writeUsers(users) {
  fs.writeFileSync(filePath, JSON.stringify(users, null, 2));
}

function syncOverdueDays(users, shouldSave = false) {
  let changed = false;
  const updated = users.map((u) => {
    const nextOverdue = u.paid ? 0 : getDaysAfterEvent(u.dueDate, u.eventTime);
    if (Number(u.daysOverdue || 0) !== nextOverdue) {
      changed = true;
    }
    return { ...u, daysOverdue: nextOverdue };
  });
  if (shouldSave && changed) {
    writeUsers(updated);
  }
  return updated;
}

function createBackup(reason = "manual") {
  ensureDirs();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(backupsDir, `users-${reason}-${stamp}.json`);
  fs.copyFileSync(filePath, backupFile);
  return backupFile;
}

function getRemaining(u) {
  return Math.max(0, Number(u.amount || 0) - Number(u.amountPaid || 0));
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          file.close();
          fs.unlink(destPath, () => {});
          return reject(new Error(`Download failed: ${res.statusCode}`));
        }
        res.pipe(file);
        file.on("finish", () => file.close(resolve));
      })
      .on("error", (err) => {
        file.close();
        fs.unlink(destPath, () => {});
        reject(err);
      });
  });
}

async function savePaymentPhoto(ctx, person, monthKey = getCurrentMonthKey()) {
  if (!ctx.message?.photo?.length) return null;
  const safeMonth = isValidMonthKey(monthKey) ? monthKey.trim() : getCurrentMonthKey();
  const memberFolderName = sanitizeSegment(person?.name || person?.username, "unknown_user");
  const memberDir = path.join(proofsDir, safeMonth, memberFolderName);
  fs.mkdirSync(memberDir, { recursive: true });

  const highestRes = ctx.message.photo[ctx.message.photo.length - 1];
  const link = await ctx.telegram.getFileLink(highestRes.file_id);
  const ext = path.extname(new URL(link.href).pathname) || ".jpg";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const savedName = `${memberFolderName}-${safeMonth}-${stamp}${ext}`;
  const fullDest = path.join(memberDir, savedName);

  await downloadFile(link.href, fullDest);
  return `${safeMonth}/${memberFolderName}/${savedName}`;
}

function formatEventLabel(u) {
  const timePart = u.eventTime ? ` ${u.eventTime}` : "";
  return `Event: ${u.dueDate}${timePart}`;
}

function formatMemberLine(u) {
  const eventPart = formatEventLabel(u);
  const overduePart = !u.paid && u.daysOverdue > 0 ? ` | Overdue: ${u.daysOverdue}d` : "";
  const userTag = u.username ? `@${u.username}` : "no_username";
  if (u.amount > 0) {
    return `${u.name} (${userTag}) -> Acc: ${u.account} | ${u.amountPaid}/${u.amount} | ${eventPart}${overduePart} [${u.paid ? "Paid" : "Pending"}]`;
  }
  return `${u.name} (${userTag}) -> Acc: ${u.account} | ${eventPart}${overduePart} [${u.paid ? "Paid" : "Pending"}]`;
}

function formatMention(u) {
  if (u.username) return `@${u.username}`;
  return u.name;
}

function formatWinnerLine(monthKey, w) {
  const tag = w.username ? `@${w.username}` : "no_username";
  const prizePart = w.amountWon > 0 ? ` | Prize: ${w.amountWon}` : "";
  return `[${monthKey}] ${w.name} (${tag}) -> Acc: ${w.account}${prizePart}`;
}

// Unpaid members whose event date/time has already passed
function getPostEventPendingMembers(users) {
  return users.filter((u) => !u.paid && isAfterEvent(u.dueDate, u.eventTime));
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

function getPendingCallout(users) {
  return buildCalloutMessage(getPostEventPendingMembers(users));
}

function getImmediateCallout(users, forceAll = false) {
  const targets = forceAll
    ? users.filter((u) => !u.paid)
    : getPostEventPendingMembers(users);
  return buildCalloutMessage(targets);
}

function getMissingText() {
  const pending = syncOverdueDays(readUsers(), false).filter((u) => !u.paid);
  if (pending.length === 0) return null;
  return pending
    .map((u) => {
      const eventPart = formatEventLabel(u);
      const overduePart = u.daysOverdue > 0 ? ` | Overdue: ${u.daysOverdue}d` : "";
      const userTag = u.username ? `@${u.username}` : u.name;
      if (u.amount > 0) {
        return `${userTag} (${u.name}) - Acc: ${u.account} | Left: ${getRemaining(u)} / ${u.amount} | ${eventPart}${overduePart}`;
      }
      return `${userTag} (${u.name}) - Acc: ${u.account} | ${eventPart}${overduePart}`;
    })
    .join("\n");
}

function replyWhoIsMissing(ctx) {
  savedGroupId = ctx.chat.id;
  const text = getMissingText();
  if (!text) return ctx.reply("Everyone has paid. No one is missing.");
  return ctx.reply("Missing payment:\n" + text);
}

function findPerson(users, ctx, explicitArg) {
  if (explicitArg) {
    const target = explicitArg.replace(/^@/, "").toLowerCase();
    return users.find(
      (u) =>
        u.username?.toLowerCase() === target ||
        u.name?.toLowerCase() === target
    );
  }

  const senderUsername = ctx.from?.username?.toLowerCase();
  const senderFirst = ctx.from?.first_name?.trim().toLowerCase();
  const senderFull = [ctx.from?.first_name, ctx.from?.last_name]
    .filter(Boolean)
    .join(" ")
    .trim()
    .toLowerCase();

  return users.find((u) => {
    const uUser = u.username?.toLowerCase();
    const uName = u.name?.trim().toLowerCase();
    return (
      (senderUsername && uUser === senderUsername) ||
      (senderFull && uName === senderFull) ||
      (senderFirst && (uName === senderFirst || uUser === senderFirst))
    );
  });
}

function parsePaidArgs(trimmedText) {
  const args = trimmedText
    .replace(/^\/paid(?:@\w+)?\s*/i, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let monthKey = getCurrentMonthKey();
  let explicitArg = "";

  for (const token of args) {
    if (isValidMonthKey(token)) {
      monthKey = token.trim();
    } else if (!explicitArg) {
      explicitArg = token;
    }
  }

  return { explicitArg, monthKey };
}

async function handlePaidCommand(ctx, rawText, isPhoto = false) {
  savedGroupId = ctx.chat.id;
  const trimmed = (rawText || "").trim();
  if (!/^\/paid(?:@\w+)?(?:\s|$)/i.test(trimmed)) return false;

  const { explicitArg, monthKey } = parsePaidArgs(trimmed);
  const users = syncOverdueDays(readUsers(), false);
  const person = findPerson(users, ctx, explicitArg);

  if (!person) {
    await ctx.reply(
      explicitArg
        ? "User not found."
        : "Could not match your Telegram username or name to a member. Type: /paid username"
    );
    return true;
  }

  createBackup("before-paid");
  person.paid = true;
  person.daysOverdue = 0;
  if (person.amount > 0) {
    person.amountPaid = person.amount;
  }
  writeUsers(users);

  let proofNote = "";
  if (isPhoto) {
    try {
      const savedRelPath = await savePaymentPhoto(ctx, person, monthKey);
      proofNote = savedRelPath
        ? ` (saved proof: proofs/${savedRelPath})`
        : " (photo proof received)";
    } catch {
      proofNote = " (photo proof received, could not save file)";
    }
  }

  await ctx.reply(`Marked ${person.name} as paid${proofNote}.`);
  return true;
}

function parseAddUserInput(ctx) {
  const msg = ctx.message || {};
  const argsText = (msg.text || "").replace(/^\/adduser(?:@\w+)?\s*/i, "").trim();
  const captionText = (msg.caption || msg.reply_to_message?.caption || "").trim();
  const cfg = readEventConfig();

  if (argsText.includes("|")) {
    const parts = argsText.split("|").map((p) => p.trim());
    const account = parts[0] || "";
    const name = captionText || parts[1] || "";
    const username = (parts[2] || "").replace(/^@/, "");
    const amount = Number(parts[3] || 0) || 0;
    const dueDate = parts[4] || cfg.eventDate || "No event date";
    const eventTime = parts[5] || cfg.eventTime || "";
    return { account, name, username, amount, dueDate, eventTime };
  }

  const tokens = argsText.split(/\s+/).filter(Boolean);
  const account = tokens[0] || "";
  const username = (tokens[1] || "").replace(/^@/, "");
  const amount = Number(tokens[2] || 0) || 0;
  const dueDate = tokens[3] || cfg.eventDate || "No event date";
  const eventTime = tokens[4] || cfg.eventTime || "";
  const name = captionText;

  return { account, name, username, amount, dueDate, eventTime };
}

function isValidBotCommand(contentText) {
  const trimmed = (contentText || "").trim();
  const match = trimmed.match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s|$)/);
  if (!match) return false;
  return VALID_COMMANDS.has(match[1].toLowerCase());
}

// Delete any message in groups & supergroups that is not a valid bot command
bot.use(async (ctx, next) => {
  const chatType = ctx.chat?.type;
  if ((chatType === "group" || chatType === "supergroup") && ctx.message) {
    savedGroupId = ctx.chat.id;
    const contentText = (ctx.message.text || ctx.message.caption || "").trim();
    if (!isValidBotCommand(contentText)) {
      try {
        await ctx.deleteMessage();
      } catch {
        // Ignore if bot lacks delete permission
      }
      return;
    }
  }
  return next();
});

// Add a user account
bot.command("adduser", (ctx) => {
  savedGroupId = ctx.chat.id;
  const { account, name, username, amount, dueDate, eventTime } = parseAddUserInput(ctx);

  if (!account || !name) {
    return ctx.reply(
      [
        "How to use /adduser:",
        "1) Attach a photo with the member's NAME in the caption, and send:",
        "   /adduser <account> [username] [amount] [YYYY-MM-DD] [HH:MM]",
        "2) Or send text using | :",
        "   /adduser <account> | <Name> | [username] | [amount] | [YYYY-MM-DD] | [HH:MM]"
      ].join("\n")
    );
  }

  if (eventTime && !parseTimeString(eventTime)) {
    return ctx.reply("Invalid time format. Use HH:MM (24-hour, example: 18:30).");
  }

  const formattedTime = eventTime ? parseTimeString(eventTime).formatted : "";
  const users = readUsers();
  createBackup("before-adduser");

  const existingIndex = users.findIndex(
    (u) =>
      String(u.account) === String(account) ||
      (username && u.username?.toLowerCase() === username.toLowerCase())
  );

  const newRecord = {
    name,
    username: username || name.toLowerCase().replace(/[^a-z0-9_]/g, "_"),
    account: String(account),
    amount,
    amountPaid: 0,
    dueDate,
    eventTime: formattedTime,
    daysOverdue: getDaysAfterEvent(dueDate, formattedTime),
    paid: false
  };

  if (existingIndex >= 0) {
    users[existingIndex] = {
      ...users[existingIndex],
      ...newRecord,
      amountPaid: 0,
      paid: false
    };
    writeUsers(users);
    return ctx.reply(`Updated account ${newRecord.account} for ${newRecord.name}.`);
  }

  users.push(newRecord);
  writeUsers(users);
  ctx.reply(`Added ${newRecord.name} (@${newRecord.username}) -> Acc: ${newRecord.account}.`);
});

// Show all accounts and event dates
bot.command("accounts", (ctx) => {
  savedGroupId = ctx.chat.id;
  const users = syncOverdueDays(readUsers(), true);
  const text = users.map(formatMemberLine).join("\n");
  ctx.reply(text || "No users in list.");
});

// Check who is pending payment
bot.command("pending", (ctx) => {
  replyWhoIsMissing(ctx);
});

// Totals & summary
bot.command(["total", "summary"], (ctx) => {
  savedGroupId = ctx.chat.id;
  const users = syncOverdueDays(readUsers(), true);
  const totalTarget = users.reduce((sum, u) => sum + u.amount, 0);
  const totalCollected = users.reduce((sum, u) => sum + u.amountPaid, 0);
  const totalRemaining = Math.max(0, totalTarget - totalCollected);
  const paidCount = users.filter((u) => u.paid).length;

  ctx.reply(
    [
      "Payment Summary:",
      `Members paid: ${paidCount}/${users.length}`,
      `Total target: ${totalTarget}`,
      `Total collected: ${totalCollected}`,
      `Total remaining: ${totalRemaining}`
    ].join("\n")
  );
});

// Set event date/time for a specific member -> /due rahim_user 2026-11-26 [18:00]
bot.command("due", async (ctx) => {
  savedGroupId = ctx.chat.id;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const nameOrUser = parts[1]?.replace(/^@/, "").toLowerCase();
  const newDate = parts[2];
  const eventTime = parts[3] || "";

  if (!nameOrUser || !newDate) {
    return ctx.reply("Type: /due username YYYY-MM-DD [HH:MM] (example: /due rahim_user 2026-11-26)");
  }

  if (!parseIsoDateUtc(newDate)) {
    return ctx.reply("Please use YYYY-MM-DD date format (example: 2026-11-26).");
  }

  if (eventTime && !parseTimeString(eventTime)) {
    return ctx.reply("Please use HH:MM 24-hour time format (example: 18:00).");
  }

  const users = readUsers();
  const person = users.find(
    (u) =>
      u.username?.toLowerCase() === nameOrUser ||
      u.name?.toLowerCase() === nameOrUser
  );
  if (!person) return ctx.reply("User not found.");

  createBackup("before-due");
  person.dueDate = newDate;
  person.eventTime = eventTime ? parseTimeString(eventTime).formatted : "";
  const syncedUsers = syncOverdueDays(users, false);
  writeUsers(syncedUsers);

  const timeInfo = person.eventTime ? ` at ${person.eventTime}` : " (pending callout starts after event day)";
  await ctx.reply(`Updated event date for ${person.name} to ${newDate}${timeInfo}.`);

  const callout = getPendingCallout(syncedUsers);
  if (callout) {
    await ctx.reply(callout);
  }
});

// View or set wheel-spin event date (no username required) -> /event | /event YYYY-MM-DD [HH:MM] | /event clear
bot.command("event", async (ctx) => {
  savedGroupId = ctx.chat.id;
  const tokens = (ctx.message.text || "")
    .replace(/^\/event(?:@\w+)?\s*/i, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) {
    const users = syncOverdueDays(readUsers(), true);
    const cfg = readEventConfig();
    if (!cfg.eventDate) {
      return ctx.reply("No wheel event date set yet. Use: /event YYYY-MM-DD [HH:MM]");
    }
    const timePart = cfg.eventTime ? ` ${cfg.eventTime}` : "";
    const status = isAfterEvent(cfg.eventDate, cfg.eventTime)
      ? "Event day passed (unpaid members are pending)"
      : "Before/on wheel event day";
    await ctx.reply(`Wheel Event Date: ${cfg.eventDate}${timePart}\nStatus: ${status}`);

    const callout = getPendingCallout(users);
    if (callout) {
      await ctx.reply(callout);
    }
    return;
  }

  if (tokens[0].toLowerCase() === "clear") {
    const users = readUsers();
    createBackup("before-event-clear");
    writeEventConfig({ eventDate: "", eventTime: "" });
    const cleared = syncOverdueDays(
      users.map((u) => ({ ...u, eventTime: "" })),
      false
    );
    writeUsers(cleared);
    return ctx.reply("Cleared wheel event date/time.");
  }

  const eventDate = tokens[0];
  if (!parseIsoDateUtc(eventDate)) {
    return ctx.reply("Type: /event YYYY-MM-DD [HH:MM] (example: /event 2026-11-26)");
  }

  let eventTime = "";
  if (tokens[1]) {
    const parsedTime = parseTimeString(tokens[1]);
    if (!parsedTime) {
      return ctx.reply("Invalid time format. Use HH:MM (example: /event 2026-11-26 20:00)");
    }
    eventTime = parsedTime.formatted;
  }

  const users = readUsers();
  createBackup("before-event");
  writeEventConfig({ eventDate, eventTime });

  for (const u of users) {
    u.dueDate = eventDate;
    u.eventTime = eventTime;
  }

  const syncedUsers = syncOverdueDays(users, false);
  writeUsers(syncedUsers);

  const timeLabel = eventTime ? ` at ${eventTime}` : " (pending callout starts after event day)";
  await ctx.reply(`Wheel event set for ${eventDate}${timeLabel}.`);

  const callout = getPendingCallout(syncedUsers);
  if (callout) {
    await ctx.reply(callout);
  }
});

// Immediate callout options -> ONLY OWNER_ID
bot.command("callout", async (ctx) => {
  if (ctx.from?.id !== OWNER_ID) {
    if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
      try {
        await ctx.deleteMessage();
      } catch {
        // Ignore if bot lacks delete permission
      }
    }
    return;
  }

  if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
    savedGroupId = ctx.chat.id;
  }

  const arg = (ctx.message.text || "")
    .replace(/^\/callout(?:@\w+)?\s*/i, "")
    .trim()
    .toLowerCase();

  if (arg === "all") {
    const users = syncOverdueDays(readUsers(), true);
    const callout = getImmediateCallout(users, true);
    if (!callout) {
      return ctx.reply("No unpaid members found.");
    }
    const targetChatId =
      ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
        ? ctx.chat.id
        : savedGroupId || ctx.chat.id;
    try {
      return await bot.telegram.sendMessage(targetChatId, callout);
    } catch (err) {
      console.error("Callout send error:", err);
      return ctx.reply("Failed to send callout message.");
    }
  }

  await ctx.reply("Choose a callout option:", {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Past Event Only", callback_data: "callout_past" },
          { text: "All Unpaid Now", callback_data: "callout_all" }
        ],
        [{ text: "Cancel", callback_data: "callout_cancel" }]
      ]
    }
  });
});

bot.action("callout_past", async (ctx) => {
  if (ctx.from?.id !== OWNER_ID) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  await ctx.answerCbQuery("Sending past-event callout...");
  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
  } catch {
    // Ignore if message cannot be edited
  }

  const users = syncOverdueDays(readUsers(), true);
  const callout = getImmediateCallout(users, false);
  const targetChatId =
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
      ? ctx.chat.id
      : savedGroupId || ctx.chat.id;

  try {
    if (!callout) {
      return await bot.telegram.sendMessage(
        targetChatId,
        "No unpaid members are past their event date yet. Use /callout and pick 'All Unpaid Now' to call out everyone pending."
      );
    }
    await bot.telegram.sendMessage(targetChatId, callout);
  } catch (err) {
    console.error("Callout past error:", err);
  }
});

bot.action("callout_all", async (ctx) => {
  if (ctx.from?.id !== OWNER_ID) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  await ctx.answerCbQuery("Sending callout to all unpaid members...");
  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
  } catch {
    // Ignore if message cannot be edited
  }

  const users = syncOverdueDays(readUsers(), true);
  const callout = getImmediateCallout(users, true);
  const targetChatId =
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
      ? ctx.chat.id
      : savedGroupId || ctx.chat.id;

  try {
    if (!callout) {
      return await bot.telegram.sendMessage(targetChatId, "Everyone is marked as paid.");
    }
    await bot.telegram.sendMessage(targetChatId, callout);
  } catch (err) {
    console.error("Callout all error:", err);
  }
});

bot.action("callout_cancel", async (ctx) => {
  if (ctx.from?.id !== OWNER_ID) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  await ctx.answerCbQuery("Cancelled");
  try {
    await ctx.editMessageText("Callout cancelled.");
  } catch {
    // Ignore if message cannot be edited
  }
});

// Mark paid (auto-detects sender if no name given)
bot.command("paid", (ctx) => {
  handlePaidCommand(ctx, ctx.message.text, false);
});

// Mark paid via photo proof caption
bot.on("photo", (ctx) => {
  handlePaidCommand(ctx, ctx.message.caption, true);
});

// Set monthly winner -> /winner [YYYY-MM] <username_or_name> [amount]
bot.command("winner", async (ctx) => {
  savedGroupId = ctx.chat.id;
  const tokens = (ctx.message.text || "")
    .replace(/^\/winner(?:@\w+)?\s*/i, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let monthKey = getCurrentMonthKey();
  let idx = 0;
  if (tokens[0] && isValidMonthKey(tokens[0])) {
    monthKey = tokens[0];
    idx = 1;
  }

  const targetArg = tokens[idx];
  if (!targetArg) {
    return ctx.reply("Type: /winner [YYYY-MM] username [amount] (example: /winner 2026-11 rahim_user 10000)");
  }

  const maybeAmount = Number(tokens[idx + 1]);
  const amountWon = Number.isFinite(maybeAmount) && maybeAmount > 0 ? maybeAmount : 0;

  const users = readUsers();
  const person = findPerson(users, ctx, targetArg);
  if (!person) {
    return ctx.reply("User not found in users.json.");
  }

  const winners = readWinners();
  winners[monthKey] = {
    month: monthKey,
    name: person.name,
    username: person.username || "",
    userId: person.userId || null,
    account: String(person.account || ""),
    amountWon,
    recordedAt: new Date().toISOString()
  };
  writeWinners(winners);

  await ctx.reply(
    `Monthly winner set for ${monthKey}:\n${formatWinnerLine(monthKey, winners[monthKey])}\nCongrats ${formatMention(winners[monthKey])}!`
  );
});

// View monthly winners -> /winners or /winners YYYY-MM
bot.command("winners", (ctx) => {
  savedGroupId = ctx.chat.id;
  const arg = (ctx.message.text || "")
    .replace(/^\/winners(?:@\w+)?\s*/i, "")
    .trim();
  const winners = readWinners();

  if (arg) {
    if (!isValidMonthKey(arg)) {
      return ctx.reply("Please use YYYY-MM format (example: /winners 2026-11).");
    }
    const entry = winners[arg];
    if (!entry) {
      return ctx.reply(`No winner recorded for ${arg}.`);
    }
    return ctx.reply(`Winner for ${arg}:\n${formatWinnerLine(arg, entry)}`);
  }

  const months = Object.keys(winners).sort();
  if (months.length === 0) {
    return ctx.reply("No monthly winners recorded yet.");
  }

  const lines = months.map((m) => formatWinnerLine(m, winners[m]));
  ctx.reply("Monthly Winners:\n" + lines.join("\n"));
});

// Reset all members to pending -> ONLY OWNER_ID
bot.command("reset", async (ctx) => {
  if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
    try {
      await ctx.deleteMessage();
    } catch {
      // Ignore if bot lacks delete permission
    }
  }

  if (ctx.from?.id !== OWNER_ID) {
    return;
  }

  if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
    savedGroupId = ctx.chat.id;
  }

  const backupFile = createBackup("before-reset");
  const users = syncOverdueDays(
    readUsers().map((u) => ({
      ...u,
      amountPaid: 0,
      paid: false
    })),
    false
  );
  writeUsers(users);
  await ctx.reply(
    `All members have been reset to pending. Backup saved: backups/${path.basename(backupFile)}`
  );
});

// Automatic daily reminder at 10:00 AM (Dhaka time)
cron.schedule(
  "0 10 * * *",
  () => {
    if (!savedGroupId) return;
    const text = getMissingText();
    if (!text) return;
    bot.telegram.sendMessage(savedGroupId, "Reminder - Missing payment:\n" + text).catch((err) => {
      console.error("Daily reminder error:", err);
    });
  },
  { timezone: TIMEZONE }
);

// Automatic daily post-event pending callout at 10:05 AM (Dhaka time) until paid
cron.schedule(
  "5 10 * * *",
  async () => {
    try {
      const users = syncOverdueDays(readUsers(), true);
      if (!savedGroupId) return;
      const callout = getPendingCallout(users);
      if (!callout) return;
      await bot.telegram.sendMessage(savedGroupId, callout);
    } catch (err) {
      console.error("Daily post-event callout error:", err);
    }
  },
  { timezone: TIMEZONE }
);

// Automatic daily backup at 11:55 PM (Dhaka time)
cron.schedule(
  "55 23 * * *",
  () => {
    try {
      createBackup("daily");
    } catch (err) {
      console.error("Daily backup error:", err);
    }
  },
  { timezone: TIMEZONE }
);

ensureDirs();

const port = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Bot is running");
  })
  .listen(port, "0.0.0.0", () => {
    console.log(`Health server listening on port ${port}`);
  });

bot.launch();

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
