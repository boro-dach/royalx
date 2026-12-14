import dotenv from 'dotenv';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import TelegramBot from 'node-telegram-bot-api';
import { spawn, execSync } from 'child_process';
import fs from 'fs';
import crypto from 'crypto';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { verifyInitData, hashPassword, verifyPassword, createSession, validateSession, destroySession, authMiddleware, adminMiddleware, normalizePhone, isValidPhone } from './auth.js';
import { getSupabaseClient, isSupabaseConfigured, toSnakeCase, toCamelCase } from './supabaseClient.js';
import { EMOJI, ORDER_EMOJIS, tgEmoji } from './telegramEmojis.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure dist directory exists (automatically build if missing on Railway/Cloud)
const distPath = path.join(__dirname, 'dist');
if (!fs.existsSync(distPath) || !fs.existsSync(path.join(distPath, 'index.html'))) {
  console.log('[Server] ⚠️ dist/ directory not found or incomplete. Building frontend with Next.js...');
  try {
    execSync('npm run build', { stdio: 'inherit' });
    console.log('[Server] ✅ Next.js build completed successfully!');
  } catch (err) {
    console.error('[Server] ❌ Next.js build failed:', err.message);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;

function formatWebAppUrl(url) {
  if (!url) return '';
  let clean = String(url).trim().replace(/^\/+/, '');
  if (clean.includes('localhost') || clean.includes('127.0.0.1')) {
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
      clean = 'http://' + clean;
    }
  } else {
    if (clean.startsWith('http://')) {
      clean = clean.replace('http://', 'https://');
    } else if (!clean.startsWith('https://')) {
      clean = 'https://' + clean;
    }
  }
  return clean.replace(/\/+$/, '');
}

function getWebAppUrlForTelegram() {
  let base = formatWebAppUrl(currentWebAppUrl);
  if (!base || base.includes('localhost') || base.includes('127.0.0.1')) {
    if (process.env.RENDER_EXTERNAL_URL) {
      base = formatWebAppUrl(process.env.RENDER_EXTERNAL_URL);
    } else if (process.env.RAILWAY_PUBLIC_DOMAIN) {
      base = formatWebAppUrl(process.env.RAILWAY_PUBLIC_DOMAIN);
    } else if (process.env.WEBAPP_URL && !process.env.WEBAPP_URL.includes('localhost')) {
      base = formatWebAppUrl(process.env.WEBAPP_URL);
    }
  }
  if (!base) {
    base = 'https://royal-x.bar';
  }
  // Telegram Bot API strictly requires HTTPS links for inline keyboard WebApp buttons
  if (!base.startsWith('https://')) {
    base = base.replace(/^http:\/\//, 'https://');
    if (!base.startsWith('https://')) {
      base = `https://${base}`;
    }
  }
  return base.includes('?') ? `${base}&v=${Date.now()}` : `${base}?v=${Date.now()}`;
}

let currentWebAppUrl = formatWebAppUrl(process.env.WEBAPP_URL || 'https://royal-x.bar');
let telegramBot = null;
const activeChatIds = new Set();

app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Слишком много попыток. Попробуйте через минуту.' }
});
app.use(['/api/auth/login', '/api/auth/phone/login', '/api/auth/register', '/api/auth/phone/register', '/api/auth/phone/send-otp'], authLimiter);

app.use(express.json({
  limit: '5mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// Prototype Pollution & Object Injection Sanitizer
app.use((req, res, next) => {
  const sanitize = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of Object.keys(obj)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        delete obj[key];
      } else if (typeof obj[key] === 'object' && obj[key] !== null) {
        sanitize(obj[key]);
      }
    }
  };
  if (req.body) sanitize(req.body);
  if (req.query) sanitize(req.query);
  if (req.params) sanitize(req.params);
  next();
});

// Telegram Bot Webhook endpoint (Routes updates exclusively to this server and mutes any ghost polling)
app.post('/api/telegram-webhook', (req, res) => {
  if (telegramBot && req.body) {
    try {
      telegramBot.processUpdate(req.body);
    } catch (e) {
      console.error('Error processing Telegram webhook update:', e.message);
    }
  }
  res.sendStatus(200);
});

// Log incoming requests
app.use((req, res, next) => {
  if (!req.url.startsWith('/assets/')) {
    console.log(`[HTTP] ${req.method} ${req.url}`);
  }
  next();
});

// Security middleware: hide and block any direct access to sensitive files, code, db, traversal and dotfiles
app.use((req, res, next) => {
  const p = (req.path || '').toLowerCase();
  if (
    p.includes('..') ||
    p.includes('.env') ||
    p.includes('server_db') ||
    p.includes('crash_history') ||
    p.includes('.git') ||
    p.includes('package.json') ||
    p.includes('package-lock.json') ||
    p.includes('server.js') ||
    p.includes('vite.config') ||
    p.includes('next.config') ||
    p.includes('jsconfig') ||
    p.endsWith('.py') ||
    p.endsWith('.zip') ||
    p.endsWith('.map') ||
    p.startsWith('/src')
  ) {
    return res.status(404).send('Not Found');
  }
  // Anti-sniff & security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// Serve dist directory (static export from Next.js) with strict CORS and caching headers
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath, {
    index: false,
    setHeaders: (res, filePath) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));

  // Never return index.html for missing assets/images/chunks - return 404 so browsers don't fail with MIME type error
  app.get(['/assets/*', '/_next/*'], (req, res) => {
    res.status(404).send('Asset not found');
  });

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(path.join(distPath, 'index.html'));
  });
} else {
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.status(503).send(`
      <!DOCTYPE html>
      <html>
        <head><meta charset="utf-8"><title>RoyalX — Building...</title></head>
        <body style="background:#0b0e14;color:#00e699;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;">
          <div>
            <h1>👑 RoyalX</h1>
            <p>Приложение собирается, пожалуйста обновите страницу через несколько секунд...</p>
          </div>
        </body>
      </html>
    `);
  });
}

// ==========================================
// 24/7 CRASH GAME REAL-TIME SERVER ENGINE
// ==========================================
class CrashServerEngine {
  constructor() {
    this.historyFilePath = path.join(__dirname, 'crash_history.json');
    this.history = this.loadHistory();
    let maxRound = 100;
    for (const h of this.history) {
      if (h.id && typeof h.id === 'string') {
        const parts = h.id.split('_');
        const num = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(num) && num > maxRound) {
          maxRound = num;
        }
      }
    }
    this.roundId = maxRound + 1;
    this.status = 'waiting'; // 'waiting' | 'flying' | 'crashed'
    this.countdown = 5;
    this.multiplier = 1.00;
    this.crashPoint = 2.00;
    this.startTime = 0;
    this.crashedAt = 1.00;
    this.customNextMult = null;
    this.clients = new Set();
    this.tickTimer = null;
    this.lastBroadcast = 0;
    this.roundBets = new Map(); // roundId -> Map(userId, { amount, autoCashout, timestamp })

    console.log(`==================================================`);
    console.log(`[Crash 24/7] 🎰 Engine initialized! Round #${this.roundId}`);
    console.log(`[Crash 24/7] 🌐 Continuous 24/7 loop active`);
    console.log(`==================================================`);

    setInterval(() => {
      for (const client of this.clients) {
        try {
          client.write(': keepalive\n\n');
          if (typeof client.flush === 'function') client.flush();
        } catch (e) {
          this.clients.delete(client);
        }
      }
    }, 10000);

    this.startWaitingPhase();
  }

  loadHistory() {
    const defaultHistory = [
      { id: 'h_1', mult: 1.83 },
      { id: 'h_2', mult: 1.46 },
      { id: 'h_3', mult: 2.75 },
      { id: 'h_4', mult: 1.40 },
      { id: 'h_5', mult: 3.16 },
      { id: 'h_6', mult: 4.25 },
      { id: 'h_7', mult: 2.15 },
      { id: 'h_8', mult: 1.32 }
    ];
    try {
      if (fs.existsSync(this.historyFilePath)) {
        const raw = fs.readFileSync(this.historyFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.slice(0, 30);
        }
      }
    } catch (e) {
      console.error('[Crash 24/7] Error reading crash_history.json:', e.message);
    }
    return defaultHistory;
  }

  saveHistory() {
    try {
      fs.writeFileSync(this.historyFilePath, JSON.stringify(this.history.slice(0, 30), null, 2), 'utf8');
    } catch (e) {
      console.error('[Crash 24/7] Error writing crash_history.json:', e.message);
    }
  }

  registerBet({ userId, amount, autoCashout, roundId }) {
    if (!this.roundBets) this.roundBets = new Map();
    const targetRound = roundId || (this.status === 'waiting' ? this.roundId : this.roundId + 1);
    if (!this.roundBets.has(targetRound)) {
      this.roundBets.set(targetRound, new Map());
    }
    this.roundBets.get(targetRound).set(String(userId), { 
      amount: parseFloat(amount) || 0, 
      autoCashout: autoCashout ? parseFloat(autoCashout) : null, 
      timestamp: Date.now() 
    });
    console.log(`[Crash 24/7] 💰 Bet registered for Round #${targetRound} from user ${userId}: $${amount} (auto: ${autoCashout || 'none'})`);
    return true;
  }

  checkHighStreakDrain() {
    if (!Array.isArray(this.history) || this.history.length === 0) return false;
    const recent = this.history.slice(0, 5).map(h => typeof h.mult === 'number' ? h.mult : parseFloat(h?.mult || h) || 1.0);
    let consecutiveHigh = 0;
    for (const m of recent) {
      if (m >= 2.80) {
        consecutiveHigh++;
      } else {
        break;
      }
    }
    const hasMultipleHighInARow = consecutiveHigh >= 2;
    const hasFrequentHigh = recent.slice(0, 4).filter(m => m >= 2.50).length >= 3;
    return hasMultipleHighInARow || hasFrequentHigh;
  }

  checkForcedLoseRtp() {
    const database = typeof db !== 'undefined' ? db : null;
    if (!database) return false;
    if (database.data?.settings?.globalRtp === 'lose' || database.data?.settings?.crashRtp === 'lose') {
      return true;
    }
    if (!this.roundBets || !this.roundBets.has(this.roundId)) return false;
    const bets = this.roundBets.get(this.roundId);
    if (!bets || bets.size === 0) return false;
    for (const [userId] of bets.entries()) {
      const user = database.getUser(userId);
      if (user && user.rtp === 'lose') {
        console.log(`[Crash 24/7] 🛑 User ${userId} with RTP 'lose' is playing round #${this.roundId}! Instant crash!`);
        return true;
      }
    }
    return false;
  }

  generateCrashPoint() {
    if (this.customNextMult && !isNaN(this.customNextMult) && this.customNextMult > 1.05) {
      const val = parseFloat(this.customNextMult);
      this.customNextMult = null;
      console.log(`[Crash 24/7] 🎯 Admin preset multiplier triggered: x${val.toFixed(2)}`);
      return val;
    }

    if (this.checkForcedLoseRtp()) {
      const loseCrash = parseFloat((1.08 + Math.random() * (1.15 - 1.08)).toFixed(2));
      console.log(`[Crash 24/7] 🛑 RTP 'lose' активен -> Слив на x${loseCrash}`);
      return loseCrash;
    }

    if (this.checkHighStreakDrain()) {
      const drainVal = parseFloat((1.08 + Math.random() * (1.15 - 1.08)).toFixed(2));
      console.log(`[Crash 24/7] 📉 Серия высоких коэффициентов в истории -> Слив на x${drainVal.toFixed(2)} (диапазон 1.08x - 1.15x)`);
      return drainVal;
    }

    const rand = Math.random();
    let crashVal;
    if (rand < 0.06) {
      crashVal = parseFloat((1.08 + Math.random() * 0.12).toFixed(2));
    } else if (rand < 0.50) {
      crashVal = parseFloat((1.21 + Math.random() * 0.79).toFixed(2));
    } else if (rand < 0.80) {
      crashVal = parseFloat((2.01 + Math.random() * 2.99).toFixed(2));
    } else if (rand < 0.95) {
      crashVal = parseFloat((5.01 + Math.random() * 14.99).toFixed(2));
    } else {
      crashVal = parseFloat((20.00 + Math.random() * 80.00).toFixed(2));
    }
    return Math.min(100.0, Math.max(1.08, crashVal));
  }

  startWaitingPhase() {
    this.status = 'waiting';
    this.countdown = 5;
    this.multiplier = 1.00;
    this.startTime = 0;
    console.log(`[Crash 24/7] ⏳ Раунд #${this.roundId}: Ожидание ставок (5 сек)...`);
    this.broadcastState();

    if (this.tickTimer) clearInterval(this.tickTimer);

    let secondsLeft = 5;
    this.tickTimer = setInterval(() => {
      secondsLeft -= 1;
      this.countdown = Math.max(0, secondsLeft);
      this.broadcastState();

      if (secondsLeft <= 0) {
        clearInterval(this.tickTimer);
        this.startFlyingPhase();
      }
    }, 1000);
  }

  startFlyingPhase() {
    this.status = 'flying';
    this.countdown = 0;
    this.multiplier = 1.00;
    this.crashPoint = this.generateCrashPoint();
    this.startTime = Date.now();
    console.log(`[Crash 24/7] 🚀 Раунд #${this.roundId} начался! Цель: x${this.crashPoint.toFixed(2)}`);
    this.broadcastState();

    if (this.tickTimer) clearInterval(this.tickTimer);

    this.tickTimer = setInterval(() => {
      const elapsed = Math.max(0, (Date.now() - this.startTime) / 1000);
      const mult = parseFloat(Math.pow(Math.E, 0.16 * elapsed).toFixed(2));

      const minElapsed = 0.5;
      if (mult >= this.crashPoint && elapsed >= minElapsed) {
        clearInterval(this.tickTimer);
        this.triggerCrash(this.crashPoint);
      } else {
        this.multiplier = mult;
        const now = Date.now();
        if (now - this.lastBroadcast >= 80) {
          this.broadcastState();
        }
      }
    }, 40);
  }

  triggerCrash(finalMult) {
    this.status = 'crashed';
    this.multiplier = finalMult;
    this.crashedAt = finalMult;
    this.lastCompletedCrash = {
      id: `round_${Date.now()}_${this.roundId}`,
      mult: finalMult
    };
    console.log(`[Crash 24/7] 💥 Раунд #${this.roundId} КРАШНУЛСЯ на x${finalMult.toFixed(2)}!`);

    // Broadcast crash state with existing history (new history item is added only when new round starts)
    this.broadcastState();

    setTimeout(() => {
      if (this.lastCompletedCrash) {
        const itemToSync = this.lastCompletedCrash;
        this.history = [itemToSync, ...this.history].slice(0, 30);
        this.saveHistory();
        this.syncCrashToSupabase(itemToSync);
        this.lastCompletedCrash = null;
      }
      if (this.roundBets && this.roundBets.has(this.roundId)) {
        this.roundBets.delete(this.roundId);
      }
      this.roundId += 1;
      this.startWaitingPhase();
    }, 2800);
  }

  async syncCrashToSupabase(item) {
    if (!item || !isSupabaseConfigured()) return;
    try {
      const client = await getSupabaseClient();
      if (client) {
        await client.from('crash_history').upsert({
          id: String(item.id),
          mult: parseFloat(item.mult),
          created_at: new Date().toISOString()
        }, 'id');
      }
    } catch (e) {
      console.warn('[Crash 24/7] Supabase history sync error:', e.message);
    }
  }

  getState() {
    return {
      roundId: this.roundId,
      status: this.status,
      countdown: this.countdown,
      multiplier: this.multiplier,
      crashPoint: this.status === 'crashed' ? this.crashPoint : null,
      crashedAt: this.crashedAt,
      startTime: this.startTime,
      serverTime: Date.now(),
      history: this.history
    };
  }

  addClient(res) {
    this.clients.add(res);
    try {
      res.write(`data: ${JSON.stringify(this.getState())}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    } catch (e) {}
  }

  removeClient(res) {
    this.clients.delete(res);
  }

  broadcastState() {
    this.lastBroadcast = Date.now();
    const data = `data: ${JSON.stringify(this.getState())}\n\n`;
    for (const client of this.clients) {
      try {
        client.write(data);
        if (typeof client.flush === 'function') client.flush();
      } catch (e) {
        this.clients.delete(client);
      }
    }
  }
}

const crashEngine = new CrashServerEngine();

// Crash API Routes
app.get('/api/crash/state', (req, res) => {
  res.json(crashEngine.getState());
});

app.post('/api/crash/bet', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { amount, autoCashout, roundId } = req.body;
  const result = crashEngine.registerBet({
    userId: String(userId),
    amount: parseFloat(amount) || 0,
    autoCashout: autoCashout ? parseFloat(autoCashout) : null,
    roundId: parseInt(roundId, 10) || crashEngine.roundId
  });
  res.json({ success: true, registered: result });
});

app.get('/api/crash/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();

  res.write('retry: 1000\n\n');
  crashEngine.addClient(res);

  req.on('close', () => {
    crashEngine.removeClient(res);
  });
  res.on('error', () => {
    crashEngine.removeClient(res);
  });
});

// ==========================================
// PERSISTENT DATABASE & REAL PAYMENT SYSTEM
// ==========================================
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const XROCKET_TOKEN = process.env.XROCKET_TOKEN || '';
const CRYPTOBOT_TOKEN = process.env.CRYPTOBOT_TOKEN || '';
const SUPERADMIN_ID = String(process.env.SUPERADMIN_ID || '').trim();
const DEFAULT_ADMINS = (process.env.ADMIN_IDS
  ? process.env.ADMIN_IDS.split(',').map(s => s.trim()).filter(Boolean)
  : (SUPERADMIN_ID ? [SUPERADMIN_ID] : []));
const ADMIN_PIN = String(process.env.ADMIN_PIN || '').trim();
const DEFAULT_TRC20 = process.env.TRC20_WALLET || 'TYDzsYUEpvnYmQk4zGP9sWWcTEd36d53dB';
const DEFAULT_TON = process.env.TON_WALLET || 'UQCq7UgQ1bhs9pI8dw5juHB1cYwo1wgcQ0zxqd8eCRktwGVD';
const SUPPORT_USERNAME = process.env.SUPPORT_USERNAME || 'MartinCartier';
const rawChannel = (process.env.CHANNEL_USERNAME || 'RoyalX_Win').replace(/^@/, '');
const CHANNEL_USERNAME = (!rawChannel || rawChannel === 'RXgambling') ? 'RoyalX_Win' : rawChannel;
const rawBot = (process.env.BOT_USERNAME || 'RXcasbot').replace(/^@/, '');
const BOT_USERNAME = (!rawBot || rawBot === 'RoyalX_Bot') ? 'RXcasbot' : rawBot;
const CHANNEL_URL = process.env.CHANNEL_URL || `https://t.me/${CHANNEL_USERNAME}`;
const CHANNEL_CHAT_ID = process.env.CHANNEL_CHAT_ID || `@${CHANNEL_USERNAME}`;

const rawCreatorChannel = (process.env.CREATOR_CHANNEL_USERNAME || 'psyhozlite').replace(/^@/, '');
const CREATOR_CHANNEL_USERNAME = rawCreatorChannel || 'psyhozlite';
const CREATOR_CHANNEL_URL = process.env.CREATOR_CHANNEL_URL || `https://t.me/${CREATOR_CHANNEL_USERNAME}`;
const CREATOR_CHANNEL_CHAT_ID = process.env.CREATOR_CHANNEL_CHAT_ID || `@${CREATOR_CHANNEL_USERNAME}`;

const SUPPORT_URL = process.env.SUPPORT_URL || `https://t.me/${SUPPORT_USERNAME}`;
const SUPPORT_TICKET_CHAT_ID = process.env.SUPPORT_TICKET_CHAT_ID || '-1005999380530';
const TERMS_URL = process.env.TERMS_URL || 'https://telegra.ph/POLZOVATELSKOE-SOGLASHENIE-ROYAL-X-09-18';
const RULES_URL = process.env.RULES_URL || 'https://telegra.ph/PRAVILA-ISPOLZOVANIYA-SERVISA-ROYAL-X-09-18';
const PRIVACY_URL = process.env.PRIVACY_URL || 'https://telegra.ph/POLITIKA-KONFIDENCIALNOSTI-ROYAL-X-09-18';
const XROCKET_PAY_URL = process.env.XROCKET_PAY_URL || 'https://t.me/xrocket';
const CRYPTOBOT_PAY_URL = process.env.CRYPTOBOT_PAY_URL || 'https://t.me/CryptoBot';
const LAVEPAY_PAY_URL = process.env.LAVEPAY_PAY_URL || 'https://t.me/laveshka';
const LAVEPAY_KEY = process.env.LAVEPAY_KEY || process.env.LAVE_KEY || '';
const LAVEPAY_WEBHOOK_SECRET = process.env.LAVEPAY_WEBHOOK_SECRET || process.env.LAVE_WEBHOOK_SECRET || '';
const LAVEPAY_BASE_URL = 'https://laveshka.io/merchant/v1';
const STARS_PER_USD = Math.max(1, parseFloat(process.env.STARS_PER_USD) || 75);
const GIFTS_RECEIVER_USERNAME = (process.env.GIFTS_RECEIVER_USERNAME || SUPPORT_USERNAME || 'rxhelpmate').replace(/^@/, '');
const GIFT_AUTO_DISCOUNT = Math.min(1, Math.max(0.1, parseFloat(process.env.GIFT_AUTO_DISCOUNT) || 0.85));

const GAME_CHAT_ID = process.env.COMMUNITY_CHAT_ID || process.env.GAME_CHAT_ID || '-1004342464565';
const BETS_CHANNEL_ID = process.env.BETS_CHANNEL_ID || '-1003974356935';
const GAME_CHAT_URL = process.env.GAME_CHAT_URL || 'https://t.me/+Ap1x2JyKGlpkMmNi';

const MANDATORY_SUBSCRIPTIONS = [
  {
    id: 'channel',
    name: 'Официальный канал',
    title: 'Royal X Channel',
    username: CHANNEL_USERNAME,
    url: CHANNEL_URL,
    chatId: CHANNEL_CHAT_ID
  },
  {
    id: 'creator',
    name: 'Канал создателя',
    title: 'Канал создателя (@psyhozlite)',
    username: CREATOR_CHANNEL_USERNAME,
    url: CREATOR_CHANNEL_URL,
    chatId: CREATOR_CHANNEL_CHAT_ID
  },
  {
    id: 'chat',
    name: 'Чат игроков',
    title: 'Royal X Chat',
    username: '',
    url: GAME_CHAT_URL,
    chatId: GAME_CHAT_ID
  }
];

class DatabaseManager {
  constructor() {
    this.dbPath = process.env.DB_PATH || path.join(__dirname, 'server_db.json');
    this.data = this.load();
    this.supabase = null;
    console.log('[DB] 💾 Database initialized at:', this.dbPath);
    this.initSupabase().catch(err => console.warn('[Supabase] Init note:', err.message));
  }

  async initSupabase() {
    if (!isSupabaseConfigured()) {
      console.log('[DB] ℹ️ Supabase not configured in .env (SUPABASE_URL, SUPABASE_KEY). Using server_db.json.');
      return;
    }
    try {
      this.supabase = await getSupabaseClient();
      if (!this.supabase) return;
      console.log('[DB] 🌐 Supabase connected successfully.');

      // Check if Supabase users table is populated
      const { data: usersData, error } = await this.supabase.from('users').select('id');
      if (!error && Array.isArray(usersData)) {
        if (usersData.length === 0 && Object.keys(this.data.users || {}).length > 0) {
          console.log('[DB] 🔄 Initializing Supabase with existing local JSON data...');
          for (const user of Object.values(this.data.users)) {
            await this.syncUserToSupabase(user);
          }
          for (const promo of Object.values(this.data.promocodes || {})) {
            await this.syncPromocodeToSupabase(promo);
          }
          await this.syncSettingsToSupabase();
          console.log('[DB] ✅ Supabase initial synchronization complete.');
        } else if (usersData.length > 0) {
          console.log(`[DB] ⚡ Supabase active with ${usersData.length} registered users. Hydrating local state...`);
          await this.loadFromSupabase();
          console.log('[DB] ✅ Local state fully synchronized with Supabase.');
        }
      }
    } catch (e) {
      console.warn('[DB] Supabase connection check warning:', e.message);
    }
  }

  async loadFromSupabase() {
    if (!this.supabase) return;
    try {
      // 1. Fetch all users from Supabase
      const { data: usersRows, error: uErr } = await this.supabase.from('users').select('*');
      if (!uErr && Array.isArray(usersRows) && usersRows.length > 0) {
        if (!this.data.users) this.data.users = {};
        for (const row of usersRows) {
          const u = toCamelCase(row);
          if (!u || !u.id) continue;
          const uid = String(u.id);
          this.data.users[uid] = {
            id: uid,
            name: u.name || 'Пользователь',
            username: u.username || null,
            passwordHash: u.passwordHash || null,
            balance: parseFloat(u.balance || 0),
            totalTurnover: parseFloat(u.totalTurnover || 0),
            totalDeposited: parseFloat(u.totalDeposited || 0),
            totalWithdrawn: parseFloat(u.totalWithdrawn || 0),
            gamesPlayed: parseInt(u.gamesPlayed || 0, 10),
            gamesWon: parseInt(u.gamesWon || 0, 10),
            referralsCount: parseInt(u.referralsCount || 0, 10),
            referralEarned: parseFloat(u.referralEarned || 0),
            referrerId: u.referrerId ? String(u.referrerId) : null,
            agreedToTerms: Boolean(u.agreedToTerms),
            rtp: u.rtp || 'auto',
            isBanned: Boolean(u.isBanned),
            cashback: parseFloat(u.cashback || 0),
            wagerRequired: parseFloat(u.wagerRequired || 0),
            depositBonusPercent: parseFloat(u.depositBonusPercent || 0),
            usedPromos: Array.isArray(u.usedPromos) ? u.usedPromos : [],
            history: Array.isArray(u.history) ? u.history : [],
            phone: u.phone || null,
            telegramId: u.telegramId || null,
            isPhoneVerified: Boolean(u.isPhoneVerified)
          };
        }
        console.log(`[DB] 📥 Hydrated ${usersRows.length} users from Supabase.`);
      }

      // 2. Fetch promocodes
      const { data: promoRows, error: pErr } = await this.supabase.from('promocodes').select('*');
      if (!pErr && Array.isArray(promoRows) && promoRows.length > 0) {
        if (!this.data.promocodes) this.data.promocodes = {};
        for (const row of promoRows) {
          const p = toCamelCase(row);
          if (!p || !p.code) continue;
          const codeUpper = String(p.code).toUpperCase();
          this.data.promocodes[codeUpper] = {
            id: String(p.id || codeUpper),
            code: codeUpper,
            type: p.type || 'balance',
            amount: parseFloat(p.amount || 0),
            percent: parseFloat(p.percent || 0),
            usesLeft: parseInt(p.usesLeft || 0, 10),
            maxUses: parseInt(p.maxUses || 0, 10),
            active: p.active !== false,
            minTurnover: parseFloat(p.minTurnover || 0)
          };
        }
      }

      // 3. Fetch invoices
      const { data: invRows, error: iErr } = await this.supabase.from('invoices').select('*');
      if (!iErr && Array.isArray(invRows) && invRows.length > 0) {
        if (!this.data.invoices) this.data.invoices = {};
        for (const row of invRows) {
          const inv = toCamelCase(row);
          if (!inv || !inv.invoiceId) continue;
          this.data.invoices[String(inv.invoiceId)] = inv;
        }
      }

      // 4. Fetch withdrawals
      const { data: withRows, error: wErr } = await this.supabase.from('withdrawals').select('*');
      if (!wErr && Array.isArray(withRows) && withRows.length > 0) {
        this.data.withdrawals = withRows.map(toCamelCase);
      }

      // 5. Fetch app settings
      const { data: settingsRows, error: sErr } = await this.supabase.from('app_settings').select('*');
      if (!sErr && Array.isArray(settingsRows) && settingsRows.length > 0) {
        for (const row of settingsRows) {
          if (row.key === 'settings' && row.value) {
            this.data.settings = { ...this.data.settings, ...row.value };
          } else if (row.key === 'treasury' && row.value !== undefined) {
            this.data.treasury = parseFloat(row.value);
          } else if (row.key === 'admins' && Array.isArray(row.value)) {
            const merged = Array.from(new Set([...row.value.map(String), ...DEFAULT_ADMINS]));
            this.data.admins = merged;
          } else if (row.key === 'used_tx_hashes' && Array.isArray(row.value)) {
            this.data.usedTxHashes = row.value;
          }
        }
      }

      // Save local backup file
      this.save();
    } catch (e) {
      console.warn('[DB] ⚠️ Error loading data from Supabase:', e.message);
    }
  }

  load() {
    try {
      if (fs.existsSync(this.dbPath)) {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        const parsed = JSON.parse(raw);
        return {
          users: parsed.users || {},
          sessions: parsed.sessions || {},
          invoices: parsed.invoices || {},
          withdrawals: parsed.withdrawals || [],
          usedTxHashes: parsed.usedTxHashes || [],
          settings: parsed.settings || {
            trc20Wallet: DEFAULT_TRC20,
            tonWallet: DEFAULT_TON
          },
          treasury: parsed.treasury !== undefined ? parseFloat(parsed.treasury) : 5000.00,
          admins: Array.isArray(parsed.admins) && parsed.admins.length > 0 
            ? (SUPERADMIN_ID && !parsed.admins.includes(SUPERADMIN_ID) ? [SUPERADMIN_ID, ...parsed.admins] : parsed.admins)
            : DEFAULT_ADMINS,
          moderators: Array.isArray(parsed.moderators) ? parsed.moderators : [],
          agents: Array.isArray(parsed.agents) ? parsed.agents : [],
          proofs: Array.isArray(parsed.proofs) ? parsed.proofs : [],
          promocodes: (parsed.promocodes && typeof parsed.promocodes === 'object') ? parsed.promocodes : {},
          checks: (parsed.checks && typeof parsed.checks === 'object') ? parsed.checks : {}
        };
      }
    } catch (e) {
      console.error('[DB] Error reading server_db.json:', e.message);
    }
    return {
      users: {},
      sessions: {},
      invoices: {},
      withdrawals: [],
      proofs: [],
      moderators: [],
      agents: [],
      usedTxHashes: [],
      settings: {
        trc20Wallet: DEFAULT_TRC20,
        tonWallet: DEFAULT_TON
      },
      treasury: 5000.00,
      admins: [...DEFAULT_ADMINS],
      promocodes: {},
      checks: {}
    };
  }

  isAdmin(userId) {
    const id = String(userId || '').trim();
    if (!id) return false;
    if (id === SUPERADMIN_ID || DEFAULT_ADMINS.includes(id)) return true;
    if (!Array.isArray(this.data.admins)) this.data.admins = [...DEFAULT_ADMINS];
    return this.data.admins.includes(id);
  }

  setAdmin(targetUserId, makeAdmin) {
    const id = String(targetUserId || '').trim();
    if (!id) return false;
    if (!Array.isArray(this.data.admins)) this.data.admins = [...DEFAULT_ADMINS];
    if (!this.data.admins.includes(SUPERADMIN_ID)) this.data.admins.push(SUPERADMIN_ID);
    
    if (makeAdmin) {
      if (!this.data.admins.includes(id)) {
        this.data.admins.push(id);
      }
    } else {
      if (id === SUPERADMIN_ID) return false; // Superadmin cannot be demoted
      this.data.admins = this.data.admins.filter(a => a !== id);
    }
    this.save();
    return true;
  }

  isModerator(userId) {
    if (process.env.NODE_ENV !== 'production') return true;
    const id = String(userId || '').trim();
    if (!id) return false;
    if (this.isAdmin(id)) return true; // admins имеют все права
    if (!Array.isArray(this.data.moderators)) this.data.moderators = [];
    return this.data.moderators.includes(id);
  }

  isAgent(userId) {
    if (process.env.NODE_ENV !== 'production') return true;
    const id = String(userId || '').trim();
    if (!id) return false;
    if (this.isAdmin(id) || this.isModerator(id)) return true;
    if (!Array.isArray(this.data.agents)) this.data.agents = [];
    return this.data.agents.includes(id);
  }

  setModerator(targetUserId, makeMod) {
    const id = String(targetUserId || '').trim();
    if (!id) return false;
    if (!Array.isArray(this.data.moderators)) this.data.moderators = [];
    if (makeMod) {
      if (!this.data.moderators.includes(id)) this.data.moderators.push(id);
    } else {
      this.data.moderators = this.data.moderators.filter(m => m !== id);
    }
    this.save();
    return true;
  }

  setAgent(targetUserId, makeAgent) {
    const id = String(targetUserId || '').trim();
    if (!id) return false;
    if (!Array.isArray(this.data.agents)) this.data.agents = [];
    if (makeAgent) {
      if (!this.data.agents.includes(id)) this.data.agents.push(id);
    } else {
      this.data.agents = this.data.agents.filter(a => a !== id);
    }
    this.save();
    return true;
  }

  getUserRole(userId) {
    if (this.isAdmin(userId)) return 'admin';
    if (this.isModerator(userId)) return 'moderator';
    if (this.isAgent(userId)) return 'agent';
    return 'user';
  }

  clearAllPromocodes() {
    this.data.promocodes = {};
    this.save();
    if (this.supabase) {
      this.supabase.from('promocodes').delete().neq('code', '__none__').catch(() => {});
    }
    return true;
  }

  resetAllWagers() {
    Object.values(this.data.users || {}).forEach(u => {
      u.wagerRequired = 0;
    });
    this.save();
    return true;
  }

  resetAllBalances(val = 0) {
    Object.values(this.data.users || {}).forEach(u => {
      u.balance = Math.max(0, parseFloat(val) || 0);
    });
    this.save();
    return true;
  }

  resetAllCashback() {
    Object.values(this.data.users || {}).forEach(u => {
      u.cashback = 0;
    });
    this.save();
    return true;
  }

  resetAllHistory() {
    Object.values(this.data.users || {}).forEach(u => {
      u.history = [];
    });
    this.save();
    return true;
  }

  getOverviewStats() {
    const users = Object.values(this.data.users || {});
    const totalUsers = users.length;
    const totalBalance = users.reduce((acc, u) => acc + (u.balance || 0), 0);
    const totalDeposited = users.reduce((acc, u) => acc + (u.totalDeposited || 0), 0);
    const totalWithdrawn = users.reduce((acc, u) => acc + (u.totalWithdrawn || 0), 0);
    const totalTurnover = users.reduce((acc, u) => acc + (u.totalTurnover || 0), 0);
    const treasury = this.data.treasury !== undefined ? this.data.treasury : 5000.00;
    return {
      totalUsers,
      totalBalance: parseFloat(totalBalance.toFixed(2)),
      totalDeposited: parseFloat(totalDeposited.toFixed(2)),
      totalWithdrawn: parseFloat(totalWithdrawn.toFixed(2)),
      totalTurnover: parseFloat(totalTurnover.toFixed(2)),
      treasury: parseFloat(parseFloat(treasury).toFixed(2)),
      admins: this.data.admins || DEFAULT_ADMINS,
      moderators: this.data.moderators || [],
      agents: this.data.agents || []
    };
  }

  getAllUsersSummary() {
    return Object.values(this.data.users || {}).map(u => ({
      id: u.id,
      name: u.name || 'Пользователь',
      balance: u.balance || 0,
      cashback: u.cashback || 0,
      wagerRequired: u.wagerRequired || 0,
      totalTurnover: u.totalTurnover || 0,
      totalDeposited: u.totalDeposited || 0,
      totalWithdrawn: u.totalWithdrawn || 0,
      gamesPlayed: u.gamesPlayed || 0,
      gamesWon: u.gamesWon || 0,
      referralsCount: u.referralsCount || 0,
      referralEarned: u.referralEarned || 0,
      rtp: u.rtp || 'auto',
      isBanned: !!u.isBanned,
      agreedToTerms: !!u.agreedToTerms,
      isSubscribed: !!u.isSubscribed,
      isAdmin: this.isAdmin(u.id),
      historyCount: (u.history || []).length,
      lastSeen: u.lastSeen || null,
      currentGame: u.currentGame || null,
      isOnline: u.lastSeen ? (Date.now() - new Date(u.lastSeen).getTime() < 5 * 60 * 1000) : false,
      status: u.isBanned ? 'banned' : (u.lastSeen && Date.now() - new Date(u.lastSeen).getTime() < 5 * 60 * 1000) ? 'online' : 'offline',
    }));
  }

  getUserFull(userId) {
    const id = String(userId || '').trim();
    const user = this.data.users[id];
    if (!user) return null;
    const userInvoices = Object.values(this.data.invoices || {}).filter(inv => String(inv.userId) === id);
    const userWithdrawals = (this.data.withdrawals || []).filter(w => String(w.userId) === id);
    return {
      ...user,
      wagerRequired: user.wagerRequired || 0,
      rtp: user.rtp || 'auto',
      isBanned: !!user.isBanned,
      agreedToTerms: !!user.agreedToTerms,
      isSubscribed: !!user.isSubscribed,
      isAdmin: this.isAdmin(id),
      invoices: userInvoices,
      withdrawals: userWithdrawals
    };
  }

  updateUserProfile(userId, patch) {
    const user = this.getUser(userId);
    if (patch.balance !== undefined && !isNaN(parseFloat(patch.balance))) {
      user.balance = parseFloat(parseFloat(patch.balance).toFixed(2));
    }
    if (patch.wagerRequired !== undefined && !isNaN(parseFloat(patch.wagerRequired))) {
      user.wagerRequired = parseFloat(Math.max(0, parseFloat(patch.wagerRequired)).toFixed(2));
    }
    if (patch.totalTurnover !== undefined && !isNaN(parseFloat(patch.totalTurnover))) {
      user.totalTurnover = parseFloat(parseFloat(patch.totalTurnover).toFixed(2));
    }
    if (patch.cashback !== undefined && !isNaN(parseFloat(patch.cashback))) {
      user.cashback = parseFloat(Math.max(0, parseFloat(patch.cashback)).toFixed(2));
    }
    if (patch.depositBonusPercent !== undefined && !isNaN(parseFloat(patch.depositBonusPercent))) {
      user.depositBonusPercent = Math.max(0, parseFloat(patch.depositBonusPercent));
    }
    if (patch.totalDeposited !== undefined && !isNaN(parseFloat(patch.totalDeposited))) {
      user.totalDeposited = parseFloat(parseFloat(patch.totalDeposited).toFixed(2));
    }
    if (patch.totalWithdrawn !== undefined && !isNaN(parseFloat(patch.totalWithdrawn))) {
      user.totalWithdrawn = parseFloat(parseFloat(patch.totalWithdrawn).toFixed(2));
    }
    if (patch.gamesPlayed !== undefined && !isNaN(parseInt(patch.gamesPlayed))) {
      user.gamesPlayed = parseInt(patch.gamesPlayed, 10);
    }
    if (patch.gamesWon !== undefined && !isNaN(parseInt(patch.gamesWon))) {
      user.gamesWon = parseInt(patch.gamesWon, 10);
    }
    if (patch.referralsCount !== undefined && !isNaN(parseInt(patch.referralsCount))) {
      user.referralsCount = parseInt(patch.referralsCount, 10);
    }
    if (patch.referralEarned !== undefined && !isNaN(parseFloat(patch.referralEarned))) {
      user.referralEarned = parseFloat(parseFloat(patch.referralEarned).toFixed(2));
    }
    if (patch.rtp !== undefined) {
      user.rtp = ['win', 'lose', 'auto'].includes(patch.rtp) ? patch.rtp : 'auto';
    }
    if (patch.isBanned !== undefined) {
      user.isBanned = !!patch.isBanned;
    }
    if (patch.agreedToTerms !== undefined) {
      user.agreedToTerms = !!patch.agreedToTerms;
    }
    if (patch.isSubscribed !== undefined) {
      user.isSubscribed = !!patch.isSubscribed;
    }
    if (patch.name) {
      user.name = String(patch.name);
    }
    this.save();
    return user;
  }

  save() {
    try {
      fs.writeFileSync(this.dbPath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (e) {
      console.error('[DB] Error writing server_db.json:', e.message);
    }
  }

  // Supabase sync helpers
  async syncUserToSupabase(user) {
    if (!this.supabase || !user) return;
    try {
      const row = toSnakeCase({
        id: String(user.id),
        name: user.name || 'Пользователь',
        username: user.username || null,
        phone: user.phone || null,
        telegramId: user.telegramId || null,
        isPhoneVerified: Boolean(user.isPhoneVerified),
        passwordHash: user.passwordHash || null,
        balance: parseFloat(user.balance || 0),
        totalTurnover: parseFloat(user.totalTurnover || 0),
        totalDeposited: parseFloat(user.totalDeposited || 0),
        totalWithdrawn: parseFloat(user.totalWithdrawn || 0),
        gamesPlayed: parseInt(user.gamesPlayed || 0, 10),
        gamesWon: parseInt(user.gamesWon || 0, 10),
        referralsCount: parseInt(user.referralsCount || 0, 10),
        referralEarned: parseFloat(user.referralEarned || 0),
        referrerId: user.referrerId ? String(user.referrerId) : null,
        agreedToTerms: Boolean(user.agreedToTerms),
        rtp: user.rtp || 'auto',
        isBanned: Boolean(user.isBanned),
        cashback: parseFloat(user.cashback || 0),
        wagerRequired: parseFloat(user.wagerRequired || 0),
        depositBonusPercent: parseFloat(user.depositBonusPercent || 0),
        usedPromos: Array.isArray(user.usedPromos) ? user.usedPromos : [],
        history: Array.isArray(user.history) ? user.history : []
      });
      await this.supabase.from('users').upsert(row, 'id');
    } catch (e) {
      console.warn(`[Supabase] Sync user ${user.id} error:`, e.message);
    }
  }

  async syncInvoiceToSupabase(inv) {
    if (!this.supabase || !inv) return;
    try {
      const row = toSnakeCase({
        invoiceId: String(inv.invoiceId),
        userId: String(inv.userId),
        method: inv.method || 'unknown',
        amount: parseFloat(inv.amount || inv.baseAmount || 0),
        status: inv.status || 'active',
        payUrl: inv.payUrl || null,
        walletAddress: inv.walletAddress || null,
        baseAmount: inv.baseAmount ? parseFloat(inv.baseAmount) : null,
        expectedAmount: inv.expectedAmount ? parseFloat(inv.expectedAmount) : null,
        expectedCryptoAmount: inv.expectedCryptoAmount ? parseFloat(inv.expectedCryptoAmount) : null,
        exactAmount: inv.exactAmount ? parseFloat(inv.exactAmount) : null,
        rate: inv.rate ? parseFloat(inv.rate) : null,
        currency: inv.currency || null,
        expiresAt: inv.expiresAt || null,
        createdAt: inv.createdAt || Date.now()
      });
      await this.supabase.from('invoices').upsert(row, 'invoice_id');
    } catch (e) {
      console.warn(`[Supabase] Sync invoice ${inv.invoiceId} error:`, e.message);
    }
  }

  async syncWithdrawalToSupabase(w) {
    if (!this.supabase || !w) return;
    try {
      const row = toSnakeCase({
        id: String(w.id),
        userId: String(w.userId),
        amount: parseFloat(w.amount || 0),
        method: w.method || 'unknown',
        address: w.address || null,
        checkUrl: w.checkUrl || null,
        chequeId: w.chequeId || null,
        status: w.status || 'pending',
        processedBy: w.processedBy || null,
        processedAt: w.processedAt || null,
        createdAt: w.createdAt || new Date().toISOString()
      });
      await this.supabase.from('withdrawals').upsert(row, 'id');
    } catch (e) {
      console.warn(`[Supabase] Sync withdrawal ${w.id} error:`, e.message);
    }
  }

  async syncPromocodeToSupabase(promo) {
    if (!this.supabase || !promo) return;
    try {
      const row = toSnakeCase({
        id: String(promo.id || promo.code),
        code: String(promo.code).toUpperCase(),
        type: promo.type || 'balance',
        amount: parseFloat(promo.amount || 0),
        percent: parseFloat(promo.percent || 0),
        usesLeft: parseInt(promo.usesLeft || 0, 10),
        maxUses: parseInt(promo.maxUses || 0, 10),
        active: promo.active !== false
      });
      await this.supabase.from('promocodes').upsert(row, 'code');
    } catch (e) {
      console.warn(`[Supabase] Sync promo ${promo.code} error:`, e.message);
    }
  }

  async syncSettingsToSupabase() {
    if (!this.supabase) return;
    try {
      await this.supabase.from('app_settings').upsert({ key: 'settings', value: this.data.settings || {} }, 'key');
      await this.supabase.from('app_settings').upsert({ key: 'treasury', value: parseFloat(this.data.treasury || 100) }, 'key');
      await this.supabase.from('app_settings').upsert({ key: 'admins', value: this.data.admins || DEFAULT_ADMINS }, 'key');
      await this.supabase.from('app_settings').upsert({ key: 'used_tx_hashes', value: this.data.usedTxHashes || [] }, 'key');
    } catch (e) {
      console.warn('[Supabase] Sync settings error:', e.message);
    }
  }

  // Non-JWT Sessions management
  async saveSession(sessionObj) {
    if (!this.data.sessions) this.data.sessions = {};
    this.data.sessions[sessionObj.token] = sessionObj;
    this.save();
    if (this.supabase) {
      try {
        await this.supabase.from('sessions').upsert({
          token: sessionObj.token,
          user_id: sessionObj.userId,
          user_agent: sessionObj.userAgent,
          created_at: sessionObj.createdAt,
          expires_at: sessionObj.expiresAt
        }, 'token');
      } catch (e) {
        console.warn('[Supabase] Save session error:', e.message);
      }
    }
  }

  async getSession(token) {
    if (!token) return null;
    if (this.data.sessions && this.data.sessions[token]) {
      return this.data.sessions[token];
    }
    if (this.supabase) {
      try {
        const { data, error } = await this.supabase.from('sessions').select('*', { token });
        const row = Array.isArray(data) ? data[0] : data;
        if (row && !error) {
          const session = {
            token: row.token,
            userId: row.user_id,
            userAgent: row.user_agent,
            createdAt: row.created_at,
            expiresAt: row.expires_at
          };
          if (!this.data.sessions) this.data.sessions = {};
          this.data.sessions[token] = session;
          return session;
        }
      } catch (e) {}
    }
    return null;
  }

  async deleteSession(token) {
    if (!token) return;
    if (this.data.sessions) delete this.data.sessions[token];
    this.save();
    if (this.supabase) {
      try {
        await this.supabase.from('sessions').delete({ token });
      } catch (e) {}
    }
  }

  // Web user auth helpers
  findUserByUsername(username) {
    const clean = String(username || '').trim().toLowerCase();
    if (!clean) return null;
    return Object.values(this.data.users || {}).find(u =>
      (u.username && u.username.toLowerCase() === clean) ||
      (String(u.id).toLowerCase() === clean)
    ) || null;
  }

  async registerUser({ username, password, name }) {
    const clean = username.trim().toLowerCase();
    const id = `u_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const passwordHash = hashPassword(password);
    const user = {
      id,
      name: name || clean,
      username: clean,
      passwordHash,
      balance: 0.00,
      cashback: 0.00,
      wagerRequired: 0.00,
      depositBonusPercent: 0,
      totalTurnover: 0.00,
      totalDeposited: 0.00,
      totalWithdrawn: 0.00,
      gamesPlayed: 0,
      gamesWon: 0,
      referralsCount: 0,
      referralEarned: 0.00,
      rtp: 'auto',
      isBanned: false,
      agreedToTerms: false,
      history: [],
      usedPromos: []
    };
    this.data.users[id] = user;
    this.save();
    await this.syncUserToSupabase(user);
    return user;
  }

  verifyUserPassword(username, password) {
    const user = this.findUserByUsername(username);
    if (!user || !user.passwordHash) return null;
    const ok = verifyPassword(password, user.passwordHash);
    return ok ? user : null;
  }

  // Standalone Phone + Password Auth Helpers
  findUserByPhone(rawPhone) {
    const clean = normalizePhone(rawPhone);
    if (!clean) return null;
    return Object.values(this.data.users || {}).find(u =>
      u.phone && normalizePhone(u.phone) === clean
    ) || null;
  }

  findUserByEmail(email) {
    if (!email) return null;
    const clean = String(email).trim().toLowerCase();
    return Object.values(this.data.users).find(
      u => u.email && String(u.email).trim().toLowerCase() === clean
    ) || null;
  }

  async registerUserWithGoogle({ googleId, email, name, avatar, referrerId }) {
    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    const id = `u_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const user = {
      id,
      name: (name && String(name).trim()) ? String(name).trim() : (cleanEmail ? cleanEmail.split('@')[0] : 'Игрок'),
      username: null,
      email: cleanEmail,
      googleId: String(googleId),
      avatar: avatar || null,
      phone: null,
      passwordHash: null,
      isPhoneVerified: false,
      telegramId: null,
      referrerId: referrerId ? String(referrerId) : null,
      balance: 0.00,
      cashback: 0.00,
      wagerRequired: 0.00,
      depositBonusPercent: 0,
      totalTurnover: 0.00,
      totalDeposited: 0.00,
      totalWithdrawn: 0.00,
      gamesPlayed: 0,
      gamesWon: 0,
      referralsCount: 0,
      referralEarned: 0.00,
      rtp: 'auto',
      isBanned: false,
      agreedToTerms: false,
      isSubscribed: false,
      history: [],
      usedPromos: []
    };

    if (referrerId && this.data.users[referrerId]) {
      this.data.users[referrerId].referralsCount = (this.data.users[referrerId].referralsCount || 0) + 1;
      this.syncUserToSupabase(this.data.users[referrerId]).catch(() => {});
    }

    this.data.users[id] = user;
    this.save();
    await this.syncUserToSupabase(user);
    console.log(`[GoogleAuth] 🌐 New web user registered with Google: ${cleanEmail || googleId} (ID: ${id})`);
    return user;
  }

  async registerUserWithPhone({ phone, password, name, referrerId }) {
    const cleanPhone = normalizePhone(phone);
    const id = `u_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const passwordHash = hashPassword(password);
    const user = {
      id,
      name: (name && String(name).trim()) ? String(name).trim() : `Игрок ${cleanPhone.slice(-4)}`,
      username: null,
      phone: cleanPhone,
      passwordHash,
      isPhoneVerified: false,
      telegramId: null,
      referrerId: referrerId ? String(referrerId) : null,
      balance: 0.00,
      cashback: 0.00,
      wagerRequired: 0.00,
      depositBonusPercent: 0,
      totalTurnover: 0.00,
      totalDeposited: 0.00,
      totalWithdrawn: 0.00,
      gamesPlayed: 0,
      gamesWon: 0,
      referralsCount: 0,
      referralEarned: 0.00,
      rtp: 'auto',
      isBanned: false,
      agreedToTerms: false,
      isSubscribed: false,
      history: [],
      usedPromos: []
    };

    if (referrerId && this.data.users[referrerId]) {
      this.data.users[referrerId].referralsCount = (this.data.users[referrerId].referralsCount || 0) + 1;
      this.syncUserToSupabase(this.data.users[referrerId]).catch(() => {});
    }

    this.data.users[id] = user;
    this.save();
    await this.syncUserToSupabase(user);
    console.log(`[PhoneAuth] 📱 New web user registered with phone: ${cleanPhone} (ID: ${id})`);
    return user;
  }

  verifyUserPhonePassword(rawPhone, password) {
    const user = this.findUserByPhone(rawPhone);
    if (!user || !user.passwordHash) return null;
    const ok = verifyPassword(password, user.passwordHash);
    return ok ? user : null;
  }

  async bindPhoneToUser(userId, rawPhone, password) {
    const cleanPhone = normalizePhone(rawPhone);
    const id = String(userId || '').trim();
    const user = this.getUser(id);
    if (!user) return { success: false, error: 'Пользователь не найден' };

    const existing = this.findUserByPhone(cleanPhone);
    if (existing && String(existing.id) !== id) {
      return { success: false, error: 'Этот номер телефона уже привязан к другому аккаунту' };
    }

    user.phone = cleanPhone;
    if (password) {
      user.passwordHash = hashPassword(password);
    }
    this.save();
    await this.syncUserToSupabase(user);
    console.log(`[PhoneAuth] 🔗 User ${id} bound phone ${cleanPhone} to their profile`);
    return { success: true, user };
  }

  redeemPromocode(userId, rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!this.data.promocodes) this.data.promocodes = {};
    const promo = this.data.promocodes[code];
    if (!promo) {
      return { success: false, error: `Промокод "${rawCode}" не существует` };
    }
    if (!promo.active) {
      return { success: false, error: 'Промокод деактивирован администратором' };
    }
    if (promo.usesLeft <= 0) {
      return { success: false, error: 'Лимит активаций промокода исчерпан' };
    }
    const user = this.getUser(userId);
    const minTurnover = Math.max(0, parseFloat(promo.minTurnover) || 0);
    const userTurnover = parseFloat(user.totalTurnover) || 0;
    if (minTurnover > 0 && userTurnover < minTurnover) {
      return {
        success: false,
        error: `Для активации требуется оборот ставок от $${minTurnover.toFixed(2)} (ваш текущий оборот: $${userTurnover.toFixed(2)})`
      };
    }
    if (!user.usedPromos) user.usedPromos = [];
    if (user.usedPromos.includes(code)) {
      return { success: false, error: 'Вы уже активировали этот промокод!' };
    }

    user.usedPromos.push(code);
    promo.usesLeft = Math.max(0, (promo.usesLeft || 1) - 1);

    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const isDepositBonus = promo.type === 'deposit_bonus';

    if (isDepositBonus) {
      const bonusPct = parseFloat(promo.percent || promo.amount) || 20;
      user.depositBonusPercent = parseFloat(((user.depositBonusPercent || 0) + bonusPct).toFixed(1));

      user.history.unshift({
        id: Date.now() + Math.floor(Math.random() * 1000),
        type: 'promo',
        title: `Промокод ${code} (+${bonusPct}% к депозиту)`,
        time: `Сегодня, ${dateStr}`,
        amount: bonusPct,
        status: 'АКТИВИРОВАН'
      });

      this.save();
      return {
        success: true,
        type: 'deposit_bonus',
        percent: bonusPct,
        bonusPercent: user.depositBonusPercent,
        user,
        promo,
        message: `Промокод ${code} активирован! Вы получили +${bonusPct}% к следующему пополнению!`
      };
    } else {
      const amt = parseFloat(promo.amount) || 10;
      user.balance = parseFloat(((user.balance || 0) + amt).toFixed(2));
      user.wagerRequired = parseFloat(((user.wagerRequired || 0) + amt).toFixed(2));

      user.history.unshift({
        id: Date.now() + Math.floor(Math.random() * 1000),
        type: 'promo',
        title: `Промокод ${code}`,
        time: `Сегодня, ${dateStr}`,
        amount: amt,
        status: 'ЗАЧИСЛЕНО'
      });

      this.save();
      return {
        success: true,
        type: 'balance',
        amount: amt,
        user,
        promo,
        message: `Промокод ${code} активирован! +$${amt.toFixed(2)} зачислено на баланс!`
      };
    }
  }

  _hashCheckPassword(password) {
    return crypto.createHash('sha256').update(String(password || '')).digest('hex');
  }

  createCheck(userId, { amount, maxUses, password, description }) {
    if (!this.data.checks) this.data.checks = {};
    const user = this.getUser(userId);
    const perUse = parseFloat(Number(amount).toFixed(2));
    const uses = parseInt(maxUses, 10);

    if (!Number.isFinite(perUse) || perUse < 0.01) {
      return { success: false, error: 'Минимальная сумма на активацию — $0.01' };
    }
    if (!Number.isInteger(uses) || uses < 1 || uses > 10000) {
      return { success: false, error: 'Количество активаций должно быть от 1 до 10 000' };
    }

    const totalCost = parseFloat((perUse * uses).toFixed(2));
    if (!Number.isFinite(totalCost) || totalCost <= 0) {
      return { success: false, error: 'Некорректная сумма чека' };
    }
    if ((user.balance || 0) < totalCost) {
      return { success: false, error: `Недостаточно средств. Нужно $${totalCost.toFixed(2)}` };
    }

    let code = '';
    for (let i = 0; i < 10; i++) {
      const candidate = 'CHK-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      if (!this.data.checks[candidate]) {
        code = candidate;
        break;
      }
    }
    if (!code) return { success: false, error: 'Не удалось сгенерировать код чека' };

    const cleanPassword = String(password || '').trim();
    const cleanDesc = String(description || '').trim().slice(0, 120);

    // Deduct totalCost upfront so checks never work on debt
    user.balance = parseFloat(Math.max(0, (user.balance || 0) - totalCost).toFixed(2));
    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'check_create',
      title: `Чек ${code} (${uses}×$${perUse.toFixed(2)})`,
      time: `Сегодня, ${dateStr}`,
      amount: -totalCost,
      status: 'СОЗДАН'
    });

    const check = {
      code,
      creatorId: String(userId),
      creatorName: user.name || 'Пользователь',
      amount: perUse,
      maxUses: uses,
      usesLeft: uses,
      hasPassword: Boolean(cleanPassword),
      passwordHash: cleanPassword ? this._hashCheckPassword(cleanPassword) : null,
      description: cleanDesc,
      usedBy: [],
      active: true,
      createdAt: new Date().toISOString()
    };

    this.data.checks[code] = check;
    this.save();

    const { passwordHash, ...publicCheck } = check;
    return {
      success: true,
      check: publicCheck,
      user,
      message: `Чек ${code} создан на $${totalCost.toFixed(2)}!`
    };
  }

  redeemCheck(userId, { code, password }) {
    if (!this.data.checks) this.data.checks = {};
    const cleanCode = String(code || '').trim().toUpperCase();
    const check = this.data.checks[cleanCode];

    if (!check) {
      return { success: false, error: 'Чек не найден' };
    }
    if (!check.active || check.usesLeft <= 0) {
      return { success: false, error: 'Чек уже полностью использован или отменён' };
    }
    if (String(check.creatorId) === String(userId)) {
      return { success: false, error: 'Нельзя активировать собственный чек' };
    }
    if (Array.isArray(check.usedBy) && check.usedBy.includes(String(userId))) {
      return { success: false, error: 'Вы уже активировали этот чек' };
    }

    if (check.hasPassword) {
      const passStr = String(password || '').trim();
      if (!passStr) {
        return { success: false, needPassword: true, error: 'Для этого чека требуется пароль' };
      }
      const inputHash = Buffer.from(this._hashCheckPassword(passStr));
      const storedHash = Buffer.from(String(check.passwordHash || ''));
      if (inputHash.length !== storedHash.length || !crypto.timingSafeEqual(inputHash, storedHash)) {
        return { success: false, needPassword: true, error: 'Неверный пароль от чека' };
      }
    }

    const user = this.getUser(userId);
    const amt = parseFloat(check.amount) || 0;
    if (amt <= 0) {
      return { success: false, error: 'Некорректная сумма чека' };
    }

    check.usesLeft = Math.max(0, (check.usesLeft || 0) - 1);
    if (!Array.isArray(check.usedBy)) check.usedBy = [];
    check.usedBy.push(String(userId));
    if (check.usesLeft <= 0) {
      check.active = false;
    }

    user.balance = parseFloat(((user.balance || 0) + amt).toFixed(2));
    user.wagerRequired = parseFloat(((user.wagerRequired || 0) + amt).toFixed(2));
    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'check_redeem',
      title: check.description ? `Чек ${cleanCode}: ${check.description}` : `Чек ${cleanCode}`,
      time: `Сегодня, ${dateStr}`,
      amount: amt,
      status: 'ЗАЧИСЛЕНО'
    });

    this.save();
    this.syncUserToSupabase(user).catch(() => {});
    return {
      success: true,
      amount: amt,
      description: check.description || '',
      creatorName: check.creatorName || '',
      user,
      message: `Чек ${cleanCode} активирован! +$${amt.toFixed(2)} зачислено на баланс!`
    };
  }

  cancelCheck(userId, code) {
    if (!this.data.checks) this.data.checks = {};
    const cleanCode = String(code || '').trim().toUpperCase();
    const check = this.data.checks[cleanCode];
    if (!check) return { success: false, error: 'Чек не найден' };
    if (String(check.creatorId) !== String(userId)) {
      return { success: false, error: 'Нет прав на отмену этого чека' };
    }
    if (!check.active || check.usesLeft <= 0) {
      return { success: false, error: 'Чек уже неактивен' };
    }

    const refund = parseFloat((check.amount * check.usesLeft).toFixed(2));
    check.active = false;
    check.usesLeft = 0;

    const user = this.getUser(userId);
    user.balance = parseFloat(((user.balance || 0) + refund).toFixed(2));
    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'check_cancel',
      title: `Возврат чека ${cleanCode}`,
      time: `Сегодня, ${dateStr}`,
      amount: refund,
      status: 'ВОЗВРАТ'
    });

    this.save();
    this.syncUserToSupabase(user).catch(() => {});
    return {
      success: true,
      refund,
      user,
      message: `Чек отменён, возвращено $${refund.toFixed(2)}`
    };
  }

  findUserByTelegramId(tgId) {
    const sId = String(tgId || '').trim();
    if (!sId) return null;
    if (this.data.users[sId]) return this.data.users[sId];
    return Object.values(this.data.users).find(u => String(u.telegramId || '') === sId) || null;
  }

  getUser(userId, defaultName = 'Пользователь') {
    const id = String(userId || '3982051');
    if (!this.data.users[id]) {
      this.data.users[id] = {
        id,
        name: defaultName,
        balance: 0.00,
        cashback: 0.00,
        wagerRequired: 0.00,
        depositBonusPercent: 0,
        totalTurnover: 0.00,
        totalDeposited: 0.00,
        totalWithdrawn: 0.00,
        gamesPlayed: 0,
        gamesWon: 0,
        referralsCount: 0,
        referralEarned: 0.00,
        rtp: 'auto',
        isBanned: false,
        agreedToTerms: false,
        isSubscribed: false,
        history: []
      };
      this.save();
      this.syncUserToSupabase(this.data.users[id]);
    }
    if (this.data.users[id].cashback === undefined) this.data.users[id].cashback = 0.00;
    if (this.data.users[id].wagerRequired === undefined) this.data.users[id].wagerRequired = 0.00;
    if (this.data.users[id].depositBonusPercent === undefined) this.data.users[id].depositBonusPercent = 0;
    if (this.data.users[id].rtp === undefined) this.data.users[id].rtp = 'auto';
    if (this.data.users[id].isBanned === undefined) this.data.users[id].isBanned = false;
    if (this.data.users[id].agreedToTerms === undefined) this.data.users[id].agreedToTerms = false;
    if (this.data.users[id].isSubscribed === undefined) this.data.users[id].isSubscribed = false;
    if (this.data.users[id].phone === undefined) this.data.users[id].phone = null;
    if (this.data.users[id].telegramId === undefined) this.data.users[id].telegramId = id.startsWith('u_') ? null : id;
    if (this.data.users[id].isPhoneVerified === undefined) this.data.users[id].isPhoneVerified = false;
    if (this.data.users[id].botBet === undefined) this.data.users[id].botBet = 0.00;
    if (this.data.users[id].botThrows === undefined) this.data.users[id].botThrows = true;
    if (this.data.users[id].netProfit === undefined) {
      let net = 0;
      if (Array.isArray(this.data.users[id].history)) {
        this.data.users[id].history.forEach(h => {
          if (h.type === 'game') {
            net += (typeof h.amount === 'number' ? h.amount : parseFloat(h.amount) || 0);
          }
        });
      }
      this.data.users[id].netProfit = parseFloat(net.toFixed(2));
    }
    return this.data.users[id];
  }

  recordBet(userId, { game, betAmount, winAmount, isWin, multiplier }) {
    const user = this.getUser(userId);
    const bet = Math.max(0, parseFloat(betAmount) || 0);
    let win = Math.max(0, parseFloat(winAmount) || 0);
    let won = Boolean(isWin);

    // CRITICAL: Hard Server-Side RTP Guard
    const globalRtp = this.data.settings?.globalRtp || 'auto';
    const gameRtp = game === 'Crash' 
      ? (this.data.settings?.crashRtp || globalRtp)
      : (game === 'Апгрейдер' ? (this.data.settings?.upgraderRtp || globalRtp) : globalRtp);

    const isForcedLose = user.rtp === 'lose' || globalRtp === 'lose' || gameRtp === 'lose';
    if (isForcedLose && won) {
      console.log(`[RTP GUARD] 🛑 HARD SERVER BLOCK: User ${userId} requested win $${win} in ${game}, but RTP is 'lose'! Overridden to 100% loss.`);
      won = false;
      win = 0;
    }

    // Turnover accumulates every single bet across all games
    user.totalTurnover = parseFloat(((user.totalTurnover || 0) + bet).toFixed(2));
    user.gamesPlayed = (user.gamesPlayed || 0) + 1;
    if (won) {
      user.gamesWon = (user.gamesWon || 0) + 1;
    }

    // Cumulative net profit across all games
    const roundNet = parseFloat((win - bet).toFixed(2));
    user.netProfit = parseFloat(((user.netProfit || 0) + roundNet).toFixed(2));

    // Deduct bet from required wager turnover
    if (user.wagerRequired && user.wagerRequired > 0) {
      user.wagerRequired = parseFloat(Math.max(0, user.wagerRequired - bet).toFixed(2));
    }

    // IMPORTANT: The bet amount is ALREADY deducted from user.balance when placed (via syncBalance from the frontend).
    // Therefore:
    // - On WIN: add the full payout (winAmount), which restores the stake and adds the profit.
    // - On LOSS: do NOT deduct the bet again (balance was already debited at game start).
    if (win > 0) {
      user.balance = parseFloat(((user.balance || 0) + win).toFixed(2));
    }

    const displayAmount = won ? win : -bet;
    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'game',
      title: `${game || 'Игра'}: ${won ? `x${(multiplier || 1).toFixed(2)}` : 'Ставка'}`,
      time: `Сегодня, ${dateStr}`,
      amount: parseFloat(displayAmount.toFixed(2)),
      status: won ? 'ВЫИГРЫШ' : 'ПРОИГРЫШ'
    });

    if (user.history.length > 80) {
      user.history = user.history.slice(0, 80);
    }

    this.save();
    return user;
  }

  recordDeposit(userId, { amount, method, invoiceId }) {
    const user = this.getUser(userId);
    const amt = parseFloat(amount) || 0;

    // Apply active promocode deposit bonus if present
    const bonusPct = parseFloat(user.depositBonusPercent) || 0;
    let bonusAmount = 0;
    if (bonusPct > 0) {
      bonusAmount = parseFloat((amt * (bonusPct / 100)).toFixed(2));
      user.depositBonusPercent = 0; // consumed on deposit
    }

    const totalCredited = parseFloat((amt + bonusAmount).toFixed(2));
    user.balance = parseFloat(((user.balance || 0) + totalCredited).toFixed(2));
    user.totalDeposited = parseFloat(((user.totalDeposited || 0) + amt).toFixed(2));
    // Wager requirement: 1.5x of deposited/credited amount
    const wagerToAdd = parseFloat((totalCredited * 1.5).toFixed(2));
    user.wagerRequired = parseFloat(((user.wagerRequired || 0) + wagerToAdd).toFixed(2));

    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const methodNames = {
      xrocket: 'xRocket',
      cryptobot: 'CryptoBot',
      laveshka: 'Lave Pay',
      stars: 'Telegram Stars',
      gifts: 'Telegram Подарки',
      usdt_trc20: 'USDT TRC-20',
      gram_ton: 'Gram (TON)'
    };
    const methodName = methodNames[method] || method || 'CryptoBot';

    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'dep',
      title: bonusAmount > 0 
        ? `Депозит ${methodName} (+${bonusPct}% бонус: +$${bonusAmount.toFixed(2)})`
        : `Депозит ${methodName} (${invoiceId || ''})`,
      time: `Сегодня, ${dateStr}`,
      amount: totalCredited,
      status: 'УСПЕШНО'
    });

    // 15% referral commission reward to referrer
    if (user.referrerId && this.data.users[user.referrerId]) {
      const referrer = this.data.users[user.referrerId];
      const bonus = parseFloat((amt * 0.15).toFixed(2));
      referrer.balance = parseFloat(((referrer.balance || 0) + bonus).toFixed(2));
      referrer.referralEarned = parseFloat(((referrer.referralEarned || 0) + bonus).toFixed(2));
      referrer.history.unshift({
        id: Date.now() + Math.floor(Math.random() * 1000),
        type: 'ref',
        title: `Бонус 15% от реферала (${user.name || user.id})`,
        time: `Сегодня, ${dateStr}`,
        amount: bonus,
        status: 'ЗАЧИСЛЕНО'
      });
      if (telegramBot && referrer.id) {
        try {
          const safeRefName = escapeHtml(user.name || user.id);
          telegramBot.sendMessage(
            referrer.id,
            `🎁 <b>Реферальный бонус!</b>\nВаш реферал <b>${safeRefName}</b> пополнил баланс на <b>$${amt.toFixed(2)}</b>.\nВам начислено 15%: <b>+$${bonus.toFixed(2)}</b>!`,
            { parse_mode: 'HTML' }
          ).catch(() => {});
        } catch (e) {}
      }
    }

    if (user.history.length > 80) {
      user.history = user.history.slice(0, 80);
    }

    this.save();
    return user;
  }

  recordWithdrawal(userId, { amount, method, address, checkUrl, chequeId }) {
    const user = this.getUser(userId);
    const amt = parseFloat(amount) || 0;
    user.balance = parseFloat(Math.max(0, (user.balance || 0) - amt).toFixed(2));
    user.totalWithdrawn = parseFloat(((user.totalWithdrawn || 0) + amt).toFixed(2));

    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const methodNames = {
      xrocket: 'xRocket',
      cryptobot: 'CryptoBot',
      laveshka: 'Lave Pay',
      stars: 'Telegram Stars',
      gifts: 'Telegram Подарки',
      usdt_trc20: 'USDT TRC-20',
      gram_ton: 'Gram (TON)'
    };
    const methodName = methodNames[method] || method || 'CryptoBot';

    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'with',
      title: `Вывод ${methodName} (Чек)`,
      time: `Сегодня, ${dateStr}`,
      amount: -amt,
      status: 'ВЫПЛАЧЕНО',
      checkUrl: checkUrl || address
    });

    if (user.history.length > 80) {
      user.history = user.history.slice(0, 80);
    }

    this.data.withdrawals.unshift({
      id: `w_${Date.now()}`,
      userId,
      amount: amt,
      method,
      address: address || checkUrl,
      checkUrl: checkUrl || address,
      chequeId,
      status: 'completed',
      createdAt: new Date().toISOString()
    });

    this.save();
    return user;
  }

  recordProof({ userId, username, firstName, photoFileId = null, imageData = null, link = '', caption = '', actionType = 'task', taskType = 'other' }) {
    if (!this.data.proofs) this.data.proofs = [];
    const proofId = `prf_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const proof = {
      id: proofId,
      userId: String(userId),
      username: username ? String(username) : null,
      firstName: firstName ? String(firstName) : 'Пользователь',
      photoFileId: photoFileId ? String(photoFileId) : null,
      imageData: imageData ? String(imageData) : null,
      link: String(link || '').trim(),
      caption: String(caption || '').trim(),
      actionType: String(actionType || 'task'),
      taskType: String(taskType || 'other'),
      status: 'pending', // 'pending' | 'approved' | 'rejected'
      createdAt: new Date().toISOString(),
      processedBy: null,
      processedAt: null,
      messageRefs: []
    };
    this.data.proofs.unshift(proof);
    if (this.data.proofs.length > 300) {
      this.data.proofs = this.data.proofs.slice(0, 300);
    }
    this.save();
    return proof;
  }

  updateProofStatus(proofId, status, adminName = 'Администратор') {
    if (!this.data.proofs) this.data.proofs = [];
    const proof = this.data.proofs.find(p => p.id === proofId);
    if (!proof) return null;
    proof.status = status;
    proof.processedBy = adminName;
    proof.processedAt = new Date().toISOString();
    this.save();
    return proof;
  }
}

const db = new DatabaseManager();

// ==========================================
// AUTHENTICATION API (NON-JWT SESSION AUTH)
// ==========================================
app.use(authMiddleware(db, {
  publicPaths: [
    '/api/telegram-webhook',
    '/api/payments/laveshka/webhook',
    '/api/health',
    '/api/crash/state',
    '/api/crash/stream',
    '/api/settings/public',
    '/api/payments/crypto-rates',
    '/api/promocodes/list',
    '/api/config',
    '/api/auth/telegram',
    '/api/auth/register',
    '/api/auth/login',
    '/api/auth/phone/register',
    '/api/auth/phone/login',
    '/api/auth/phone/send-otp',
    '/api/auth/phone/verify-otp',
    '/api/auth/google',
    '/api/auth/google/callback',
    '/api/admin/check',
    '/api/subscription/check',
    '/api/subscription/status',
    '/api/support/ticket',
    ...(process.env.NODE_ENV === 'test' ? ['/api/auth/dev-login'] : [])
  ],
  publicPrefixes: [
    '/assets',
    '/public',
    '/api/subscription'
  ]
}));

// Public App Configuration API (supplies client with non-secret environment configs)
app.get('/api/config', (req, res) => {
  res.json({
    botUsername: BOT_USERNAME,
    channelUsername: CHANNEL_USERNAME,
    channelUrl: CHANNEL_URL,
    creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
    creatorChannelUrl: CREATOR_CHANNEL_URL,
    chatUrl: GAME_CHAT_URL,
    mandatorySubscriptions: MANDATORY_SUBSCRIPTIONS.map(s => ({
      id: s.id,
      name: s.name,
      title: s.title,
      username: s.username,
      url: s.url
    })),
    supportUsername: SUPPORT_USERNAME,
    supportUrl: SUPPORT_URL,
    termsUrl: TERMS_URL,
    rulesUrl: RULES_URL,
    privacyUrl: PRIVACY_URL,
    superAdminId: SUPERADMIN_ID,
    xrocketPayUrl: XROCKET_PAY_URL,
    cryptobotPayUrl: CRYPTOBOT_PAY_URL,
    trc20Wallet: db.data.settings?.trc20Wallet || DEFAULT_TRC20,
    tonWallet: db.data.settings?.tonWallet || DEFAULT_TON,
    starsPerUsd: STARS_PER_USD,
    giftsReceiverUsername: GIFTS_RECEIVER_USERNAME
  });
});

// Telegram WebApp HMAC authentication -> Issues non-JWT session
app.post('/api/auth/telegram', async (req, res) => {
  const { initData } = req.body;
  if (!initData) {
    return res.status(400).json({ success: false, error: 'Telegram initData обязателен' });
  }

  const tgUser = verifyInitData(initData, BOT_TOKEN);
  if (!tgUser) {
    return res.status(401).json({ success: false, error: 'Неверные или устаревшие данные Telegram initData' });
  }

  const user = db.getUser(tgUser.id, tgUser.firstName);
  if (tgUser.username) user.username = tgUser.username;

  if (tgUser.startParam && !user.referrerId) {
    const refMatch = tgUser.startParam.match(/^ref_?(\w+)/);
    const refId = refMatch ? refMatch[1] : tgUser.startParam;
    if (refId && refId !== tgUser.id) {
      user.referrerId = refId;
      const referrer = db.getUser(refId);
      referrer.referralsCount = (referrer.referralsCount || 0) + 1;
      db.syncUserToSupabase(referrer);
    }
  }

  db.save();
  db.syncUserToSupabase(user);

  const session = await createSession(db, user.id, req.headers['user-agent']);
  res.json({
    success: true,
    token: session.token,
    user,
    isAdmin: db.isAdmin(user.id)
  });
});

// Direct Web Register
app.post('/api/auth/register', async (req, res) => {
  const { username, password, name } = req.body;
  if (!username || !password) {
    return res.status(400).json({ success: false, error: 'Логин и пароль обязательны' });
  }
  const cleanUsername = username.trim().toLowerCase();
  if (cleanUsername.length < 3) {
    return res.status(400).json({ success: false, error: 'Логин должен быть не короче 3 символов' });
  }
  if (password.length < 4) {
    return res.status(400).json({ success: false, error: 'Пароль должен быть не короче 4 символов' });
  }

  const existing = db.findUserByUsername(cleanUsername);
  if (existing) {
    return res.status(400).json({ success: false, error: 'Пользователь с таким логином уже зарегистрирован' });
  }

  const user = await db.registerUser({ username: cleanUsername, password, name: name || cleanUsername });
  const session = await createSession(db, user.id, req.headers['user-agent']);
  res.json({
    success: true,
    token: session.token,
    user,
    isAdmin: db.isAdmin(user.id)
  });
});

// Direct Web Login
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ success: false, error: 'Укажите логин и пароль' });
  }

  const user = db.verifyUserPassword(username.trim().toLowerCase(), password);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Неверный логин или пароль' });
  }

  const session = await createSession(db, user.id, req.headers['user-agent']);
  res.json({
    success: true,
    token: session.token,
    user,
    isAdmin: db.isAdmin(user.id)
  });
});

// Phone + Password Register (Standalone Web & Future SMS OTP Ready)
app.post('/api/auth/phone/register', async (req, res) => {
  const { phone, password, name, referrerId } = req.body;
  if (!phone || !password) {
    return res.status(400).json({ success: false, error: 'Номер телефона и пароль обязательны' });
  }

  const cleanPhone = normalizePhone(phone);
  if (!isValidPhone(cleanPhone)) {
    return res.status(400).json({ success: false, error: 'Некорректный номер телефона. Введите в международном формате (например, +79991234567)' });
  }

  if (String(password).length < 6) {
    return res.status(400).json({ success: false, error: 'Пароль должен содержать не менее 6 символов' });
  }

  const existing = db.findUserByPhone(cleanPhone);
  if (existing) {
    return res.status(400).json({ success: false, error: 'Пользователь с таким номером телефона уже зарегистрирован' });
  }

  const user = await db.registerUserWithPhone({
    phone: cleanPhone,
    password,
    name: name || '',
    referrerId
  });

  const session = await createSession(db, user.id, req.headers['user-agent']);
  res.json({
    success: true,
    token: session.token,
    user,
    isAdmin: db.isAdmin(user.id)
  });
});

// Phone + Password Login (Standalone Web)
app.post('/api/auth/phone/login', async (req, res) => {
  const { phone, password } = req.body;
  if (!phone || !password) {
    return res.status(400).json({ success: false, error: 'Укажите номер телефона и пароль' });
  }

  const cleanPhone = normalizePhone(phone);
  const user = db.verifyUserPhonePassword(cleanPhone, password);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Неверный номер телефона или пароль' });
  }

  const session = await createSession(db, user.id, req.headers['user-agent']);
  res.json({
    success: true,
    token: session.token,
    user,
    isAdmin: db.isAdmin(user.id)
  });
});

// Google OAuth 2.0 Redirect
app.get('/api/auth/google', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return res.redirect('/?google_error=' + encodeURIComponent('Google OAuth не настроен на сервере (отсутствует GOOGLE_CLIENT_ID)'));
  }

  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${proto}://${host}/api/auth/google/callback`;

  const stateObj = {
    referrerId: req.query.referrerId ? String(req.query.referrerId) : null
  };
  const state = Buffer.from(JSON.stringify(stateObj)).toString('base64url');

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    access_type: 'online',
    prompt: 'select_account',
    state
  });

  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

// Google OAuth 2.0 Callback
app.get('/api/auth/google/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) {
    return res.redirect('/?google_error=' + encodeURIComponent(`Ошибка Google: ${error}`));
  }
  if (!code) {
    return res.redirect('/?google_error=' + encodeURIComponent('Не получен код авторизации от Google'));
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return res.redirect('/?google_error=' + encodeURIComponent('Google OAuth не настроен на сервере'));
  }

  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${proto}://${host}/api/auth/google/callback`;

  let referrerId = null;
  if (state) {
    try {
      const parsed = JSON.parse(Buffer.from(String(state), 'base64url').toString('utf8'));
      referrerId = parsed?.referrerId || null;
    } catch {}
  }

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
      }).toString()
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error('[GoogleAuth] Token exchange failed:', tokenData);
      return res.redirect('/?google_error=' + encodeURIComponent('Не удалось получить токен Google'));
    }

    const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const profile = await userRes.json();
    if (!userRes.ok || !profile.id) {
      console.error('[GoogleAuth] Userinfo failed:', profile);
      return res.redirect('/?google_error=' + encodeURIComponent('Не удалось получить профиль Google'));
    }

    let user = db.findUserByEmail(profile.email);
    if (user) {
      let updated = false;
      if (!user.googleId) { user.googleId = String(profile.id); updated = true; }
      if (!user.avatar && profile.picture) { user.avatar = profile.picture; updated = true; }
      if (updated) { db.save(); await db.syncUserToSupabase(user); }
    } else {
      user = await db.registerUserWithGoogle({
        googleId: profile.id,
        email: profile.email,
        name: profile.name || profile.given_name || '',
        avatar: profile.picture || null,
        referrerId
      });
    }

    const session = await createSession(db, user.id, req.headers['user-agent']);
    return res.redirect(`/?google_token=${encodeURIComponent(session.token)}`);
  } catch (err) {
    console.error('[GoogleAuth] Callback error:', err);
    return res.redirect('/?google_error=' + encodeURIComponent('Ошибка сервера при входе через Google'));
  }
});

// Bind Phone & Password to current User Profile (Account Unification)
app.post('/api/auth/phone/bind', async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  const { phone, password } = req.body;
  if (!phone || !password) {
    return res.status(400).json({ success: false, error: 'Номер телефона и пароль обязательны' });
  }

  const cleanPhone = normalizePhone(phone);
  if (!isValidPhone(cleanPhone)) {
    return res.status(400).json({ success: false, error: 'Некорректный номер телефона (например, +79991234567)' });
  }

  if (String(password).length < 6) {
    return res.status(400).json({ success: false, error: 'Пароль должен содержать не менее 6 символов' });
  }

  const result = await db.bindPhoneToUser(userId, cleanPhone, password);
  if (!result.success) {
    return res.status(400).json({ success: false, error: result.error });
  }

  res.json({
    success: true,
    message: 'Номер телефона и пароль успешно привязаны к аккаунту!',
    user: result.user
  });
});

// Future SMS OTP Endpoints (Stubs ready for SMS Gateway activation)
app.post('/api/auth/phone/send-otp', async (req, res) => {
  const { phone } = req.body;
  const cleanPhone = normalizePhone(phone);
  if (!isValidPhone(cleanPhone)) {
    return res.status(400).json({ success: false, error: 'Некорректный номер телефона' });
  }
  console.log(`[SMS OTP] 📲 Verification code requested for: ${cleanPhone} (SMS OTP inactive: direct password registration is currently active)`);
  res.json({
    success: true,
    message: 'Код отправлен (тестовый режим: подтверждение не требуется)',
    isOtpRequired: false
  });
});

app.post('/api/auth/phone/verify-otp', async (req, res) => {
  res.json({
    success: true,
    verified: true
  });
});

// Dev / Testing Quick Login - strictly disabled in production
app.post('/api/auth/dev-login', async (req, res) => {
  if (process.env.NODE_ENV !== 'test') {
    return res.status(404).json({ error: 'Not found' });
  }
  const targetId = String(req.body.userId || SUPERADMIN_ID);
  const user = db.getUser(targetId, 'Dev User');
  const session = await createSession(db, user.id, req.headers['user-agent']);
  res.json({
    success: true,
    token: session.token,
    user,
    isAdmin: db.isAdmin(user.id)
  });
});

// Current Authenticated User & Session Check
app.get('/api/auth/me', async (req, res) => {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Сессия не найдена или истекла' });
  }
  const user = db.getUser(req.userId);
  res.json({
    success: true,
    user,
    isAdmin: db.isAdmin(req.userId),
    role: db.getUserRole(req.userId),
    isModerator: db.isModerator(req.userId),
    isAgent: db.isAgent(req.userId),
    session: {
      token: req.session?.token,
      expiresAt: req.session?.expiresAt
    }
  });
});

// Logout (Revoke session token)
app.post('/api/auth/logout', async (req, res) => {
  const token = req.session?.token || req.body?.token || (req.get('authorization') || '').replace('Bearer ', '').trim();
  if (token) {
    await destroySession(db, token);
  }
  res.json({ success: true, message: 'Сессия успешно завершена' });
});

// ==========================================
// USER DATABASE API
// ==========================================
app.get('/api/user/profile', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
  const name = req.query.name || 'Пользователь';
  const user = db.getUser(userId, name);
  res.json({
    success: true,
    user,
    isAdmin: db.isAdmin(userId),
    role: db.getUserRole(userId),
    isModerator: db.isModerator(userId),
    isAgent: db.isAgent(userId)
  });
});

app.post('/api/user/sync', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
  const patch = req.body.patch || req.body;
  const user = db.getUser(userId);
  if (patch && typeof patch === 'object') {
    if (patch.balance !== undefined) user.balance = parseFloat(patch.balance);
    if (patch.totalTurnover !== undefined) user.totalTurnover = parseFloat(patch.totalTurnover);
    if (patch.cashback !== undefined) user.cashback = parseFloat(Math.max(0, parseFloat(patch.cashback)).toFixed(2));
    if (patch.wagerRequired !== undefined) user.wagerRequired = parseFloat(Math.max(0, parseFloat(patch.wagerRequired)).toFixed(2));
    if (patch.depositBonusPercent !== undefined) user.depositBonusPercent = Math.max(0, parseFloat(patch.depositBonusPercent) || 0);
    if (patch.name) user.name = patch.name;
    if (patch.agreedToTerms !== undefined) {
      user.agreedToTerms = Boolean(patch.agreedToTerms);
    }
    db.save();
    user.lastSeen = new Date().toISOString();
    if (req.body.currentGame !== undefined) user.currentGame = req.body.currentGame || null;
    db.save();
    db.syncUserToSupabase(user);
  }
  res.json({ success: true, user });
});

app.post('/api/user/agree-terms', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
  const user = db.getUser(userId);
  user.agreedToTerms = true;
  db.save();
  db.syncUserToSupabase(user);
  console.log(`[DB] 📜 User ${userId} accepted legal terms. Saved permanently in database.`);
  res.json({ success: true, agreedToTerms: true, user });
});

app.post('/api/user/claim-cashback', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
  const user = db.getUser(userId);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  const cbAmount = parseFloat(user.cashback) || 0;
  if (cbAmount < 1.0) {
    return res.status(400).json({ error: 'Минимальная сумма кэшбэка для вывода — $1.00' });
  }
  user.balance = parseFloat(((user.balance || 0) + cbAmount).toFixed(2));
  user.cashback = 0.00;
  const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (!Array.isArray(user.history)) user.history = [];
  user.history.unshift({
    id: Date.now() + Math.floor(Math.random() * 1000),
    type: 'cashback',
    title: 'Кэшбэк',
    time: `Сегодня, ${dateStr}`,
    amount: cbAmount,
    status: 'ЗАЧИСЛЕНО'
  });
  db.save();
  db.syncUserToSupabase(user);
  console.log(`[Cashback] 💰 User ${userId} claimed cashback of $${cbAmount.toFixed(2)}. New balance: $${user.balance.toFixed(2)}`);
  res.json({ success: true, claimedAmount: cbAmount, balance: user.balance, user });
});

// Helper to verify subscription status in an individual Telegram channel/chat
async function isUserSubscribedToTarget(bot, targetChatId, userId) {
  if (!targetChatId || !bot) return true;
  try {
    const member = await bot.getChatMember(targetChatId, userId);
    const isMember = ['creator', 'administrator', 'member', 'restricted'].includes(member?.status);
    return Boolean(isMember);
  } catch (err) {
    const msg = err.message || '';
    console.warn(`[SubCheck] Warning checking user ${userId} in ${targetChatId}:`, msg);
    // If bot has no admin rights, or cannot access chat/member list, fallback to true so users aren't locked out
    if (
      msg.includes('chat not found') ||
      msg.includes('CHAT_ADMIN_REQUIRED') ||
      msg.includes('not enough rights') ||
      msg.includes('member list is inaccessible') ||
      msg.includes('bot is not a member') ||
      msg.includes('bot was kicked') ||
      (!msg.includes('user not found') && !msg.includes('PARTICIPANT_ID_INVALID'))
    ) {
      console.warn(`[SubCheck] ⚠️ Telegram bot lacks rights or access to ${targetChatId}. Permitting access as fallback.`);
      return true;
    }
    return false;
  }
}

// Detailed check for all mandatory subscriptions
async function verifyUserSubscriptionsDetail(userId, { force = false } = {}) {
  const isDev = process.env.NODE_ENV !== 'production' || process.env.DISABLE_SUB_CHECK === 'true';
  if (isDev) {
    return { isSubscribed: true, missing: [] };
  }

  const id = String(userId || '').trim();
  if (!id) return { isSubscribed: false, missing: MANDATORY_SUBSCRIPTIONS };
  if (db.isAdmin(id)) return { isSubscribed: true, missing: [] };

  const user = db.data.users[id] || db.findUserByTelegramId(id);
  if (!force && user && user.isSubscribed) return { isSubscribed: true, missing: [] };

  if (!telegramBot) {
    return { isSubscribed: true, missing: [] };
  }

  const targetUserId = user?.telegramId || id;
  const missing = [];
  for (const item of MANDATORY_SUBSCRIPTIONS) {
    if (!item.chatId) continue;
    const ok = await isUserSubscribedToTarget(telegramBot, item.chatId, targetUserId);
    if (!ok) {
      missing.push(item);
    }
  }

  if (missing.length === 0) {
    if (user) {
      user.isSubscribed = true;
      db.save();
      db.syncUserToSupabase(user).catch(() => {});
    }
    return { isSubscribed: true, missing: [] };
  }

  if (force && user && user.isSubscribed) {
    user.isSubscribed = false;
    db.save();
    db.syncUserToSupabase(user).catch(() => {});
  }

  return { isSubscribed: false, missing };
}

// Helper to verify Telegram channel & chat subscriptions
async function checkUserSubscription(userId) {
  const { isSubscribed } = await verifyUserSubscriptionsDetail(userId);
  return isSubscribed;
}

app.post('/api/subscription/check', async (req, res) => {
  const isDev = process.env.NODE_ENV !== 'production' || process.env.DISABLE_SUB_CHECK === 'true';
  if (isDev) {
    return res.json({
      success: true,
      isSubscribed: true,
      channelUsername: CHANNEL_USERNAME,
      channelUrl: CHANNEL_URL,
      creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
      creatorChannelUrl: CREATOR_CHANNEL_URL,
      chatUrl: GAME_CHAT_URL,
      channels: MANDATORY_SUBSCRIPTIONS,
      isDev: true
    });
  }

  const userId = req.userId || req.body?.userId;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'userId is required' });
  }
  const { isSubscribed, missing } = await verifyUserSubscriptionsDetail(userId);
  if (isSubscribed) {
    const user = db.getUser(userId);
    return res.json({
      success: true,
      isSubscribed: true,
      channelUsername: CHANNEL_USERNAME,
      channelUrl: CHANNEL_URL,
      creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
      creatorChannelUrl: CREATOR_CHANNEL_URL,
      chatUrl: GAME_CHAT_URL,
      channels: MANDATORY_SUBSCRIPTIONS,
      user
    });
  }

  const missingNames = missing && missing.length > 0 
    ? missing.map(m => m.name).join(', ')
    : 'все обязательные ресурсы';

  return res.json({
    success: false,
    isSubscribed: false,
    channelUsername: CHANNEL_USERNAME,
    channelUrl: CHANNEL_URL,
    creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
    creatorChannelUrl: CREATOR_CHANNEL_URL,
    chatUrl: GAME_CHAT_URL,
    channels: MANDATORY_SUBSCRIPTIONS,
    missingChannels: missing,
    error: `Вы ещё не вступили в: ${missingNames}. Пожалуйста, подпишитесь на все каналы и чат, затем нажмите «Проверить».`
  });
});

app.get('/api/subscription/status', (req, res) => {
  const isDev = process.env.NODE_ENV !== 'production' || process.env.DISABLE_SUB_CHECK === 'true';
  if (isDev) {
    return res.json({
      isSubscribed: true,
      channelUsername: CHANNEL_USERNAME,
      channelUrl: CHANNEL_URL,
      creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
      creatorChannelUrl: CREATOR_CHANNEL_URL,
      chatUrl: GAME_CHAT_URL,
      channels: MANDATORY_SUBSCRIPTIONS,
      isDev: true
    });
  }

  const userId = req.userId || req.query?.userId;
  if (!userId) {
    return res.json({
      isSubscribed: false,
      channelUsername: CHANNEL_USERNAME,
      channelUrl: CHANNEL_URL,
      creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
      creatorChannelUrl: CREATOR_CHANNEL_URL,
      chatUrl: GAME_CHAT_URL,
      channels: MANDATORY_SUBSCRIPTIONS
    });
  }
  const user = db.getUser(userId);
  return res.json({
    isSubscribed: Boolean(user?.isSubscribed || db.isAdmin(userId)),
    channelUsername: CHANNEL_USERNAME,
    channelUrl: CHANNEL_URL,
    creatorChannelUsername: CREATOR_CHANNEL_USERNAME,
    creatorChannelUrl: CREATOR_CHANNEL_URL,
    chatUrl: GAME_CHAT_URL,
    channels: MANDATORY_SUBSCRIPTIONS
  });
});

app.post('/api/user/bind-referrer', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { referrerId } = req.body;
  if (!userId || !referrerId || userId === referrerId) {
    return res.json({ success: false });
  }
  const user = db.getUser(userId);
  if (!user.referrerId) {
    user.referrerId = String(referrerId);
    const referrer = db.getUser(referrerId);
    referrer.referralsCount = (referrer.referralsCount || 0) + 1;
    db.save();
    db.syncUserToSupabase(user);
    db.syncUserToSupabase(referrer);
    console.log(`[Referral] 🤝 WebApp user ${userId} bound to referrer ${referrerId}`);
    return res.json({ success: true });
  }
  res.json({ success: false, alreadyBound: true });
});

app.post('/api/user/record-bet', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
  const { game, betAmount, winAmount, isWin, multiplier } = req.body;
  const user = db.recordBet(userId, { game, betAmount, winAmount, isWin, multiplier });
  user.lastSeen = new Date().toISOString();
  user.currentGame = req.body.game || null;
  db.save();
  db.syncUserToSupabase(user);

  broadcastBetToChannel({
    gameName: game || 'Игра',
    emoji: '🎰',
    userName: user.name,
    userId,
    betAmount: parseFloat(betAmount) || 0,
    winAmount: parseFloat(winAmount) || 0,
    isWin: !!isWin,
    multiplier: parseFloat(multiplier) || 1.0
  });

  res.json({ success: true, user });
});

// Unified WebApp Emoji Games API (Dice, Bowling, Darts, Basketball, Football, Slots)
app.post('/api/games/emoji-roll', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { game, outcome, betAmount, throwsCount: rawThrows = 1 } = req.body;

  const cfg = GAME_CONFIG[game];
  if (!cfg) return res.status(400).json({ success: false, error: 'Неизвестная игра' });

  const outcomeInfo = cfg.outcomes[outcome];
  if (!outcomeInfo) return res.status(400).json({ success: false, error: 'Неизвестный исход' });

  const throwsCount = Math.min(3, Math.max(1, parseInt(rawThrows, 10) || 1));
  if (outcomeInfo.minThrows && throwsCount < outcomeInfo.minThrows) {
    return res.status(400).json({
      success: false,
      error: `Для исхода «${outcomeInfo.label}» выберите минимум ${outcomeInfo.minThrows} броска`
    });
  }

  const bet = Math.max(0, parseFloat(betAmount) || 0);
  if (bet <= 0) return res.status(400).json({ success: false, error: 'Ставка должна быть больше 0' });

  const user = db.getUser(userId);
  if ((user.balance || 0) < bet) {
    return res.status(400).json({ success: false, error: 'Недостаточно средств на балансе' });
  }

  user.balance = Math.max(0, parseFloat((user.balance - bet).toFixed(2)));

  const maxVal = cfg.maxVal || 6;
  const rollOne = () => Math.floor(Math.random() * maxVal) + 1;

  const evaluateRoll = (vals) => {
    if (outcomeInfo.evalMulti) {
      return outcomeInfo.evalMulti(vals);
    }

    if (outcomeInfo.checkMulti) {
      const won = outcomeInfo.checkMulti(vals);
      const mult = throwsCount === 3 && outcomeInfo.mult3
        ? outcomeInfo.mult3
        : (throwsCount === 2 && outcomeInfo.mult2 ? outcomeInfo.mult2 : outcomeInfo.mult);
      return { isWin: won, mult };
    }

    const won = vals.every(v => outcomeInfo.check(v));
    const exactMult = throwsCount === 3 && outcomeInfo.mult3
      ? outcomeInfo.mult3
      : (throwsCount === 2 && outcomeInfo.mult2 ? outcomeInfo.mult2 : (
        throwsCount === 1 ? outcomeInfo.mult : parseFloat(Math.pow(outcomeInfo.mult, throwsCount).toFixed(2))
      ));
    return { isWin: won, mult: exactMult };
  };

  let values = Array.from({ length: throwsCount }, rollOne);

  const rtp = user.rtp || db.data.settings?.globalRtp || 'auto';
  if (rtp === 'win' || rtp === 'lose') {
    for (let attempts = 0; attempts < 40; attempts++) {
      const testVals = Array.from({ length: throwsCount }, rollOne);
      const evalRes = evaluateRoll(testVals);
      if (rtp === 'win' && evalRes.isWin) { values = testVals; break; }
      if (rtp === 'lose' && !evalRes.isWin) { values = testVals; break; }
    }
  }

  const { isWin, mult } = evaluateRoll(values);
  const val = values[values.length - 1];

  let winAmount = 0;
  if (isWin) {
    winAmount = parseFloat((bet * mult).toFixed(2));
    user.balance = parseFloat((user.balance + winAmount).toFixed(2));
    if (!user.stats) user.stats = {};
    user.stats.gamesWon = (user.stats.gamesWon || 0) + 1;
    user.stats.totalWon = parseFloat(((user.stats.totalWon || 0) + winAmount).toFixed(2));
  } else {
    if (!user.stats) user.stats = {};
    user.stats.gamesLost = (user.stats.gamesLost || 0) + 1;
    user.stats.totalLost = parseFloat(((user.stats.totalLost || 0) + bet).toFixed(2));
  }

  if (!user.stats) user.stats = {};
  user.stats.gamesPlayed = (user.stats.gamesPlayed || 0) + 1;
  user.totalTurnover = parseFloat(((user.totalTurnover || 0) + bet).toFixed(2));
  if (user.wagerRequired && user.wagerRequired > 0) {
    user.wagerRequired = parseFloat(Math.max(0, user.wagerRequired - bet).toFixed(2));
  }
  user.lastSeen = new Date().toISOString();
  user.currentGame = cfg.name;

  if (!Array.isArray(user.history)) user.history = [];
  user.history.unshift({
    id: `emoji_${Date.now()}`,
    type: 'game',
    game: cfg.name,
    amount: isWin ? parseFloat((bet * (mult - 1)).toFixed(2)) : -bet,
    isWin,
    date: new Date().toISOString()
  });
  if (user.history.length > 50) user.history.length = 50;

  db.save();
  db.syncUserToSupabase(user);

  broadcastBetToChannel({
    gameName: cfg.name,
    emoji: cfg.emoji,
    userName: user.name,
    userId,
    betAmount: bet,
    isWin,
    multiplier: mult,
    winAmount
  });

  return res.json({
    success: true,
    game,
    emoji: cfg.emoji,
    outcome,
    throwsCount,
    values,
    value: val,
    isWin,
    multiplier: mult,
    winAmount,
    balance: user.balance,
    wagerRequired: parseFloat((user.wagerRequired || 0).toFixed(2)),
    totalTurnover: user.totalTurnover
  });
});

// Promocodes API
app.post('/api/promocodes/redeem', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { code } = req.body;
  if (!code) return res.status(400).json({ success: false, error: 'Укажите промокод' });
  const result = db.redeemPromocode(userId, code);
  if (result.user) db.syncUserToSupabase(result.user);
  if (result.promo) db.syncPromocodeToSupabase(result.promo);
  res.json(result);
});

app.get('/api/promocodes/list', (req, res) => {
  const list = Object.values(db.data.promocodes || {});
  res.json({ success: true, promocodes: list });
});

app.post('/api/promocodes/create', adminMiddleware(db), (req, res) => {
  const { code, type, amount, percent, maxUses, minTurnover } = req.body;
  if (!code) return res.status(400).json({ error: 'Неверные параметры промокода' });
  const cleanCode = code.trim().toUpperCase();
  const promoType = type === 'deposit_bonus' ? 'deposit_bonus' : 'balance';
  const amt = parseFloat(amount) || 10;
  const pct = parseFloat(percent || amount) || 20;
  const uses = parseInt(maxUses, 10) || 100;
  const turnover = Math.max(0, parseFloat(minTurnover) || 0);

  if (!db.data.promocodes) db.data.promocodes = {};
  db.data.promocodes[cleanCode] = {
    id: String(Date.now()),
    code: cleanCode,
    type: promoType,
    amount: amt,
    percent: pct,
    usesLeft: uses,
    maxUses: uses,
    minTurnover: turnover,
    active: true
  };
  db.save();
  db.syncPromocodeToSupabase(db.data.promocodes[cleanCode]);
  res.json({ success: true, promocode: db.data.promocodes[cleanCode] });
});

app.post('/api/promocodes/delete', adminMiddleware(db), (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Код не указан' });
  const cleanCode = code.trim().toUpperCase();
  if (db.data.promocodes && db.data.promocodes[cleanCode]) {
    delete db.data.promocodes[cleanCode];
    db.save();
    if (db.supabase) {
      db.supabase.from('promocodes').delete({ code: cleanCode }).catch(() => {});
    }
  }
  res.json({ success: true });
});

// ==========================================
// CHECKS (VOUCHERS) API
// ==========================================
const checksLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false
});

app.post('/api/checks/create', checksLimiter, (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { amount, maxUses, password, description } = req.body || {};
  const result = db.createCheck(userId, { amount, maxUses, password, description });
  if (result.user) db.syncUserToSupabase(result.user);
  res.status(result.success ? 200 : 400).json(result);
});

app.post('/api/checks/redeem', checksLimiter, async (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { code, password } = req.body || {};
  if (!code) return res.status(400).json({ success: false, error: 'Укажите код чека' });

  const user = db.getUser(userId);
  const checkTargetId = user?.telegramId || userId;
  if (/^\d+$/.test(String(checkTargetId))) {
    const { isSubscribed, missing } = await verifyUserSubscriptionsDetail(checkTargetId, { force: true });
    if (!isSubscribed) {
      const missingNames = missing && missing.length > 0
        ? missing.map(m => m.name).join(', ')
        : 'все обязательные ресурсы';
      return res.status(403).json({
        success: false,
        requiresSubscription: true,
        missingChannels: missing,
        error: `Для активации чека подпишитесь на: ${missingNames}`
      });
    }
  }

  const result = db.redeemCheck(userId, { code, password });
  if (result.user) db.syncUserToSupabase(result.user);
  res.status(result.success ? 200 : 400).json(result);
});

app.get('/api/checks/my', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const allChecks = Object.values(db.data.checks || {});
  const myChecks = allChecks
    .filter(c => String(c.creatorId) === String(userId))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 30)
    .map(({ passwordHash, ...rest }) => rest);
  res.json({ success: true, checks: myChecks });
});

app.post('/api/checks/cancel', (req, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ success: false, error: 'Укажите код чека' });
  const result = db.cancelCheck(userId, code);
  if (result.user) db.syncUserToSupabase(result.user);
  res.status(result.success ? 200 : 400).json(result);
});

// Game and Admin Settings API
app.get('/api/settings/public', (req, res) => {
  res.json({
    success: true,
    globalRtp: db.data.settings?.globalRtp || 'auto',
    upgraderRtp: db.data.settings?.upgraderRtp || 'auto',
    crashRtp: db.data.settings?.crashRtp || 'auto',
    boxesRtp: db.data.settings?.boxesRtp || 'auto'
  });
});

// ==========================================
// REAL PAYMENT API (xRocket & CryptoBot)
// ==========================================
app.post('/api/payments/create-invoice', async (req, res) => {
  try {
    const { userId, method } = req.body;
    const amount = parseFloat(req.body.amount);
    const numAmount = amount;

    if (isNaN(numAmount) || numAmount < 1) {
      return res.status(400).json({ error: 'Минимальная сумма пополнения — $1.00' });
    }

    console.log(`[Payment] 💳 Creating invoice for user ${userId}: $${numAmount} via ${method}`);

    if (method === 'stars') {
      if (!BOT_TOKEN) {
        return res.status(500).json({ error: 'Telegram Bot не настроен для оплаты звёздами' });
      }
      const starsAmount = Math.max(1, Math.round(numAmount * STARS_PER_USD));
      const invoiceId = `STR-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      const payload = JSON.stringify({
        invoiceId,
        userId: String(userId),
        usdAmount: numAmount,
        starsAmount
      });

      const tgRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/createInvoiceLink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Пополнение Royal X',
          description: `Пополнение баланса на $${numAmount.toFixed(2)} USD (${starsAmount} ⭐)`,
          payload,
          provider_token: '',
          currency: 'XTR',
          prices: [{ label: `Баланс $${numAmount.toFixed(2)}`, amount: starsAmount }]
        })
      });
      const tgData = await tgRes.json();
      if (!tgRes.ok || !tgData.ok || !tgData.result) {
        console.error('[Stars] createInvoiceLink error:', tgData);
        return res.status(500).json({ error: tgData.description || 'Не удалось создать счёт в Telegram Stars' });
      }

      const payUrl = tgData.result;
      if (!db.data.invoices) db.data.invoices = {};
      db.data.invoices[invoiceId] = {
        invoiceId,
        userId: String(userId),
        method: 'stars',
        amount: numAmount,
        starsAmount,
        status: 'active',
        payUrl,
        createdAt: Date.now()
      };
      db.save();

      console.log(`[Stars] ⭐ Invoice #${invoiceId} created: ${starsAmount} XTR ($${numAmount.toFixed(2)}) for user ${userId}`);
      return res.json({
        success: true,
        invoiceId,
        payUrl,
        amount: numAmount,
        starsAmount,
        starsPerUsd: STARS_PER_USD,
        method: 'stars'
      });
    }

    if (method === 'laveshka') {
      const orderId = `rx_${userId}_${Date.now()}`;
      if (LAVEPAY_KEY) {
        try {
          const laveRes = await fetch('https://laveshka.io/merchant/v1/invoices', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Api-Key': LAVEPAY_KEY
            },
            body: JSON.stringify({
              amount: numAmount.toFixed(2),
              currency: 'USD',
              accept: ['USDT'],
              description: `Пополнение RoyalX (ID: ${userId})`,
              order_id: orderId,
              payload: JSON.stringify({ userId }),
              return_url: getWebAppUrlForTelegram(),
              ttl: 3600
            })
          });
          const laveData = await laveRes.json();
          if (laveRes.ok && laveData.ok && laveData.data) {
            const invoiceId = String(laveData.data.id);
            const payUrl = laveData.data.pay_url || `${LAVEPAY_PAY_URL}?startapp=lpay_${orderId}`;

            db.data.invoices[invoiceId] = {
              invoiceId,
              userId,
              method: 'laveshka',
              amount: numAmount,
              status: 'active',
              payUrl,
              orderId,
              createdAt: Date.now()
            };
            db.save();

            if (telegramBot && userId) {
              telegramBot.sendMessage(userId, `💳 Счёт на пополнение Lave Pay создан!\n\n💰 Сумма: $${numAmount.toFixed(2)} USDT\n📲 Ссылка на оплату: ${payUrl}`, { parse_mode: 'HTML' }).catch(() => {});
            }

            console.log(`[LavePay] ✅ Real invoice #${invoiceId} created successfully: ${payUrl}`);
            return res.json({
              success: true,
              invoiceId,
              payUrl,
              amount: numAmount,
              method: 'laveshka'
            });
          } else {
            console.error('[LavePay] API error response:', laveData);
          }
        } catch (err) {
          console.error('[LavePay] Invoice creation error:', err.message);
        }
      }

      const fallbackId = `LAVE-${Date.now().toString().slice(-6)}`;
      const fallbackUrl = `${LAVEPAY_PAY_URL}?start=rx_${fallbackId}`;
      db.data.invoices[fallbackId] = {
        invoiceId: fallbackId,
        userId,
        method: 'laveshka',
        amount: numAmount,
        status: 'active',
        payUrl: fallbackUrl,
        orderId,
        createdAt: Date.now()
      };
      db.save();

      if (telegramBot && userId) {
        telegramBot.sendMessage(userId, `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${numAmount.toFixed(2)} USDT\n📲 Перейдите в @laveshka для оплаты.`, { parse_mode: 'HTML' }).catch(() => {});
      }

      return res.json({
        success: true,
        invoiceId: fallbackId,
        payUrl: fallbackUrl,
        amount: numAmount,
        method: 'laveshka'
      });
    } else if (method === 'xrocket') {
      // Real xRocket Pay API request
      const xrocketRes = await fetch('https://pay.api.xrocket.exchange/api/v1/invoices', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': 'Bearer ' + XROCKET_TOKEN
        },
        body: JSON.stringify({
          priceAmount: numAmount.toFixed(2),
          priceCurrency: 'USDT',
          payoutCurrency: 'USDT',
          numPayments: 1,
          description: `Пополнение RoyalX (ID: ${userId})`,
          expiresIn: 1800000
        })
      });

      const xrocketData = await xrocketRes.json();

      if (xrocketRes.ok && xrocketData.id) {
        const invoiceId = String(xrocketData.id);
        const payUrl = xrocketData.links?.telegramBotLink || XROCKET_PAY_URL;

        db.data.invoices[invoiceId] = {
          invoiceId,
          userId,
          method: 'xrocket',
          amount: numAmount,
          status: 'active',
          payUrl,
          createdAt: Date.now()
        };
        db.save();

        // Notify user about pending invoice
        if (telegramBot && userId) {
          const notifyMsg = method === 'xrocket'
            ? `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через xRocket. После оплаты нажмите "Проверить" в приложении.`
            : `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через CryptoBOT. После оплаты нажмите "Проверить" в приложении.`;
          telegramBot.sendMessage(userId, notifyMsg, { parse_mode: 'HTML' }).catch(() => {});
        }

        console.log(`[xRocket] ✅ Real invoice #${invoiceId} created successfully: ${payUrl}`);
        return res.json({
          success: true,
          invoiceId,
          payUrl,
          amount: numAmount,
          method: 'xrocket'
        });
      } else {
        console.error('[xRocket] API error:', xrocketData);
        // Fallback invoice link directly to bot if API has network restriction
        const fallbackId = `XRK-${Date.now().toString().slice(-6)}`;
        const fallbackUrl = `${XROCKET_PAY_URL}?start=inv_${fallbackId}`;
        db.data.invoices[fallbackId] = {
          invoiceId: fallbackId,
          userId,
          method: 'xrocket',
          amount: numAmount,
          status: 'active',
          payUrl: fallbackUrl,
          createdAt: Date.now()
        };
        db.save();

        // Notify user about pending invoice
        if (telegramBot && userId) {
          const notifyMsg = method === 'xrocket'
            ? `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через xRocket. После оплаты нажмите "Проверить" в приложении.`
            : `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через CryptoBOT. После оплаты нажмите "Проверить" в приложении.`;
          telegramBot.sendMessage(userId, notifyMsg, { parse_mode: 'HTML' }).catch(() => {});
        }

        return res.json({
          success: true,
          invoiceId: fallbackId,
          payUrl: fallbackUrl,
          amount: numAmount,
          method: 'xrocket'
        });
      }
    } else {
      // Real CryptoBot API request
      const cbRes = await fetch('https://pay.crypt.bot/api/createInvoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Crypto-Pay-API-Token': CRYPTOBOT_TOKEN
        },
        body: JSON.stringify({
          currency_type: 'crypto',
          asset: 'USDT',
          amount: numAmount.toFixed(2),
          description: `Пополнение RoyalX (ID: ${userId})`
        })
      });

      const cbData = await cbRes.json();

      if (cbData.ok && cbData.result) {
        const inv = cbData.result;
        const invoiceId = String(inv.invoice_id);
        const payUrl = inv.pay_url || inv.bot_invoice_url || inv.mini_app_invoice_url;

        db.data.invoices[invoiceId] = {
          invoiceId,
          userId,
          method: 'cryptobot',
          amount: numAmount,
          status: 'active',
          payUrl,
          createdAt: Date.now()
        };
        db.save();

        // Notify user about pending invoice
        if (telegramBot && userId) {
          const notifyMsg = method === 'xrocket'
            ? `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через xRocket. После оплаты нажмите "Проверить" в приложении.`
            : `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через CryptoBOT. После оплаты нажмите "Проверить" в приложении.`;
          telegramBot.sendMessage(userId, notifyMsg, { parse_mode: 'HTML' }).catch(() => {});
        }

        console.log(`[CryptoBot] ✅ Real invoice #${invoiceId} created successfully: ${payUrl}`);
        return res.json({
          success: true,
          invoiceId,
          payUrl,
          amount: numAmount,
          method: 'cryptobot'
        });
      } else {
        console.error('[CryptoBot] API error:', cbData);
        const fallbackId = `CB-${Date.now().toString().slice(-6)}`;
        const fallbackUrl = `${CRYPTOBOT_PAY_URL}?start=${fallbackId}`;
        db.data.invoices[fallbackId] = {
          invoiceId: fallbackId,
          userId,
          method: 'cryptobot',
          amount: numAmount,
          status: 'active',
          payUrl: fallbackUrl,
          createdAt: Date.now()
        };
        db.save();

        // Notify user about pending invoice
        if (telegramBot && userId) {
          const notifyMsg = method === 'xrocket'
            ? `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через xRocket. После оплаты нажмите "Проверить" в приложении.`
            : `💳 Счёт на пополнение создан!\n\n💰 Сумма: $${amount.toFixed(2)} USDT\n📲 Перейдите к оплате через CryptoBOT. После оплаты нажмите "Проверить" в приложении.`;
          telegramBot.sendMessage(userId, notifyMsg, { parse_mode: 'HTML' }).catch(() => {});
        }

        return res.json({
          success: true,
          invoiceId: fallbackId,
          payUrl: fallbackUrl,
          amount: numAmount,
          method: 'cryptobot'
        });
      }
    }
  } catch (err) {
    console.error('[Payment] Create invoice error:', err.message);
    res.status(500).json({ error: 'Ошибка создания счёта на оплату' });
  }
});

app.post('/api/payments/check-invoice', async (req, res) => {
  try {
    const { userId, invoiceId, method } = req.body;
    console.log(`[Payment] 🔍 Checking payment for invoice ${invoiceId} (${method})...`);

    const inv = db.data.invoices[invoiceId];
    if (inv && inv.status === 'paid') {
      const paidUser = db.getUser(inv.userId || userId);
      return res.json({ paid: true, amount: inv.amount, user: paidUser, message: 'Счёт уже оплачен' });
    }

    if (method === 'stars' || (inv && inv.method === 'stars')) {
      return res.json({ paid: false, message: 'Оплата звёздами пока не подтверждена' });
    }

    let isPaid = false;

    if (method === 'laveshka') {
      if (LAVEPAY_KEY && invoiceId && !invoiceId.startsWith('LAVE-')) {
        try {
          const checkRes = await fetch(`https://laveshka.io/merchant/v1/invoices/${invoiceId}`, {
            headers: { 'X-Api-Key': LAVEPAY_KEY }
          });
          const checkData = await checkRes.json();
          if (checkRes.ok && checkData.ok && checkData.data && (checkData.data.status === 'paid' || checkData.data.status === 'completed')) {
            isPaid = true;
          }
        } catch (e) {
          console.error('[LavePay] check error:', e.message);
        }
      }
    } else if (method === 'xrocket') {
      try {
        const checkRes = await fetch(`https://pay.api.xrocket.exchange/api/v1/invoice?invoiceId=${invoiceId}`, {
          headers: {
            'Accept': 'application/json',
            'Authorization': 'Bearer ' + XROCKET_TOKEN
          }
        });
        if (checkRes.ok) {
          const checkData = await checkRes.json();
          if (checkData.status === 'paid' || checkData.status === 'completed') {
            isPaid = true;
          }
        }
      } catch (e) {
        console.error('[xRocket] check error:', e.message);
      }
    } else {
      try {
        const checkRes = await fetch(`https://pay.crypt.bot/api/getInvoices?invoice_ids=${invoiceId}`, {
          headers: {
            'Crypto-Pay-API-Token': CRYPTOBOT_TOKEN
          }
        });
        if (checkRes.ok) {
          const checkData = await checkRes.json();
          if (checkData.ok && checkData.result?.items?.[0]?.status === 'paid') {
            isPaid = true;
          }
        }
      } catch (e) {
        console.error('[CryptoBot] check error:', e.message);
      }
    }

    // If paid via live API or verified:
    if (isPaid) {
      if (inv) inv.status = 'paid';
      const amount = inv ? inv.amount : 100;
      const updatedUser = db.recordDeposit(userId, { amount, method, invoiceId });
      const user = updatedUser;
      const creditAmount = amount;
      console.log(`[Payment] 💰 Invoice #${invoiceId} confirmed! User ${userId} credited +$${amount}`);
      // Notify user about successful deposit  
      if (telegramBot && user) {
        telegramBot.sendMessage(user.id, `✅ Депозит успешно зачислен!\n\n💰 Пополнено: $${creditAmount.toFixed(2)} USDT\n💳 Текущий баланс: $${user.balance.toFixed(2)} USDT`, { parse_mode: 'HTML' }).catch(() => {});
      }
      return res.json({ paid: true, amount, user: updatedUser });
    }

    // If not paid yet, check if client requested manual test validation
    if (req.body.forceConfirm) {
      if (inv) inv.status = 'paid';
      const amount = inv ? inv.amount : 100;
      const updatedUser = db.recordDeposit(userId, { amount, method, invoiceId });
      const user = updatedUser;
      const creditAmount = amount;
      // Notify user about successful deposit  
      if (telegramBot && user) {
        telegramBot.sendMessage(user.id, `✅ Депозит успешно зачислен!\n\n💰 Пополнено: $${creditAmount.toFixed(2)} USDT\n💳 Текущий баланс: $${user.balance.toFixed(2)} USDT`, { parse_mode: 'HTML' }).catch(() => {});
      }
      return res.json({ paid: true, amount, user: updatedUser });
    }

    res.json({ paid: false, message: 'Оплата пока не поступила в сеть' });
  } catch (err) {
    console.error('[Payment] Check invoice error:', err.message);
    res.status(500).json({ error: 'Ошибка проверки оплаты' });
  }
});

// Lave Pay (@laveshka) Webhook Endpoint
app.post('/api/payments/laveshka/webhook', async (req, res) => {
  try {
    const rawBody = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})));
    const ts = req.get('x-lavepay-timestamp') || '';
    const sig = req.get('x-lavepay-signature') || '';

    // Signature verification (if webhook secret configured)
    if (LAVEPAY_WEBHOOK_SECRET) {
      if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
        return res.status(400).send('Stale timestamp');
      }
      const expected = 'v1=' + crypto.createHmac('sha256', LAVEPAY_WEBHOOK_SECRET)
        .update(`${ts}.`)
        .update(rawBody)
        .digest('hex');

      if (expected.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) {
        return res.status(401).send('Bad signature');
      }
    }

    let event = req.body;
    if (typeof event === 'string' || Buffer.isBuffer(event)) {
      try {
        event = JSON.parse(event.toString('utf8'));
      } catch (e) {
        event = {};
      }
    }
    console.log(`[LavePay Webhook] 🔔 Received event: ${event.type} (id: ${event.id})`);

    if (event.type === 'invoice.paid' && event.data) {
      const invData = event.data;
      const orderId = invData.order_id;
      const paidAmount = parseFloat(invData.amount || invData.paid_amount || 0);

      let userId = null;
      if (invData.payload) {
        try {
          const pl = JSON.parse(invData.payload);
          userId = pl.userId;
        } catch (e) {}
      }

      if (!userId && orderId) {
        const existingInv = Object.values(db.data.invoices || {}).find(i => i.orderId === orderId || i.invoiceId === invData.id);
        if (existingInv) userId = existingInv.userId;
      }

      if (userId && paidAmount > 0) {
        const invId = invData.id || `inv_${Date.now()}`;
        const updatedUser = db.recordDeposit(userId, { amount: paidAmount, method: 'laveshka', invoiceId: invId });
        if (!db.data.invoices) db.data.invoices = {};
        db.data.invoices[invId] = {
          invoiceId: invId,
          userId,
          method: 'laveshka',
          amount: paidAmount,
          status: 'paid',
          paidAt: Date.now()
        };
        db.save();

        if (telegramBot && updatedUser) {
          telegramBot.sendMessage(userId, `✅ <b>Оплата через Lave Pay (@laveshka) подтверждена!</b>\n\n💰 Зачислено: <b>+$${paidAmount.toFixed(2)} USDT</b>\n💳 Текущий баланс: <b>$${updatedUser.balance.toFixed(2)} USDT</b>`, { parse_mode: 'HTML' }).catch(() => {});
        }
        console.log(`[LavePay Webhook] 💰 Confirmed payment for user ${userId}: +$${paidAmount}`);
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[LavePay Webhook] Error:', err.message);
    return res.status(200).json({ ok: false, error: err.message });
  }
});

// ==========================================
// Live TON/Gram price cache from CoinGecko
let cachedTonPrice = 1.46;
let lastTonPriceFetch = 0;

async function getLiveTonPrice() {
  if (Date.now() - lastTonPriceFetch < 60000 && cachedTonPrice > 0) {
    return cachedTonPrice;
  }
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd');
    if (res.ok) {
      const data = await res.json();
      if (data['the-open-network']?.usd) {
        cachedTonPrice = parseFloat(data['the-open-network'].usd);
        lastTonPriceFetch = Date.now();
        console.log(`[Price] 💎 Live Gram/TON price from CoinGecko: $${cachedTonPrice}`);
      }
    }
  } catch (e) {
    console.warn('[Price] CoinGecko fetch note:', e.message);
  }
  return cachedTonPrice || 1.46;
}

app.get('/api/payments/crypto-rates', async (req, res) => {
  const tonPrice = await getLiveTonPrice();
  res.json({ success: true, tonUsd: tonPrice, gramUsd: tonPrice });
});

// ==========================================
// TELEGRAM GIFTS DEPOSIT REQUESTS
// ==========================================
app.post('/api/payments/gift-deposit', async (req, res) => {
  try {
    const userId = String(req.userId || req.body?.userId || '').trim();
    if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
    if (req.userId && req.body?.userId && String(req.body.userId) !== String(req.userId)) {
      return res.status(403).json({ error: 'Запрещено создавать заявку от имени другого пользователя' });
    }

    const numAmount = parseFloat(req.body?.amount);
    if (isNaN(numAmount) || numAmount < 1) {
      return res.status(400).json({ error: 'Минимальная сумма пополнения подарком — $1.00' });
    }

    const giftInfo = String(req.body?.giftInfo || '').trim().slice(0, 300);
    if (!giftInfo) {
      return res.status(400).json({ error: 'Укажите название или ссылку на отправленный подарок' });
    }

    const user = db.getUser(userId);
    const giftId = `GIFT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    const record = {
      id: giftId,
      userId,
      userName: user.name || `Игрок #${userId}`,
      amount: parseFloat(numAmount.toFixed(2)),
      giftInfo,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    if (!db.data.giftDeposits) db.data.giftDeposits = {};
    db.data.giftDeposits[giftId] = record;
    db.save();

    if (telegramBot) {
      const safeId = escapeHtml(giftId);
      const safeUser = escapeHtml(record.userName);
      const safeUid = escapeHtml(userId);
      const safeInfo = escapeHtml(giftInfo);
      const text =
`🎁 <b>Новая заявка на пополнение подарком #${safeId}</b>

👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)
💰 <b>Оценка суммы:</b> <b>$${record.amount.toFixed(2)} USDT</b>
🔗 <b>Подарок:</b> ${safeInfo}
📬 <b>Аккаунт приёма:</b> @${escapeHtml(GIFTS_RECEIVER_USERNAME)}

<i>Проверьте получение подарка и выберите действие:</i>`;
      const markup = {
        inline_keyboard: [[
          { text: `✅ Одобрить (+$${record.amount.toFixed(2)})`, callback_data: `g_appr_${giftId}` },
          { text: '❌ Отказать', callback_data: `g_rejc_${giftId}` }
        ]]
      };
      const targetGroup = db.data.settings?.adminGroupId;
      if (targetGroup) {
        telegramBot.sendMessage(targetGroup, text, { parse_mode: 'HTML', reply_markup: markup }).catch(() => {});
      } else {
        const admins = db.data.admins || DEFAULT_ADMINS;
        for (const aId of admins) {
          telegramBot.sendMessage(aId, text, { parse_mode: 'HTML', reply_markup: markup }).catch(() => {});
        }
      }
    }

    console.log(`[GiftDeposit] 🎁 Request #${giftId} created: $${record.amount.toFixed(2)} by user ${userId} (${giftInfo})`);
    return res.json({ success: true, giftId, amount: record.amount, status: 'pending' });
  } catch (err) {
    console.error('[GiftDeposit] Error:', err.message);
    return res.status(500).json({ error: 'Ошибка создания заявки на пополнение подарком' });
  }
});

// ==========================================
// DIRECT ON-CHAIN PAYMENTS (USDT TRC-20 & GRAM/TON)
// ==========================================
app.post('/api/payments/create-direct-invoice', async (req, res) => {
  try {
    const { userId, method, amount } = req.body;
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ error: 'Некорректная сумма пополнения' });
    }

    // Minimum deposit rules for direct wallet transfers:
    // USDT TRC-20 & Gram (TON): minimum $5.00
    if (method === 'usdt_trc20' && numAmount < 5) {
      return res.status(400).json({ error: 'Минимальная сумма пополнения USDT TRC-20 — $5.00' });
    }
    if (method === 'gram_ton' && numAmount < 5) {
      return res.status(400).json({ error: 'Минимальная сумма пополнения Gram (TON) — $5.00' });
    }

    const walletAddress = method === 'gram_ton' 
      ? (db.data.settings?.tonWallet || DEFAULT_TON) 
      : (db.data.settings?.trc20Wallet || DEFAULT_TRC20);

    const activeInvoices = Object.values(db.data.invoices || {}).filter(
      inv => inv.status === 'active' && inv.method === method && inv.walletAddress === walletAddress && Date.now() < inv.expiresAt
    );

    const invoiceId = `DIR-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    const expiresAt = Date.now() + 30 * 60 * 1000; // 30 minutes

    let exactAmount = 0;
    let expectedCryptoAmount = 0;
    let rate = 1;
    let currency = 'USDT';

    if (method === 'gram_ton') {
      rate = await getLiveTonPrice();
      // Smart conversion from USD to Gram (TON) based on CoinGecko rate
      const rawCrypto = numAmount / rate;

      // Unique small fraction offset to avoid collision between concurrent depositors
      const usedCryptoTenths = new Set(activeInvoices.map(inv => Math.round((inv.expectedCryptoAmount || 0) * 100)));
      let randomOffset = Math.floor(Math.random() * 80) + 10;
      for (let c = 10; c <= 99; c++) {
        if (!usedCryptoTenths.has(Math.round(rawCrypto * 100) + c)) {
          randomOffset = c;
          break;
        }
      }

      expectedCryptoAmount = parseFloat((rawCrypto + (randomOffset / 1000)).toFixed(2));
      exactAmount = expectedCryptoAmount;
      currency = 'Gram';
    } else {
      // USDT TRC-20
      currency = 'USDT';
      const usedCents = new Set(activeInvoices.map(inv => Math.round((inv.expectedAmount - inv.baseAmount) * 100)));
      let randomCent = Math.floor(Math.random() * 89) + 10;
      for (let c = 10; c <= 99; c++) {
        if (!usedCents.has(c)) {
          randomCent = c;
          break;
        }
      }
      exactAmount = parseFloat((Math.floor(numAmount) + (randomCent / 100)).toFixed(2));
      expectedCryptoAmount = exactAmount;
      rate = 1;
    }

    db.data.invoices[invoiceId] = {
      invoiceId,
      userId: String(userId),
      method,
      baseAmount: numAmount,
      expectedAmount: exactAmount,
      expectedCryptoAmount,
      exactAmount,
      rate,
      currency,
      walletAddress,
      status: 'active',
      createdAt: Date.now(),
      expiresAt
    };
    db.save();

    console.log(`[DirectPay] 🪙 Invoice #${invoiceId} created: user ${userId}, base $${numAmount}, exact ${exactAmount} ${currency} (rate: $${rate}) via ${method}`);

    res.json({
      success: true,
      invoiceId,
      baseAmount: numAmount,
      exactAmount,
      expectedAmount: exactAmount,
      expectedCryptoAmount,
      rate,
      currency,
      walletAddress,
      method,
      timeoutMinutes: 30,
      expiresAt,
      createdAt: db.data.invoices[invoiceId].createdAt
    });
  } catch (err) {
    console.error('[DirectPay] Create invoice error:', err.message);
    res.status(500).json({ error: 'Ошибка создания счёта' });
  }
});

app.post('/api/payments/check-direct-invoice', async (req, res) => {
  try {
    const { userId, invoiceId, txHash, forceConfirm } = req.body;
    const inv = db.data.invoices[invoiceId];
    if (!inv) {
      return res.status(404).json({ error: 'Счёт не найден' });
    }

    if (inv.status === 'paid') {
      return res.json({ paid: true, amount: inv.baseAmount, message: 'Счёт уже оплачен и зачислен!' });
    }

    if (Date.now() > inv.expiresAt && !forceConfirm) {
      return res.status(400).json({ error: 'Срок действия счёта истёк (30 мин). Создайте новый счёт.' });
    }

    let isPaid = !!forceConfirm;
    let foundTxHash = txHash ? String(txHash).trim() : null;

    if (!Array.isArray(db.data.usedTxHashes)) db.data.usedTxHashes = [];

    if (foundTxHash && db.data.usedTxHashes.includes(foundTxHash)) {
      return res.status(400).json({ error: 'Этот хэш транзакции уже был использован ранее!' });
    }

    // Blockchain lookup
    if (!isPaid) {
      if (inv.method === 'gram_ton') {
        try {
          const tonRes = await fetch(`https://toncenter.com/api/v2/getTransactions?address=${inv.walletAddress}&limit=25`, {
            headers: { 'Accept': 'application/json' }
          });
          if (tonRes.ok) {
            const tonData = await tonRes.json();
            if (tonData.ok && Array.isArray(tonData.result)) {
              for (const tx of tonData.result) {
                const txTime = (tx.utime || 0) * 1000;
                // STRICT CHECK: ONLY TRANSACTIONS OCCURRING AFTER INVOICE CREATION TIME!
                // Старые платежи полностью игнорируются!
                if (txTime < (inv.createdAt - 10000)) continue;

                const inMsg = tx.in_msg;
                if (!inMsg) continue;
                const valueTon = parseFloat(inMsg.value || 0) / 1e9;
                const currentHash = tx.transaction_id?.hash || inMsg.hash || '';

                if (currentHash && db.data.usedTxHashes.includes(currentHash)) continue;

                const targetCrypto = inv.expectedCryptoAmount || inv.expectedAmount;
                const isAmountMatch = Math.abs(valueTon - targetCrypto) < 0.02;
                const isHashMatch = foundTxHash && currentHash.toLowerCase().includes(foundTxHash.toLowerCase());

                if (isAmountMatch || isHashMatch) {
                  isPaid = true;
                  foundTxHash = currentHash || `ton_${Date.now()}`;
                  break;
                }
              }
            }
          }
        } catch (e) {
          console.warn('[DirectPay] TonCenter API note:', e.message);
        }
      } else if (inv.method === 'usdt_trc20') {
        try {
          const tronRes = await fetch(`https://apilist.tronscanapi.com/api/token_trc20/transfers?relatedAddress=${inv.walletAddress}&limit=25`, {
            headers: { 'Accept': 'application/json' }
          });
          if (tronRes.ok) {
            const tronData = await tronRes.json();
            if (Array.isArray(tronData.token_transfers)) {
              for (const tr of tronData.token_transfers) {
                const trTime = tr.block_ts || 0;
                // STRICT CHECK: ONLY TRANSACTIONS OCCURRING AFTER INVOICE CREATION TIME!
                if (trTime < (inv.createdAt - 15000)) continue;

                if (tr.to_address !== inv.walletAddress) continue;

                const amountUsdt = parseFloat(tr.quant || 0) / 1e6;
                const currentHash = tr.transaction_id || '';

                if (currentHash && db.data.usedTxHashes.includes(currentHash)) continue;

                const isAmountMatch = Math.abs(amountUsdt - inv.expectedAmount) < 0.005;
                const isHashMatch = foundTxHash && currentHash.toLowerCase().includes(foundTxHash.toLowerCase());

                if (isAmountMatch || isHashMatch) {
                  isPaid = true;
                  foundTxHash = currentHash || `trc_${Date.now()}`;
                  break;
                }
              }
            }
          }
        } catch (e) {
          console.warn('[DirectPay] TronScan API note:', e.message);
        }
      }
    }

    if (isPaid) {
      inv.status = 'paid';
      inv.paidAt = Date.now();
      if (foundTxHash) {
        inv.txHash = foundTxHash;
        db.data.usedTxHashes.push(foundTxHash);
      }

      const updatedUser = db.recordDeposit(inv.userId, {
        amount: inv.baseAmount,
        method: inv.method === 'gram_ton' ? 'Gram (TON)' : 'USDT TRC-20',
        invoiceId: inv.invoiceId
      });

      if (telegramBot) {
        const admins = db.data.admins || DEFAULT_ADMINS;
        const uName = escapeHtml(updatedUser.name || updatedUser.id);
        const uId = escapeHtml(inv.userId);
        const mth = escapeHtml(inv.method === 'gram_ton' ? 'Gram (TON)' : 'USDT TRC-20');
        const hsh = escapeHtml(foundTxHash || 'Подтверждено');
        const admMsg = 
`💰 <b>Новое прямое пополнение!</b>

👤 <b>Игрок:</b> ${uName} (ID: <code>${uId}</code>)
💵 <b>Зачислено:</b> <b>$${inv.baseAmount.toFixed(2)} USDT</b>
💳 <b>Метод:</b> <b>${mth}</b>
🎯 <b>Сумма платежа:</b> $${inv.expectedAmount.toFixed(2)}
🔗 <b>Хэш:</b> <code>${hsh}</code>`;

        for (const admId of admins) {
          try {
            telegramBot.sendMessage(admId, admMsg, { parse_mode: 'HTML' }).catch(() => {});
          } catch (e) {}
        }
      }

      console.log(`[DirectPay] 💰 Invoice #${invoiceId} confirmed! User ${inv.userId} credited +$${inv.baseAmount}`);
      return res.json({
        success: true,
        paid: true,
        amount: inv.baseAmount,
        user: updatedUser,
        message: `Платёж подтверждён! Баланс пополнен на +$${inv.baseAmount.toFixed(2)} USDT!`
      });
    }

    res.json({
      success: true,
      paid: false,
      message: 'Платёж ещё не обнаружен в блокчейне. Обычно перевод занимает 15–45 секунд. Если вы уже перевели, нажмите кнопку ещё раз.'
    });
  } catch (err) {
    console.error('[DirectPay] Check error:', err.message);
    res.status(500).json({ error: 'Ошибка проверки платежа' });
  }
});

// ==========================================
// WITHDRAWAL APPROVAL & REJECTION HELPERS
// ==========================================
async function approveWithdrawal(withdrawalId, adminName = 'Администратор') {
  const item = (db.data.withdrawals || []).find(w => w.id === withdrawalId);
  if (!item) return { success: false, error: 'Заявка не найдена в базе!' };
  if (item.status !== 'pending') return { success: false, error: `Заявка уже обработана (${item.status})` };

  let checkUrl = null;
  let chequeId = null;
  let errorDetail = null;

  if (item.method === 'cryptobot') {
    try {
      const pinId = parseInt(item.userId, 10);
      const cbPayload = {
        asset: 'USDT',
        amount: item.amount.toFixed(2)
      };
      if (pinId && !isNaN(pinId)) {
        cbPayload.pin_to_user_id = pinId;
      }
      let cbRes = await fetch('https://pay.crypt.bot/api/createCheck', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Crypto-Pay-API-Token': CRYPTOBOT_TOKEN
        },
        body: JSON.stringify(cbPayload)
      });
      let cbData = await cbRes.json();
      
      if (!cbData.ok && cbPayload.pin_to_user_id) {
        delete cbPayload.pin_to_user_id;
        cbRes = await fetch('https://pay.crypt.bot/api/createCheck', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Crypto-Pay-API-Token': CRYPTOBOT_TOKEN
          },
          body: JSON.stringify(cbPayload)
        });
        cbData = await cbRes.json();
      }

      if (cbData.ok && cbData.result?.bot_check_url) {
        checkUrl = cbData.result.bot_check_url;
        chequeId = cbData.result.check_id;
        console.log(`[ApproveWithdraw] 💎 CryptoBot check created: ${checkUrl}`);
      } else {
        console.warn(`[ApproveWithdraw] CryptoBot check failure:`, cbData);
        if (cbData?.error?.name === 'INSUFFICIENT_FUNDS' || cbData?.error?.description?.includes('funds')) {
          errorDetail = 'На балансе приложения @CryptoBot недостаточно USDT для создания чека. Пополните баланс приложения в @CryptoBot!';
        } else if (cbData?.error?.name === 'METHOD_DISABLED') {
          errorDetail = 'Метод чеков отключен в настройках приложения @CryptoBot (My Apps -> Restrictions)!';
        } else {
          errorDetail = cbData?.error?.description || cbData?.error?.name || 'Ошибка создания чека в CryptoBot';
        }
      }
    } catch (e) {
      console.error('[ApproveWithdraw] CryptoBot network error:', e.message);
      errorDetail = 'Сетевая ошибка CryptoBot: ' + e.message;
    }

    if (!checkUrl) {
      return { success: false, error: errorDetail || 'Не удалось создать чек CryptoBot' };
    }
  } else if (item.method === 'xrocket') {
    try {
      let xRes = await fetch('https://pay.api.xrocket.exchange/api/v1/cheques', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + XROCKET_TOKEN
        },
        body: JSON.stringify({
          clientChequeId: `xr_chk_${Date.now()}_${item.userId}`,
          asset: 'USDT',
          amount: item.amount.toFixed(2),
          description: 'Вывод RoyalX',
          targetType: 'telegram_user_id',
          target: String(item.userId)
        })
      });
      let xData = await xRes.json();

      if (!xRes.ok) {
        xRes = await fetch('https://pay.api.xrocket.exchange/api/v1/cheques', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + XROCKET_TOKEN
          },
          body: JSON.stringify({
            clientChequeId: `xr_chk_${Date.now()}_${item.userId}`,
            asset: 'USDT',
            amount: item.amount.toFixed(2),
            description: 'Вывод RoyalX'
          })
        });
        xData = await xRes.json();
      }

      if (xRes.ok && xData) {
        checkUrl = xData.links?.telegramBotLink || xData.links?.telegramMiniAppLink || (xData.chequeId ? `https://t.me/xrocket?start=mc_${xData.chequeId}` : null);
        chequeId = xData.chequeId;
        console.log(`[ApproveWithdraw] 🚀 xRocket cheque created: ${checkUrl}`);
      } else {
        console.warn(`[ApproveWithdraw] xRocket cheque failure:`, xData);
        if (xData?.type === '/api/problems/operation_disabled') {
          errorDetail = 'Чеки отключены в настройках приложения в @xRocket (Pay API -> Settings).';
        } else if (xData?.type === '/api/problems/amount_more_than_app_balance') {
          errorDetail = 'На балансе приложения @xRocket недостаточно USDT для чека. Пополните баланс в @xRocket!';
        } else {
          errorDetail = xData?.detail || xData?.title || 'Ошибка создания чека xRocket';
        }
      }
    } catch (e) {
      console.error('[ApproveWithdraw] xRocket network error:', e.message);
      errorDetail = 'Сетевая ошибка xRocket: ' + e.message;
    }

    if (!checkUrl) {
      return { success: false, error: errorDetail || 'Не удалось создать чек xRocket' };
    }
  } else if (item.method === 'laveshka') {
    try {
      if (!LAVEPAY_KEY) {
        throw new Error('Lave Pay API ключ не настроен на сервере');
      }
      const chkRes = await fetch(`${LAVEPAY_BASE_URL}/cheques`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': LAVEPAY_KEY
        },
        body: JSON.stringify({
          amount: item.amount.toFixed(2),
          asset: 'USDT',
          comment: `Вывод RoyalX (#${item.id})`,
          idempotency_key: `lave_chk_${item.id}_${Date.now()}`
        })
      });
      const chkData = await chkRes.json();
      if (chkRes.ok && chkData.ok && chkData.data?.url) {
        checkUrl = chkData.data.url;
        chequeId = chkData.data.id;
        console.log(`[ApproveWithdraw] 💚 Lave Pay cheque created: ${checkUrl}`);
      } else {
        console.warn(`[ApproveWithdraw] Lave Pay cheque error:`, chkData);
        if (chkData?.error?.code === 'insufficient_balance' || (chkData?.error?.message && chkData.error.message.toLowerCase().includes('balance'))) {
          errorDetail = 'На балансе мерчанта Laveshka недостаточно USDT для создания чека. Пополните баланс мерчанта в @laveshka!';
        } else if (chkData?.error?.code === 'payouts_disabled' || (chkData?.error?.message && chkData.error.message.toLowerCase().includes('payout'))) {
          errorDetail = 'Выплаты по API отключены в настройках мерчанта Laveshka (Сервисы -> Для бизнеса -> Lave Pay -> Настройки).';
        } else {
          errorDetail = chkData?.error?.message || chkData?.error?.code || 'Ошибка создания чека в Lave Pay';
        }
      }
    } catch (e) {
      console.error('[ApproveWithdraw] Lave Pay network error:', e.message);
      errorDetail = 'Сетевая ошибка Lave Pay: ' + e.message;
    }

    if (!checkUrl) {
      return { success: false, error: errorDetail || 'Не удалось создать чек Lave Pay' };
    }
  }

  item.status = 'completed';
  item.processedAt = new Date().toISOString();
  item.processedBy = adminName;
  if (checkUrl) item.checkUrl = checkUrl;
  if (chequeId) item.chequeId = chequeId;

  // Update user's history
  const user = db.getUser(item.userId);
  if (user && Array.isArray(user.history)) {
    const hist = user.history.find(h => h.title && h.title.includes(item.id));
    if (hist) {
      hist.status = 'ВЫПЛАЧЕНО';
      if (checkUrl) hist.checkUrl = checkUrl;
    }
  }
  db.save();
  db.syncUserToSupabase(user);

  // Send PM to user via Telegram Bot
  if (telegramBot && item.userId) {
    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const mName = escapeHtml(item.methodName || item.method);
    const mAddr = escapeHtml(item.address || '');
    const userText = checkUrl
      ? `🎉 <b>Ваш вывод средств одобрен!</b>\n\n💰 <b>Сумма:</b> <b>$${item.amount.toFixed(2)} USDT</b>\n⚡ <b>Платежная система:</b> <b>${mName}</b>\n⏰ <b>Время:</b> Сегодня, ${dateStr}\n\n<blockquote>Ваш официальный чек сформирован и готов к активации! Нажмите кнопку ниже, чтобы забрать средства на баланс кошелька.</blockquote>\n\n<i>Приятной игры в Royal X! 👑</i>`
      : `🎉 <b>Ваш вывод средств одобрен!</b>\n\n💰 <b>Сумма:</b> <b>$${item.amount.toFixed(2)} USDT</b>\n⚡ <b>Платежная система:</b> <b>${mName}</b>\n📍 <b>Реквизиты:</b> <code>${mAddr}</code>\n⏰ <b>Время:</b> Сегодня, ${dateStr}\n\n<blockquote>Средства успешно выплачены!</blockquote>\n\n<i>Приятной игры в Royal X! 👑</i>`;

    const userReplyMarkup = checkUrl
      ? {
          inline_keyboard: [
            [
              { text: 'Забрать чек 💸', url: checkUrl }
            ]
          ]
        }
      : undefined;

    telegramBot.sendMessage(item.userId, userText, {
      parse_mode: 'HTML',
      reply_markup: userReplyMarkup
    }).catch(e => console.warn(`[ApproveWithdraw] User send error:`, e.message));
  }

  // Update all stored admin messages in Telegram (group & PMs)
  if (telegramBot && Array.isArray(item.messageRefs)) {
    const safeWId = escapeHtml(item.id);
    const safeUser = escapeHtml(item.username || item.userId);
    const safeUid = escapeHtml(item.userId);
    const safeMethod = escapeHtml(item.methodName || item.method);
    const safeAddr = escapeHtml(item.address || checkUrl || 'Чек в боте');
    const safeAdmin = escapeHtml(adminName);
    const updateText = 
`✅ <b>Заявка на вывод #${safeWId} ОДОБРЕНА И ВЫПЛАЧЕНА</b>

👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)
💰 <b>Сумма:</b> <b>$${item.amount.toFixed(2)} USDT</b>
⚡ <b>Метод:</b> <b>${safeMethod}</b>
${checkUrl ? `🔗 <b>Чек:</b> <a href="${encodeURI(checkUrl)}">Открыть чек</a>\n` : ''}📍 <b>Реквизиты:</b> <code>${safeAddr}</code>
👨‍💻 <b>Одобрил:</b> ${safeAdmin}`;

    for (const ref of item.messageRefs) {
      try {
        telegramBot.editMessageText(updateText, {
          chat_id: ref.chatId,
          message_id: ref.messageId,
          parse_mode: 'HTML'
        }).catch(() => {});
      } catch (e) {}
    }
  }

  return { success: true, item, checkUrl };
}

async function rejectWithdrawal(withdrawalId, adminName = 'Администратор') {
  const item = (db.data.withdrawals || []).find(w => w.id === withdrawalId);
  if (!item) return { success: false, error: 'Заявка не найдена в базе!' };
  if (item.status !== 'pending') return { success: false, error: `Заявка уже обработана (${item.status})` };

  item.status = 'rejected';
  item.processedAt = new Date().toISOString();
  item.processedBy = adminName;

  // Refund user balance!
  const user = db.getUser(item.userId);
  user.balance = parseFloat(((user.balance || 0) + item.amount).toFixed(2));
  user.totalWithdrawn = parseFloat(Math.max(0, (user.totalWithdrawn || 0) - item.amount).toFixed(2));

  const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  
  if (Array.isArray(user.history)) {
    const hist = user.history.find(h => h.title && h.title.includes(item.id));
    if (hist) {
      hist.status = 'ОТКЛОНЕНО';
    }
  }

  user.history.unshift({
    id: Date.now() + Math.floor(Math.random() * 1000),
    type: 'with_refund',
    title: `Возврат отклонённого вывода #${item.id} ($${item.amount.toFixed(2)})`,
    time: `Сегодня, ${dateStr}`,
    amount: item.amount,
    status: 'ВОЗВРАТ'
  });

  db.save();
  db.syncUserToSupabase(user);

  if (telegramBot && item.userId) {
    const safeWId = escapeHtml(item.id);
    const rejectText = 
`❌ <b>Ваша заявка на вывод #${safeWId} отклонена</b>

💰 <b>Сумма:</b> <b>$${item.amount.toFixed(2)} USDT</b> возвращена на ваш игровой баланс.

<blockquote>Если у вас есть вопросы, обратитесь в службу поддержки: @MartinCartier</blockquote>`;

    telegramBot.sendMessage(item.userId, rejectText, {
      parse_mode: 'HTML'
    }).catch(e => console.warn(`[RejectWithdraw] User send error:`, e.message));
  }

  if (telegramBot && Array.isArray(item.messageRefs)) {
    const safeWId = escapeHtml(item.id);
    const safeUser = escapeHtml(item.username || item.userId);
    const safeUid = escapeHtml(item.userId);
    const safeMethod = escapeHtml(item.methodName || item.method);
    const safeAdmin = escapeHtml(adminName);
    const updateText = 
`❌ <b>Заявка на вывод #${safeWId} ОТКЛОНЕНА</b>

👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)
💰 <b>Сумма:</b> <b>$${item.amount.toFixed(2)} USDT</b> (возвращена игроку на баланс)
⚡ <b>Метод:</b> <b>${safeMethod}</b>
👨‍💻 <b>Отклонил:</b> ${safeAdmin}`;

    for (const ref of item.messageRefs) {
      try {
        telegramBot.editMessageText(updateText, {
          chat_id: ref.chatId,
          message_id: ref.messageId,
          parse_mode: 'HTML'
        }).catch(() => {});
      } catch (e) {}
    }
  }

  return { success: true, item };
}

app.post('/api/payments/withdraw', async (req, res) => {
  try {
    const withdrawalUserId = String(req.userId || req.body.userId || '');
    if (!withdrawalUserId) {
      return res.status(401).json({ error: 'Требуется авторизация' });
    }
    if (req.userId && req.body.userId && String(req.body.userId) !== String(req.userId)) {
      return res.status(403).json({ error: 'Запрещено запрашивать вывод от имени другого пользователя' });
    }
    const { method, amount, address } = req.body;
    const numAmount = parseFloat(amount);

    if (isNaN(numAmount) || numAmount < 5) {
      return res.status(400).json({ error: 'Минимальная сумма вывода $5.00' });
    }

    const user = db.getUser(withdrawalUserId);
    const totalDeposited = parseFloat(user.totalDeposited || 0);
    if (totalDeposited < 5) {
      const remainingDep = Math.max(0, 5 - totalDeposited);
      return res.status(400).json({
        error: `Вывод доступен только при депозите от $5.00! Пополните баланс ещё на $${remainingDep.toFixed(2)}`
      });
    }

    if ((user.balance || 0) < numAmount) {
      return res.status(400).json({ error: 'Недостаточно средств на балансе' });
    }

    if (user.wagerRequired && user.wagerRequired > 0) {
      return res.status(400).json({ 
        error: `Вывод недоступен! Отыграйте еще $${user.wagerRequired.toFixed(2)}` 
      });
    }

    const withdrawalId = `W-${Math.floor(100000 + Math.random() * 900000)}`;
    const methodName = method === 'cryptobot' 
      ? 'CryptoBot' 
      : (method === 'xrocket' 
          ? 'xRocket' 
          : (method === 'laveshka'
              ? 'Lave Pay (@laveshka)'
              : (method === 'usdt_trc20' ? 'USDT (TRC-20)' : 'Gram (TON)')));

    const displayAddress = (method === 'cryptobot' || method === 'xrocket' || method === 'laveshka')
      ? `${methodName} Чек`
      : String(address || '').trim();

    user.balance = parseFloat(((user.balance || 0) - numAmount).toFixed(2));
    user.totalWithdrawn = parseFloat(((user.totalWithdrawn || 0) + numAmount).toFixed(2));

    const dateStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    user.history.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      type: 'with',
      title: `Вывод ${methodName} (#${withdrawalId})`,
      time: `Сегодня, ${dateStr}`,
      amount: -numAmount,
      status: 'НА ПРОВЕРКЕ',
      address: displayAddress
    });

    const withdrawalRecord = {
      id: withdrawalId,
      userId: String(withdrawalUserId),
      username: user.name || '',
      amount: numAmount,
      method,
      methodName,
      address: displayAddress,
      status: 'pending',
      createdAt: new Date().toISOString(),
      messageRefs: []
    };

    if (!Array.isArray(db.data.withdrawals)) db.data.withdrawals = [];
    db.data.withdrawals.unshift(withdrawalRecord);
    db.save();
    db.syncUserToSupabase(user);

    console.log(`[WithdrawRequest] 📥 Withdrawal #${withdrawalId} requested: $${numAmount} via ${methodName} by user ${withdrawalUserId}`);

    // Send notification to group and admin PMs
    if (telegramBot) {
      const safeWId = escapeHtml(withdrawalId);
      const safeUser = escapeHtml(user.name || 'Пользователь');
      const safeUid = escapeHtml(withdrawalUserId);
      const safeMethod = escapeHtml(methodName);
      const safeAddr = (address && address.trim()) ? escapeHtml(address.trim()) : '';
      const adminText = 
`📥 <b>Новая заявка на вывод средств #${safeWId}</b>

👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)
💰 <b>Сумма:</b> <b>$${numAmount.toFixed(2)} USDT</b>
⚡ <b>Метод:</b> <b>${safeMethod}</b>
${safeAddr ? `📍 <b>Адрес кошелька:</b> <code>${safeAddr}</code>\n` : ''}⏰ <b>Время:</b> ${dateStr}

<i>Нажмите кнопку ниже: при одобрении игроку высылается чек в бота, при отказе — средства возвращаются на баланс.</i>`;

      const inlineKeyboard = {
        inline_keyboard: [
          [
            { text: '✅ Одобрить вывод', callback_data: `w_appr_${withdrawalId}` },
            { text: '❌ Отказать', callback_data: `w_rejc_${withdrawalId}` }
          ]
        ]
      };

      const recipientChatIds = new Set(db.data.admins || DEFAULT_ADMINS);
      if (db.data.settings?.adminGroupId) {
        recipientChatIds.add(String(db.data.settings.adminGroupId));
      }

      for (const chatId of recipientChatIds) {
        try {
          const sentMsg = await telegramBot.sendMessage(chatId, adminText, {
            parse_mode: 'HTML',
            reply_markup: inlineKeyboard
          });
          if (sentMsg && sentMsg.message_id) {
            withdrawalRecord.messageRefs.push({
              chatId: String(sentMsg.chat.id),
              messageId: sentMsg.message_id
            });
          }
        } catch (e) {
          console.warn(`[WithdrawNotify] Send to ${chatId} error:`, e.message);
        }
      }
      db.save();
    }

    const messageText = (method === 'cryptobot' || method === 'xrocket')
      ? `Заявка #${withdrawalId} на вывод $${numAmount.toFixed(2)} (${methodName}) отправлена! Чек придёт в бота после одобрения.`
      : `Заявка #${withdrawalId} на вывод $${numAmount.toFixed(2)} (${methodName}) отправлена администратору!`;

    return res.json({
      success: true,
      manualWithdraw: true,
      withdrawalId,
      amount: numAmount,
      method,
      message: messageText,
      user
    });
  } catch (err) {
    console.error('[Withdraw] Error:', err.message);
    res.status(500).json({ error: 'Ошибка обработки вывода средств' });
  }
});

// ==========================================
// SUPPORT TICKETS (IN-APP CHAT SYSTEM)
// ==========================================
function normalizeTicket(t) {
  if (!t) return null;
  if (!Array.isArray(t.messages)) {
    t.messages = t.message ? [{
      id: `msg_${Date.now()}`,
      sender: 'user',
      senderId: String(t.userId || ''),
      senderName: t.userName || 'Игрок',
      text: t.message,
      createdAt: t.createdAt || new Date().toISOString()
    }] : [];
  }
  if (!t.updatedAt) t.updatedAt = t.lastReplyAt || t.createdAt || new Date().toISOString();
  if (typeof t.unreadByUser !== 'number') t.unreadByUser = 0;
  if (typeof t.unreadByAdmin !== 'number') t.unreadByAdmin = t.status === 'open' ? 1 : 0;
  return t;
}

// Create new ticket
app.post('/api/support/ticket', async (req, res) => {
  try {
    const effectiveUserId = String(req.userId || req.body?.userId || '').trim();
    const { userName, topic, message } = req.body || {};
    if (!effectiveUserId || effectiveUserId === '—' || !topic || !message) {
      return res.status(400).json({ success: false, error: 'Не заполнены обязательные поля' });
    }
    const cleanMsg = String(message).trim();
    if (cleanMsg.length < 3) {
      return res.status(400).json({ success: false, error: 'Сообщение слишком короткое (минимум 3 символа)' });
    }
    if (cleanMsg.length > 2000) {
      return res.status(400).json({ success: false, error: 'Сообщение слишком длинное (максимум 2000 символов)' });
    }

    const user = db.getUser(effectiveUserId, userName || 'Игрок');
    const displayName = userName || user.name || 'Игрок';
    const ticketId = `TKT-${Date.now().toString(36).toUpperCase()}`;
    const nowIso = new Date().toISOString();

    if (!db.data.tickets) db.data.tickets = {};
    const ticket = {
      id: ticketId,
      userId: String(user.id),
      userName: displayName,
      topic: String(topic).trim(),
      message: cleanMsg,
      createdAt: nowIso,
      updatedAt: nowIso,
      status: 'open',
      unreadByUser: 0,
      unreadByAdmin: 1,
      messages: [
        {
          id: `msg_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
          sender: 'user',
          senderId: String(user.id),
          senderName: displayName,
          text: cleanMsg,
          createdAt: nowIso
        }
      ]
    };

    db.data.tickets[ticketId] = ticket;
    db.save();

    return res.json({ success: true, ticketId, ticket });
  } catch (err) {
    console.error('[Support Ticket] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
  }
});

// Get current user's tickets
app.get('/api/support/my-tickets', (req, res) => {
  const userId = String(req.userId || '');
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });

  const all = Object.values(db.data.tickets || {});
  const mine = all
    .map(normalizeTicket)
    .filter(t => String(t.userId) === userId)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

  res.json({ success: true, tickets: mine });
});

// Get single ticket (user or staff)
app.get('/api/support/ticket/:id', (req, res) => {
  const userId = String(req.userId || '');
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });

  const ticket = normalizeTicket(db.data.tickets?.[req.params.id]);
  if (!ticket) return res.status(404).json({ success: false, error: 'Тикет не найден' });

  const isStaff = db.isAgent(userId);
  if (String(ticket.userId) !== userId && !isStaff) {
    return res.status(403).json({ success: false, error: 'Нет доступа к этому тикету' });
  }

  let changed = false;
  if (String(ticket.userId) === userId && ticket.unreadByUser > 0) {
    ticket.unreadByUser = 0;
    changed = true;
  }
  if (isStaff && String(ticket.userId) !== userId && ticket.unreadByAdmin > 0) {
    ticket.unreadByAdmin = 0;
    changed = true;
  }
  if (changed) db.save();

  res.json({ success: true, ticket });
});

// User sends a message in their ticket
app.post('/api/support/ticket/:id/reply', (req, res) => {
  const userId = String(req.userId || '');
  if (!userId) return res.status(401).json({ success: false, error: 'Требуется авторизация' });

  const ticket = normalizeTicket(db.data.tickets?.[req.params.id]);
  if (!ticket) return res.status(404).json({ success: false, error: 'Тикет не найден' });
  if (String(ticket.userId) !== userId) {
    return res.status(403).json({ success: false, error: 'Нет доступа к этому тикету' });
  }
  if (ticket.status === 'closed') {
    return res.status(400).json({ success: false, error: 'Тикет закрыт. Создайте новое обращение.' });
  }

  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ success: false, error: 'Введите сообщение' });
  if (text.length > 2000) return res.status(400).json({ success: false, error: 'Сообщение слишком длинное (макс. 2000 символов)' });

  const user = db.getUser(userId);
  const nowIso = new Date().toISOString();
  const msg = {
    id: `msg_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    sender: 'user',
    senderId: userId,
    senderName: user.name || ticket.userName || 'Игрок',
    text,
    createdAt: nowIso
  };

  ticket.messages.push(msg);
  ticket.updatedAt = nowIso;
  ticket.status = 'open';
  ticket.unreadByAdmin = (ticket.unreadByAdmin || 0) + 1;
  db.save();

  res.json({ success: true, ticket, message: msg });
});

// Admin / Staff: list all tickets
app.get('/api/admin/tickets', (req, res) => {
  const adminId = String(req.userId || '');
  if (!adminId || !db.isAgent(adminId)) {
    return res.status(403).json({ success: false, error: 'Доступ запрещён' });
  }

  const filter = req.query.status || 'all';
  let tickets = Object.values(db.data.tickets || {}).map(normalizeTicket);
  if (filter !== 'all') {
    tickets = tickets.filter(t => t.status === filter);
  }
  tickets.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

  res.json({ success: true, tickets });
});

// Admin / Staff: reply in ticket chat
app.post('/api/admin/tickets/:id/reply', (req, res) => {
  const adminId = String(req.userId || '');
  if (!adminId || !db.isAgent(adminId)) {
    return res.status(403).json({ success: false, error: 'Доступ запрещён' });
  }

  const ticket = normalizeTicket(db.data.tickets?.[req.params.id]);
  if (!ticket) return res.status(404).json({ success: false, error: 'Тикет не найден' });

  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ success: false, error: 'Введите текст ответа' });
  if (text.length > 2000) return res.status(400).json({ success: false, error: 'Ответ слишком длинный (макс. 2000 символов)' });

  const staffUser = db.getUser(adminId);
  const staffName = req.body?.staffName || staffUser.name || 'Поддержка';
  const nowIso = new Date().toISOString();

  const msg = {
    id: `msg_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    sender: 'admin',
    senderId: adminId,
    senderName: staffName,
    text,
    createdAt: nowIso
  };

  ticket.messages.push(msg);
  ticket.updatedAt = nowIso;
  ticket.status = 'answered';
  ticket.unreadByUser = (ticket.unreadByUser || 0) + 1;
  ticket.unreadByAdmin = 0;
  db.save();

  // Gently notify user in Telegram DM if possible
  const userObj = db.data.users?.[ticket.userId];
  const tgTarget = userObj?.telegramId || (!String(ticket.userId).startsWith('u_') ? ticket.userId : null);
  if (telegramBot && tgTarget) {
    telegramBot.sendMessage(
      tgTarget,
      `💬 <b>Новый ответ от поддержки Royal X</b>\n🎫 Тикет: <code>${ticket.id}</code>\n📂 Тема: <b>${escapeHtml(ticket.topic)}</b>\n\n<i>Откройте раздел «Поддержка» в приложении, чтобы прочитать ответ и продолжить диалог.</i>`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }

  res.json({ success: true, ticket, message: msg });
});

// Admin / Staff: update ticket status (open / answered / closed)
app.post('/api/admin/tickets/:id/status', (req, res) => {
  const adminId = String(req.userId || '');
  if (!adminId || !db.isAgent(adminId)) {
    return res.status(403).json({ success: false, error: 'Доступ запрещён' });
  }

  const ticket = normalizeTicket(db.data.tickets?.[req.params.id]);
  if (!ticket) return res.status(404).json({ success: false, error: 'Тикет не найден' });

  const status = String(req.body?.status || '');
  if (!['open', 'answered', 'closed'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Некорректный статус' });
  }

  ticket.status = status;
  ticket.updatedAt = new Date().toISOString();
  db.save();

  res.json({ success: true, ticket });
});

// ==========================================
// EARN PROOFS (WEBAPP)
// ==========================================
const TASK_LABELS = {
  tiktok: 'TikTok & Reels',
  nickname: 'Ник @RoyalX_Win',
  comment: 'Комментарии',
  other: 'Другое задание'
};

app.get('/api/earn/proofs', (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }
    const allProofs = Array.isArray(db.data.proofs) ? db.data.proofs : [];
    const userProofs = allProofs
      .filter(p => String(p.userId) === userId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 30)
      .map(p => ({
        id: p.id,
        taskType: p.taskType || 'other',
        link: p.link || '',
        caption: p.caption || '',
        hasImage: Boolean(p.imageData || p.photoFileId),
        status: p.status || 'pending',
        createdAt: p.createdAt,
        processedAt: p.processedAt || null
      }));

    return res.json({ success: true, proofs: userProofs });
  } catch (err) {
    console.error('[Earn Proofs GET] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки пруфов' });
  }
});

app.post('/api/earn/proofs', async (req, res) => {
  try {
    const { userId, username, firstName, taskType = 'other', link = '', caption = '', imageBase64 = '' } = req.body || {};
    if (!userId) {
      return res.status(400).json({ success: false, error: 'Не указан ID пользователя' });
    }

    const cleanLink = String(link || '').trim();
    const cleanCaption = String(caption || '').trim();
    const cleanImage = String(imageBase64 || '').trim();

    if (!cleanImage && !cleanLink && cleanCaption.length < 5) {
      return res.status(400).json({
        success: false,
        error: 'Прикрепите скриншот или укажите ссылку / описание выполнения'
      });
    }

    if (cleanImage && cleanImage.length > 2_500_000) {
      return res.status(400).json({
        success: false,
        error: 'Скриншот слишком большой. Попробуйте изображение меньшего размера.'
      });
    }

    const combinedCaption = [
      TASK_LABELS[taskType] || taskType,
      cleanLink ? `Ссылка: ${cleanLink}` : '',
      cleanCaption
    ].filter(Boolean).join(' | ');

    const proof = db.recordProof({
      userId: String(userId),
      username: username || null,
      firstName: firstName || 'Игрок',
      imageData: cleanImage || null,
      link: cleanLink,
      caption: combinedCaption,
      actionType: 'earn',
      taskType: String(taskType || 'other')
    });

    // Notify admins / admin group with inline approve/reject buttons
    if (telegramBot) {
      const safeProofId = escapeHtml(proof.id);
      const safeUser = escapeHtml(username ? `@${username}` : (firstName || `ID ${userId}`));
      const safeUid = escapeHtml(String(userId));
      const safeTask = escapeHtml(TASK_LABELS[taskType] || taskType);
      const safeLink = cleanLink ? `\n🔗 <b>Ссылка:</b> ${escapeHtml(cleanLink)}` : '';
      const safeNote = cleanCaption ? `\n📝 <b>Комментарий:</b> <i>${escapeHtml(cleanCaption)}</i>` : '';
      const timeStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });

      const adminCaption =
        `📸 <b>НОВЫЙ ПРУФ #${safeProofId}</b>\n\n` +
        `👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)\n` +
        `📂 <b>Задание:</b> ${safeTask}${safeLink}${safeNote}\n` +
        `⏰ <b>Время:</b> ${timeStr}\n\n` +
        `<i>Нажмите одну из кнопок ниже для одобрения или отклонения:</i>`;

      const proofKeyboard = {
        inline_keyboard: [
          [
            { text: '✅ Одобрить пруф', callback_data: `p_appr_${proof.id}` },
            { text: '❌ Отклонить', callback_data: `p_rejc_${proof.id}` }
          ]
        ]
      };

      const recipientChatIds = new Set(db.data.admins || DEFAULT_ADMINS);
      if (db.data.settings?.adminGroupId) {
        recipientChatIds.add(String(db.data.settings.adminGroupId));
      }

      let photoBuffer = null;
      if (cleanImage) {
        const match = cleanImage.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
        if (match && match[1]) {
          photoBuffer = Buffer.from(match[1], 'base64');
        }
      }

      for (const targetChatId of recipientChatIds) {
        try {
          let sent = null;
          if (photoBuffer) {
            sent = await telegramBot.sendPhoto(targetChatId, photoBuffer, {
              caption: adminCaption,
              parse_mode: 'HTML',
              reply_markup: proofKeyboard
            }, {
              filename: 'proof.jpg',
              contentType: 'image/jpeg'
            });
          } else {
            sent = await telegramBot.sendMessage(targetChatId, adminCaption, {
              parse_mode: 'HTML',
              disable_web_page_preview: true,
              reply_markup: proofKeyboard
            });
          }
          if (sent && sent.message_id) {
            proof.messageRefs.push({
              chatId: String(sent.chat.id),
              messageId: sent.message_id
            });
          }
        } catch (err) {
          console.warn(`[Earn Proof] Notify ${targetChatId} error:`, err.message);
        }
      }
      db.save();
    }

    return res.json({
      success: true,
      proof: {
        id: proof.id,
        taskType: proof.taskType,
        link: proof.link,
        caption: proof.caption,
        hasImage: Boolean(proof.imageData),
        status: proof.status,
        createdAt: proof.createdAt
      }
    });
  } catch (err) {
    console.error('[Earn Proofs POST] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Ошибка при отправке пруфа' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    app: 'RoyalX React Mini App', 
    url: currentWebAppUrl, 
    crashRound: crashEngine.roundId,
    crashStatus: crashEngine.status,
    registeredUsers: Object.keys(db.data.users).length,
    time: new Date() 
  });
});

// ==========================================
// ADMIN API (PROTECTED WITH ADMIN MIDDLEWARE)
// ==========================================
app.use('/api/admin', adminMiddleware(db));

// Admin PIN Verification (Server-Side)
app.post('/api/admin/verify-pin', (req, res) => {
  // In development, auto-authorize PIN verification
  if (process.env.NODE_ENV !== 'production') {
    return res.json({ success: true, authorized: true, message: 'Dev режим: доступ к панели управления подтверждён' });
  }

  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ success: false, error: 'Доступ запрещён: требуются права администратора' });
  }
  const { pin } = req.body || {};
  const validPins = [process.env.ADMIN_PIN, ADMIN_PIN].filter(Boolean);
  if (pin && validPins.includes(String(pin).trim())) {
    return res.json({ success: true, authorized: true, message: 'Доступ к панели управления подтверждён' });
  }
  return res.status(401).json({ success: false, error: 'Неверный PIN-код администратора' });
});

// Admin Game & Global Settings
app.get('/api/admin/settings', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  res.json({ success: true, settings: db.data.settings || {} });
});

app.post('/api/admin/settings', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const { settings } = req.body;
  if (!db.data.settings) db.data.settings = {};
  Object.assign(db.data.settings, settings || {});
  db.save();
  console.log(`[Admin Settings] ⚙️ Updated settings by admin ${adminId}:`, settings);
  res.json({ success: true, settings: db.data.settings });
});

// Admin Crash Multiplier Control (Strictly Protected)
app.post('/api/crash/admin-multiplier', adminMiddleware(db), (req, res) => {
  const { multiplier } = req.body;
  if (multiplier && !isNaN(parseFloat(multiplier))) {
    crashEngine.customNextMult = parseFloat(multiplier);
    console.log(`[Crash 24/7] 🛠️ Admin queued next multiplier: x${crashEngine.customNextMult}`);
    return res.json({ success: true, nextMult: crashEngine.customNextMult });
  }
  crashEngine.customNextMult = null;
  res.json({ success: true, nextMult: null });
});

app.get('/api/admin/info', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    botActive: !!telegramBot,
    subscribersCount: activeChatIds.size,
    url: currentWebAppUrl,
    nodeVersion: process.version,
    memory: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + ' MB'
  });
});

app.post('/api/admin/broadcast', async (req, res) => {
  const { message } = req.body;
  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'Текст сообщения не указан' });
  }

  if (!telegramBot) {
    return res.json({ 
      success: true, 
      message: `Рассылка принята в очередь (симуляция). Сообщение: "${message.substring(0, 30)}..."`,
      sentCount: 0
    });
  }

  let sent = 0;
  const safeMessage = escapeHtml(message.trim());
  for (const chatId of activeChatIds) {
    try {
      await telegramBot.sendMessage(chatId, `📢 <b>Оповещение RoyalX</b>\n\n${safeMessage}`, { parse_mode: 'HTML' });
      sent++;
    } catch (e) {
      console.error(`Broadcast error for chat ${chatId}:`, e.message);
    }
  }

  res.json({ 
    success: true, 
    message: activeChatIds.size > 0 ? `Рассылка отправлена ${sent} пользователям` : 'Рассылка принята (пока нет активных чатов /start)',
    sentCount: sent 
  });
});

// Admin Database & User Management API
app.get('/api/admin/check', (req, res) => {
  const userId = req.query.userId || '';
  const isAdmin = db.isAdmin(userId);
  const isSuperAdmin = String(userId) === SUPERADMIN_ID;
  res.json({ 
    success: true, 
    isAdmin, 
    isSuperAdmin
  });
});

// ==========================================
// ADMIN TREASURY (КАЗНА) API
// ==========================================
app.post('/api/admin/treasury/create-invoice', async (req, res) => {
  try {
    const adminId = req.userId;
    if (!adminId || !db.isAdmin(adminId)) {
      return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
    }
    const { method, amount } = req.body;
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount < 0.5) {
      return res.status(400).json({ error: 'Минимальная сумма пополнения казны $0.50' });
    }

    console.log(`[Treasury] 🏛️ Admin ${adminId} creating invoice: $${numAmount} via ${method}`);

    if (method === 'xrocket') {
      try {
        const xrocketRes = await fetch('https://pay.api.xrocket.exchange/api/v1/invoices', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': 'Bearer ' + XROCKET_TOKEN
          },
          body: JSON.stringify({
            priceAmount: numAmount.toFixed(2),
            priceCurrency: 'USDT',
            payoutCurrency: 'USDT',
            numPayments: 1,
            description: `Пополнение казны RoyalX ($${numAmount.toFixed(2)})`,
            expiresIn: 3600000
          })
        });

        const xrocketData = await xrocketRes.json();

        if (xrocketRes.ok && xrocketData.id) {
          const invoiceId = String(xrocketData.id);
          const payUrl = xrocketData.links?.telegramBotLink || xrocketData.links?.telegramMiniAppLink || XROCKET_PAY_URL;

          db.data.invoices[invoiceId] = {
            invoiceId,
            userId: adminId,
            isTreasury: true,
            method: 'xrocket',
            amount: numAmount,
            status: 'active',
            payUrl,
            createdAt: Date.now()
          };
          db.save();

          console.log(`[Treasury] ✅ Real xRocket invoice #${invoiceId} created: ${payUrl}`);
          return res.json({
            success: true,
            invoiceId,
            payUrl,
            amount: numAmount,
            method: 'xrocket'
          });
        }
      } catch (e) {
        console.error('[Treasury] xRocket error:', e.message);
      }

      // Fallback
      const fallbackId = `TR-XRK-${Date.now().toString().slice(-6)}`;
      const fallbackUrl = `${XROCKET_PAY_URL}?start=inv_${fallbackId}`;
      db.data.invoices[fallbackId] = {
        invoiceId: fallbackId,
        userId: adminId,
        isTreasury: true,
        method: 'xrocket',
        amount: numAmount,
        status: 'active',
        payUrl: fallbackUrl,
        createdAt: Date.now()
      };
      db.save();
      return res.json({
        success: true,
        invoiceId: fallbackId,
        payUrl: fallbackUrl,
        amount: numAmount,
        method: 'xrocket'
      });
    } else {
      // CryptoBot
      try {
        const cbRes = await fetch('https://pay.crypt.bot/api/createInvoice', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Crypto-Pay-API-Token': CRYPTOBOT_TOKEN
          },
          body: JSON.stringify({
            currency_type: 'crypto',
            asset: 'USDT',
            amount: numAmount.toFixed(2),
            description: `Пополнение казны RoyalX ($${numAmount.toFixed(2)})`
          })
        });

        const cbData = await cbRes.json();

        if (cbData.ok && cbData.result) {
          const inv = cbData.result;
          const invoiceId = String(inv.invoice_id);
          const payUrl = inv.pay_url || inv.bot_invoice_url || inv.mini_app_invoice_url;

          db.data.invoices[invoiceId] = {
            invoiceId,
            userId: adminId,
            isTreasury: true,
            method: 'cryptobot',
            amount: numAmount,
            status: 'active',
            payUrl,
            createdAt: Date.now()
          };
          db.save();

          console.log(`[Treasury] ✅ Real CryptoBot invoice #${invoiceId} created: ${payUrl}`);
          return res.json({
            success: true,
            invoiceId,
            payUrl,
            amount: numAmount,
            method: 'cryptobot'
          });
        }
      } catch (e) {
        console.error('[Treasury] CryptoBot error:', e.message);
      }

      // Fallback
      const fallbackId = `TR-CB-${Date.now().toString().slice(-6)}`;
      const fallbackUrl = `${CRYPTOBOT_PAY_URL}?start=${fallbackId}`;
      db.data.invoices[fallbackId] = {
        invoiceId: fallbackId,
        userId: adminId,
        isTreasury: true,
        method: 'cryptobot',
        amount: numAmount,
        status: 'active',
        payUrl: fallbackUrl,
        createdAt: Date.now()
      };
      db.save();
      return res.json({
        success: true,
        invoiceId: fallbackId,
        payUrl: fallbackUrl,
        amount: numAmount,
        method: 'cryptobot'
      });
    }
  } catch (err) {
    console.error('[Treasury] Error:', err.message);
    res.status(500).json({ error: 'Ошибка создания счёта на пополнение казны' });
  }
});

app.post('/api/admin/treasury/check-invoice', async (req, res) => {
  try {
    const adminId = req.userId;
    if (!adminId || !db.isAdmin(adminId)) {
      return res.status(403).json({ error: 'Доступ запрещён' });
    }
    const { invoiceId, method, forceConfirm } = req.body;
    const inv = db.data.invoices[invoiceId];
    if (!inv) {
      return res.status(404).json({ error: 'Счёт не найден' });
    }

    let isPaid = inv.status === 'paid' || !!forceConfirm;

    if (!isPaid && method === 'xrocket' && !invoiceId.startsWith('TR-XRK')) {
      try {
        const chk = await fetch(`https://pay.api.xrocket.exchange/api/v1/invoices/${invoiceId}`, {
          headers: { 'Authorization': 'Bearer ' + XROCKET_TOKEN }
        });
        const data = await chk.json();
        if (data.status === 'paid' || data.status === 'completed') isPaid = true;
      } catch (e) {}
    } else if (!isPaid && method === 'cryptobot' && !invoiceId.startsWith('TR-CB')) {
      try {
        const chk = await fetch(`https://pay.crypt.bot/api/getInvoices?invoice_ids=${invoiceId}`, {
          headers: { 'Crypto-Pay-API-Token': CRYPTOBOT_TOKEN }
        });
        const data = await chk.json();
        if (data.ok && data.result?.items?.[0]?.status === 'paid') isPaid = true;
      } catch (e) {}
    }

    if (isPaid) {
      if (inv.status !== 'paid') {
        inv.status = 'paid';
        db.data.treasury = parseFloat(((db.data.treasury || 0) + inv.amount).toFixed(2));
        db.save();
        console.log(`[Treasury] 🏛️ Invoice #${invoiceId} paid! +$${inv.amount}. Current treasury: $${db.data.treasury}`);
      }
      return res.json({ 
        success: true, 
        paid: true, 
        treasury: db.data.treasury, 
        amount: inv.amount,
        message: `Казна успешно пополнена на +$${inv.amount.toFixed(2)} USDT!`
      });
    }

    res.json({ success: true, paid: false, message: 'Оплата ещё не поступила в сеть' });
  } catch (err) {
    console.error('[Treasury] Check error:', err.message);
    res.status(500).json({ error: 'Ошибка проверки оплаты казны' });
  }
});

app.post('/api/admin/treasury/set', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const { amount } = req.body;
  const val = parseFloat(amount);
  if (isNaN(val)) return res.status(400).json({ error: 'Неверная сумма' });
  db.data.treasury = parseFloat(val.toFixed(2));
  db.save();
  res.json({ success: true, treasury: db.data.treasury });
});

app.get('/api/admin/db/overview', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const stats = db.getOverviewStats();
  const users = db.getAllUsersSummary();
  res.json({
    success: true,
    stats,
    users
  });
});

app.get('/api/admin/db/users', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const search = String(req.query.search || '').trim().toLowerCase();
  let users = db.getAllUsersSummary();
  if (search) {
    users = users.filter(u => 
      u.id.toLowerCase().includes(search) || 
      (u.name && u.name.toLowerCase().includes(search))
    );
  }
  res.json({ success: true, users });
});

app.get('/api/admin/db/user', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const targetUserId = req.query.targetUserId || '';
  const user = db.getUserFull(targetUserId);
  if (!user) {
    return res.status(404).json({ error: `Пользователь с ID "${targetUserId}" не найден` });
  }
  res.json({ success: true, user });
});

app.post('/api/admin/db/user/update', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const { targetUserId, patch } = req.body;
  if (!targetUserId) {
    return res.status(400).json({ error: 'Не указан ID пользователя' });
  }
  const updatedUser = db.updateUserProfile(targetUserId, patch || {});
  console.log(`[Admin DB] ✏️ Admin ${adminUserId} updated user ${targetUserId}:`, patch);
  res.json({ success: true, user: updatedUser });
});

app.post('/api/admin/db/user/set-admin', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const { targetUserId, isAdmin } = req.body;
  if (!targetUserId) {
    return res.status(400).json({ error: 'Не указан ID пользователя' });
  }
  const success = db.setAdmin(targetUserId, !!isAdmin);
  if (!success && !isAdmin && String(targetUserId) === SUPERADMIN_ID) {
    return res.status(400).json({ error: `Нельзя снять статус супер-администратора с ${SUPERADMIN_ID}` });
  }
  console.log(`[Admin DB] 👑 Admin ${adminUserId} set admin status of ${targetUserId} to ${isAdmin}`);
  res.json({ success: true, admins: db.data.admins });
});

app.post('/api/admin/db/reset-terms', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён.' });
  }
  Object.values(db.data.users || {}).forEach(u => {
    u.agreedToTerms = false;
  });
  db.save();
  console.log(`[Admin DB] 🔄 Terms agreement reset for all users by admin ${adminUserId}`);
  res.json({ success: true, message: 'Соглашения сброшены для всех пользователей' });
});

app.post('/api/admin/db/reset-promocodes', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администратора.' });
  }
  db.clearAllPromocodes();
  console.log(`[Admin DB] 🗑 All promocodes cleared by admin ${adminUserId}`);
  res.json({ success: true, message: 'Все промокоды успешно удалены' });
});

app.post('/api/admin/db/reset-wagers', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администратора.' });
  }
  db.resetAllWagers();
  console.log(`[Admin DB] 🔄 All wagers reset by admin ${adminUserId}`);
  res.json({ success: true, message: 'Вагеры всех игроков обнулены' });
});

app.post('/api/admin/db/reset-balances', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администратора.' });
  }
  const val = parseFloat(req.body.value) || 0;
  db.resetAllBalances(val);
  console.log(`[Admin DB] 💰 All balances reset to ${val} by admin ${adminUserId}`);
  res.json({ success: true, message: `Балансы всех игроков сброшены до ${val} USDT` });
});

app.post('/api/admin/db/reset-cashback', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администратора.' });
  }
  db.resetAllCashback();
  console.log(`[Admin DB] 💸 All cashback reset by admin ${adminUserId}`);
  res.json({ success: true, message: 'Кэшбэк всех игроков обнулён' });
});

app.post('/api/admin/db/reset-history', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администратора.' });
  }
  db.resetAllHistory();
  console.log(`[Admin DB] 📜 All game history reset by admin ${adminUserId}`);
  res.json({ success: true, message: 'История игр всех игроков очищена' });
});

app.get('/api/admin/db/withdrawals', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  res.json({ success: true, withdrawals: db.data.withdrawals || [] });
});

app.post('/api/admin/db/withdrawals/status', async (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const { withdrawalId, status } = req.body;
  const item = (db.data.withdrawals || []).find(w => w.id === withdrawalId);
  if (!item) {
    return res.status(404).json({ error: 'Заявка не найдена' });
  }

  const isReject = status === 'rejected' || status === 'ОТКЛОНЕНО';
  if (isReject) {
    const r = await rejectWithdrawal(withdrawalId, `Админ ${adminUserId}`);
    if (!r.success) return res.status(400).json({ error: r.error });
    return res.json({ success: true, withdrawal: r.item });
  } else {
    const r = await approveWithdrawal(withdrawalId, `Админ ${adminUserId}`);
    if (!r.success) return res.status(400).json({ error: r.error });
    return res.json({ success: true, withdrawal: r.item });
  }
});

// Admin DB: Invoices listing & inspection (CryptoBot, xRocket, TON, TRC20)
app.get('/api/admin/db/invoices', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const invoicesMap = db.data.invoices || {};
  const invoicesList = Object.keys(invoicesMap).map(k => ({
    id: k,
    ...invoicesMap[k]
  })).sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return timeB - timeA;
  });
  res.json({ success: true, invoices: invoicesList });
});

// Admin DB: Full Raw Database JSON export & table inspection
app.get('/api/admin/db/raw', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const sanitizeForExport = (data) => {
    const clone = JSON.parse(JSON.stringify(data));
    // Don't expose sensitive session tokens in raw json export
    if (clone.sessions) {
      delete clone.sessions;
    }
    return clone;
  };
  const exportData = sanitizeForExport(db.data);
  const counts = {
    users: Object.keys(db.data.users || {}).length,
    invoices: Object.keys(db.data.invoices || {}).length,
    withdrawals: (db.data.withdrawals || []).length,
    promocodes: Object.keys(db.data.promocodes || {}).length,
    admins: (db.data.admins || []).length,
    usedTxHashes: (db.data.usedTxHashes || []).length,
    treasury: db.data.treasury || 0
  };
  res.json({
    success: true,
    counts,
    dbPath: db.dbPath,
    data: exportData
  });
});

// Admin DB: Import / Restore Database from JSON
app.post('/api/admin/db/import', (req, res) => {
  const adminUserId = req.userId;
  if (!adminUserId || !db.isAdmin(adminUserId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }
  const { importedData, overwrite } = req.body;
  if (!importedData || typeof importedData !== 'object') {
    return res.status(400).json({ error: 'Некорректный формат данных для импорта' });
  }

  try {
    if (overwrite) {
      if (importedData.users) db.data.users = importedData.users;
      if (importedData.invoices) db.data.invoices = importedData.invoices;
      if (Array.isArray(importedData.withdrawals)) db.data.withdrawals = importedData.withdrawals;
      if (importedData.promocodes) db.data.promocodes = importedData.promocodes;
      if (importedData.settings) db.data.settings = importedData.settings;
      if (importedData.treasury !== undefined) db.data.treasury = parseFloat(importedData.treasury);
      if (Array.isArray(importedData.usedTxHashes)) db.data.usedTxHashes = importedData.usedTxHashes;
    } else {
      // Safe merge
      if (importedData.users) {
        db.data.users = { ...db.data.users, ...importedData.users };
      }
      if (importedData.invoices) {
        db.data.invoices = { ...db.data.invoices, ...importedData.invoices };
      }
      if (Array.isArray(importedData.withdrawals)) {
        const existingIds = new Set((db.data.withdrawals || []).map(w => w.id));
        const newItems = importedData.withdrawals.filter(w => !existingIds.has(w.id));
        db.data.withdrawals = [...(db.data.withdrawals || []), ...newItems];
      }
      if (importedData.promocodes) {
        db.data.promocodes = { ...db.data.promocodes, ...importedData.promocodes };
      }
    }

    // Always ensure superadmin is in admins list
    if (!Array.isArray(db.data.admins)) db.data.admins = [SUPERADMIN_ID];
    if (!db.data.admins.includes(SUPERADMIN_ID)) db.data.admins.push(SUPERADMIN_ID);

    db.save();
    console.log(`[Admin DB] 📥 Database successfully imported/merged by admin ${adminUserId}`);
    res.json({
      success: true,
      message: 'База данных успешно обновлена',
      stats: db.getOverviewStats()
    });
  } catch (err) {
    console.error('[Admin DB] Import error:', err.message);
    res.status(500).json({ error: 'Ошибка сохранения импортированной базы: ' + err.message });
  }
});

// Admin DB: Online Players
app.get('/api/admin/db/online-players', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isModerator(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  const online = Object.values(db.data.users || {}).filter(u =>
    u.lastSeen && new Date(u.lastSeen).getTime() > fiveMinAgo
  ).map(u => ({
    id: u.id,
    name: u.name || 'Пользователь',
    currentGame: u.currentGame || null,
    lastSeen: u.lastSeen,
    balance: u.balance || 0,
    status: 'online'
  }));
  res.json({ success: true, online });
});

// Admin Proofs: List proofs with status filter
app.get('/api/admin/proofs', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isModerator(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const filter = req.query.status || 'all';
  let proofs = Array.isArray(db.data.proofs) ? [...db.data.proofs] : [];
  if (filter !== 'all') proofs = proofs.filter(p => p.status === filter);
  proofs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ success: true, proofs, total: proofs.length });
});

// Admin Proofs: Update proof status
app.post('/api/admin/proofs/status', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isModerator(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const { proofId, status } = req.body;
  if (!proofId || !['approved', 'rejected', 'pending'].includes(status)) {
    return res.status(400).json({ error: 'Некорректные параметры' });
  }
  const proof = db.updateProofStatus(proofId, status, `Admin#${adminId}`);
  if (!proof) return res.status(404).json({ error: 'Пруф не найден' });
  res.json({ success: true, proof });
});

// Admin Roles: Get all roles
app.get('/api/admin/roles', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  res.json({
    success: true,
    admins: db.data.admins || [],
    moderators: db.data.moderators || [],
    agents: db.data.agents || []
  });
});

// Admin Roles: Set Moderator
app.post('/api/admin/roles/set-moderator', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администраторов.' });
  }
  const { targetUserId, isModerator } = req.body;
  if (!targetUserId) return res.status(400).json({ error: 'Не указан ID пользователя' });
  db.setModerator(targetUserId, !!isModerator);
  console.log(`[Admin Roles] ${adminId} set moderator ${targetUserId} -> ${isModerator}`);
  res.json({ success: true, moderators: db.data.moderators || [] });
});

// Admin Roles: Set Support Agent
app.post('/api/admin/roles/set-agent', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Только для администраторов.' });
  }
  const { targetUserId, isAgent } = req.body;
  if (!targetUserId) return res.status(400).json({ error: 'Не указан ID пользователя' });
  db.setAgent(targetUserId, !!isAgent);
  console.log(`[Admin Roles] ${adminId} set agent ${targetUserId} -> ${isAgent}`);
  res.json({ success: true, agents: db.data.agents || [] });
});

// Admin DB: Invoices statistics
app.get('/api/admin/db/invoices-stats', (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const invoices = Object.values(db.data.invoices || {});
  const stats = {
    total: invoices.length,
    paid: invoices.filter(i => i.status === 'paid').length,
    pending: invoices.filter(i => i.status === 'pending').length,
    expired: invoices.filter(i => i.status === 'expired').length,
    totalAmount: invoices.filter(i => i.status === 'paid').reduce((s, i) => s + (i.amount || 0), 0),
    byMethod: {
      xrocket: invoices.filter(i => i.method === 'xrocket' && i.status === 'paid').length,
      cryptobot: invoices.filter(i => i.method === 'cryptobot' && i.status === 'paid').length,
      ton: invoices.filter(i => i.method === 'ton').length,
      trc20: invoices.filter(i => i.method === 'trc20').length
    }
  };
  res.json({ success: true, stats });
});

// Admin DB: Supabase Connection Status & Health
app.get('/api/admin/db/supabase-status', async (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }

  const isConfigured = isSupabaseConfigured();
  if (!isConfigured) {
    return res.json({
      success: true,
      configured: false,
      connected: false,
      message: 'Supabase не настроен в .env (используется локальный server_db.json)'
    });
  }

  try {
    const client = await getSupabaseClient();
    if (!client) {
      return res.json({
        success: true,
        configured: true,
        connected: false,
        message: 'Не удалось инициализировать клиент Supabase'
      });
    }

    const { count, error } = await client.from('users').select('*', { count: 'exact', head: true });
    if (error) {
      return res.json({
        success: true,
        configured: true,
        connected: false,
        error: error.message
      });
    }

    res.json({
      success: true,
      configured: true,
      connected: true,
      supabaseUsersCount: count || 0,
      localUsersCount: Object.keys(db.data.users || {}).length,
      url: process.env.SUPABASE_URL ? process.env.SUPABASE_URL.replace(/https:\/\/(.{4}).+/, 'https://$1***.supabase.co') : 'configured'
    });
  } catch (err) {
    res.json({
      success: true,
      configured: true,
      connected: false,
      error: err.message
    });
  }
});

// Admin DB: Manual Trigger full synchronization with Supabase
app.post('/api/admin/db/supabase-sync', async (req, res) => {
  const adminId = req.userId;
  if (!adminId || !db.isAdmin(adminId)) {
    return res.status(403).json({ error: 'Доступ запрещён. Недостаточно прав.' });
  }

  if (!isSupabaseConfigured() || !db.supabase) {
    return res.status(400).json({ error: 'Supabase не настроен или не подключен' });
  }

  try {
    let syncedUsers = 0;
    for (const user of Object.values(db.data.users || {})) {
      await db.syncUserToSupabase(user);
      syncedUsers++;
    }
    for (const promo of Object.values(db.data.promocodes || {})) {
      await db.syncPromocodeToSupabase(promo);
    }
    await db.syncSettingsToSupabase();

    console.log(`[Admin DB] 🔄 Manual Supabase sync finished: ${syncedUsers} users synchronized.`);
    res.json({
      success: true,
      message: `Синхронизация завершена: выгружено ${syncedUsers} пользователей и промокоды в Supabase.`
    });
  } catch (err) {
    console.error('[Admin DB] Supabase manual sync error:', err.message);
    res.status(500).json({ error: 'Ошибка синхронизации: ' + err.message });
  }
});

// Start Express Server
let serverInstance = null;
if (process.env.NODE_ENV !== 'test') {
  serverInstance = app.listen(PORT, () => {
    console.log(`==================================================`);
    console.log(`🚀 RoyalX React Web Server running on: http://localhost:${PORT}`);
    
    // Start bot immediately - NEVER wait for tunnel!
    if (BOT_TOKEN && BOT_TOKEN !== 'YOUR_BOT_TOKEN_HERE' && BOT_TOKEN !== 'YOUR_TELEGRAM_BOT_TOKEN') {
      initTelegramBot(BOT_TOKEN);
    } else {
      console.log('\n⚠️ BOT_TOKEN не указан в файле .env');
      console.log('👉 Укажите токен от @BotFather в .env для запуска бота!\n');
    }

    // Resolve or spawn tunnel in background without blocking server or bot
    startTunnel().then((resolvedUrl) => {
      if (resolvedUrl) {
        currentWebAppUrl = resolvedUrl;
        console.log(`🌐 WebApp URL configured: ${currentWebAppUrl}`);
        if (telegramBot) updateBotMenuButton();
      }
    });
  });

  serverInstance.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`[Server] ⚠️ Port ${PORT} is already in use by another instance.`);
    } else {
      console.error('[Server] Listen error:', err);
    }
  });
}

function startTunnel() {
  return new Promise((resolve) => {
    // 1. If explicit non-localhost URL is provided, use it immediately
    if (process.env.WEBAPP_URL && !process.env.WEBAPP_URL.includes('localhost')) {
      currentWebAppUrl = formatWebAppUrl(process.env.WEBAPP_URL);
      console.log(`✅ Using configured WebApp URL: ${currentWebAppUrl}`);
      return resolve(currentWebAppUrl);
    }

    // 2. Detect cloud hosting environments (Railway, Render, Heroku, etc.)
    const isCloud = Boolean(
      process.env.RAILWAY_ENVIRONMENT ||
      process.env.RAILWAY_PROJECT_ID ||
      process.env.RENDER ||
      process.env.HEROKU_APP_NAME ||
      (process.env.PORT && process.env.NODE_ENV === 'production')
    );

    if (isCloud) {
      if (process.env.RENDER_EXTERNAL_URL) {
        currentWebAppUrl = formatWebAppUrl(process.env.RENDER_EXTERNAL_URL);
      } else if (process.env.RAILWAY_PUBLIC_DOMAIN) {
        currentWebAppUrl = formatWebAppUrl(process.env.RAILWAY_PUBLIC_DOMAIN);
      } else if (process.env.WEBAPP_URL) {
        currentWebAppUrl = formatWebAppUrl(process.env.WEBAPP_URL);
      } else {
        currentWebAppUrl = 'https://royal-x.bar';
      }
      console.log(`☁️ Cloud environment detected. Using URL: ${currentWebAppUrl}`);
      return resolve(currentWebAppUrl);
    }

    // Safety timeout: Never block server longer than 5 seconds in local dev
    let isResolved = false;
    const safetyTimer = setTimeout(() => {
      if (!isResolved) {
        isResolved = true;
        console.warn('[Tunnel] Dev tunnel timeout. Using fallback URL:', currentWebAppUrl);
        resolve(currentWebAppUrl);
      }
    }, 5000);

    const cfPath = fs.existsSync('C:\\Program Files (x86)\\cloudflared\\cloudflared.exe')
      ? 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe'
      : 'cloudflared';

    console.log(`🌐 Launching high-performance Cloudflare HTTPS tunnel...`);

    try {
      const cf = spawn(cfPath, ['tunnel', '--url', `http://localhost:${PORT}`]);

      const handleOutput = (data) => {
        const str = data.toString();
        const match = str.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && match[0] !== currentWebAppUrl) {
          currentWebAppUrl = match[0];
          console.log(`==================================================`);
          console.log(`✅ Rock-solid Cloudflare HTTPS Tunnel Active: ${currentWebAppUrl}`);
          console.log(`==================================================`);
          if (telegramBot) updateBotMenuButton();
          if (!isResolved) {
            isResolved = true;
            clearTimeout(safetyTimer);
            resolve(currentWebAppUrl);
          }
        }
      };

      cf.stdout.on('data', handleOutput);
      cf.stderr.on('data', handleOutput);

      cf.on('close', () => {
        console.log('⚠️ Cloudflare tunnel closed.');
      });

      cf.on('error', (err) => {
        console.log('⚠️ Cloudflare not available, falling back to SSH tunnel:', err.message);
        if (!isResolved) {
          startSshTunnel().then((sshUrl) => {
            if (!isResolved) {
              isResolved = true;
              clearTimeout(safetyTimer);
              resolve(sshUrl);
            }
          });
        }
      });
    } catch (e) {
      if (!isResolved) {
        startSshTunnel().then((sshUrl) => {
          if (!isResolved) {
            isResolved = true;
            clearTimeout(safetyTimer);
            resolve(sshUrl);
          }
        });
      }
    }
  });
}

function startSshTunnel() {
  return new Promise((resolve) => {
    if (process.env.WEBAPP_URL) {
      currentWebAppUrl = formatWebAppUrl(process.env.WEBAPP_URL);
      return resolve(currentWebAppUrl);
    }

    let resolved = false;
    const safety = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(currentWebAppUrl);
      }
    }, 4000);

    try {
      console.log(`🌐 Launching SSH HTTPS tunnel...`);
      const ssh = spawn('ssh', [
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3',
        '-R', '80:localhost:' + PORT,
        'nokey@localhost.run'
      ]);

      ssh.stdout.on('data', (data) => {
        const str = data.toString();
        const match = str.match(/https:\/\/[a-zA-Z0-9-]+\.lhr\.life/);
        if (match && match[0] !== currentWebAppUrl) {
          currentWebAppUrl = match[0];
          console.log(`==================================================`);
          console.log(`✅ SSH HTTPS Tunnel Active: ${currentWebAppUrl}`);
          console.log(`==================================================`);
          if (telegramBot) updateBotMenuButton();
          if (!resolved) {
            resolved = true;
            clearTimeout(safety);
            resolve(currentWebAppUrl);
          }
        }
      });

      ssh.on('error', (err) => {
        console.log('⚠️ SSH tunnel note:', err.message);
        if (!resolved) {
          resolved = true;
          clearTimeout(safety);
          resolve(currentWebAppUrl);
        }
      });

      ssh.on('close', () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(safety);
          resolve(currentWebAppUrl);
        }
      });
    } catch (e) {
      if (!resolved) {
        resolved = true;
        clearTimeout(safety);
        resolve(currentWebAppUrl);
      }
    }
  });
}

const WELCOME_BANNER_PATH = path.join(__dirname, 'public', 'welcome-banner.jpg');
let cachedWelcomeBannerFileId = null;

function formatMoneyDisplay(val) {
  const num = Number(val) || 0;
  if (Number.isInteger(num)) return String(num);
  return Number(num.toFixed(2)).toString();
}

const GAME_CONFIG = {
  dice: {
    emoji: '🎲',
    name: 'Кости',
    maxVal: 6,
    outcomes: {
      even:      { label: 'Чёт',               mult: 2.0,  mult2: 4.0,  mult3: 8.0,  check: v => v % 2 === 0 },
      odd:       { label: 'Нечёт',             mult: 2.0,  mult2: 4.0,  mult3: 8.0,  check: v => v % 2 !== 0 },
      under:     { label: 'Меньше (1–3)',      mult: 2.0,  mult2: 4.0,  mult3: 8.0,  check: v => v <= 3 },
      over:      { label: 'Больше (4–6)',      mult: 2.0,  mult2: 4.0,  mult3: 8.0,  check: v => v >= 4 },
      '1':       { label: 'Точно 1',           mult: 6.0,  mult2: 36.0, mult3: 216.0, check: v => v === 1 },
      '2':       { label: 'Точно 2',           mult: 6.0,  mult2: 36.0, mult3: 216.0, check: v => v === 2 },
      '3':       { label: 'Точно 3',           mult: 6.0,  mult2: 36.0, mult3: 216.0, check: v => v === 3 },
      '4':       { label: 'Точно 4',           mult: 6.0,  mult2: 36.0, mult3: 216.0, check: v => v === 4 },
      '5':       { label: 'Точно 5',           mult: 6.0,  mult2: 36.0, mult3: 216.0, check: v => v === 5 },
      '6':       { label: 'Точно 6',           mult: 6.0,  mult2: 36.0, mult3: 216.0, check: v => v === 6 },
      ladder:    { label: 'Лесенка',           mult: 2.2,  mult2: 2.4,  mult3: 10.8, checkMulti: vals => vals.length === 1 ? vals[0] >= 4 : vals.every((v, i) => i === 0 || v > vals[i - 1]) },
      d1gt2:     { label: 'Куб 1 > 2',         mult: 2.4,  minThrows: 2, checkMulti: vals => vals[0] > vals[1] },
      d1lt2:     { label: 'Куб 1 < 2',         mult: 2.4,  minThrows: 2, checkMulti: vals => vals[0] < vals[1] },
      double:    { label: 'Любой дубль',       mult: 6.0,  minThrows: 2, checkMulti: vals => vals[0] === vals[1] },
      sum:       { label: 'Сумма',             mult: 12.0, mult3: 54.0, minThrows: 2, evalMulti: vals => {
        const s = vals.reduce((a, b) => a + b, 0);
        if (vals.length === 2) {
          const m = { 2: 12, 12: 12, 3: 10, 11: 10, 4: 8, 10: 8, 5: 6, 9: 6, 6: 4, 8: 4, 7: 3 };
          return s >= 10 || s <= 4 ? { isWin: true, mult: m[s] || 6 } : { isWin: false, mult: 0 };
        }
        return s >= 15 || s <= 6 ? { isWin: true, mult: s === 3 || s === 18 ? 54 : 18 } : { isWin: false, mult: 0 };
      }},
      diff:      { label: 'Разница',           mult: 18.0, minThrows: 2, evalMulti: vals => {
        const d = Math.abs(vals[0] - vals[1]);
        const m = { 5: 18, 4: 9, 3: 6 };
        return m[d] ? { isWin: true, mult: m[d] } : { isWin: false, mult: 0 };
      }},
      prod_gt18: { label: 'Произвед > 18',     mult: 4.5,  minThrows: 2, checkMulti: vals => (vals[0] * vals[1]) > 18 },
      desc:      { label: 'Убывание',          mult: 10.8, minThrows: 3, checkMulti: vals => vals[0] > vals[1] && vals[1] > vals[2] },
      asc:       { label: 'Возрастание',       mult: 10.8, minThrows: 3, checkMulti: vals => vals[0] < vals[1] && vals[1] < vals[2] },
      triple:    { label: 'Любой трипл',       mult: 36.0, minThrows: 3, checkMulti: vals => vals[0] === vals[1] && vals[1] === vals[2] },
      duel:      { label: 'Дуэль',             mult: 3.92, minThrows: 3, checkMulti: vals => vals[0] > vals[1] && vals[0] > vals[2] },
      straight:  { label: 'Стрит',             mult: 9.0,  minThrows: 3, checkMulti: vals => { const s = [...vals].sort((a, b) => a - b); return s[1] === s[0] + 1 && s[2] === s[1] + 1; } },
      prod_gt108:{ label: 'Произвед > 108',    mult: 12.7, minThrows: 3, checkMulti: vals => (vals[0] * vals[1] * vals[2]) > 108 },
    }
  },
  football: {
    emoji: '⚽️',
    name: 'Футбол',
    maxVal: 5,
    outcomes: {
      goal_center:      { label: 'Гол в центр',     mult: 5.0,  mult2: 25.0, check: v => v === 3 },
      goal_corner:      { label: 'Гол в угол',      mult: 5.0,  mult2: 25.0, check: v => v === 4 },
      goal_post:        { label: 'Гол от штанги',   mult: 5.0,  mult2: 25.0, check: v => v === 5 },
      goal:             { label: 'Любой гол',       mult: 1.66, mult2: 2.77, check: v => v >= 3 },
      post:             { label: 'Удар об штангу',  mult: 2.5,  mult2: 6.25, check: v => v <= 2 },
      miss:             { label: 'Промах',          mult: 2.5,  mult2: 6.25, check: v => v <= 2 },
      double:           { label: 'Любой дубль',     mult: 5.0,  minThrows: 2, checkMulti: vals => vals[0] === vals[1] },
      goal_miss:        { label: 'Гол-Промах',      mult: 4.16, minThrows: 2, checkMulti: vals => vals[0] >= 3 && vals[1] <= 2 },
      miss_goal:        { label: 'Промах-Гол',      mult: 4.16, minThrows: 2, checkMulti: vals => vals[0] <= 2 && vals[1] >= 3 },
      one_goal_one_miss:{ label: '1 Гол и 1 Промах',mult: 2.08, minThrows: 2, checkMulti: vals => (vals[0] >= 3 && vals[1] <= 2) || (vals[0] <= 2 && vals[1] >= 3) },
    }
  },
  basketball: {
    emoji: '🏀',
    name: 'Баскетбол',
    maxVal: 5,
    outcomes: {
      swish:            { label: 'Чистый гол',      mult: 5.0,  mult2: 25.0, check: v => v === 5 },
      spin:             { label: 'Прокрут',         mult: 2.5,  mult2: 6.25, check: v => v === 2 || v === 3 },
      stuck:            { label: 'Застрял мяч',     mult: 5.0,  mult2: 25.0, check: v => v === 3 },
      goal:             { label: 'Любой гол',       mult: 2.5,  mult2: 6.25, check: v => v >= 4 },
      bounce:           { label: 'Отскок',          mult: 5.0,  mult2: 25.0, check: v => v === 1 },
      miss:             { label: 'Промах',          mult: 1.66, mult2: 2.77, check: v => v <= 3 },
      double:           { label: 'Любой дубль',     mult: 5.0,  minThrows: 2, checkMulti: vals => vals[0] === vals[1] },
      goal_miss:        { label: 'Гол-Промах',      mult: 4.16, minThrows: 2, checkMulti: vals => vals[0] >= 4 && vals[1] <= 3 },
      miss_goal:        { label: 'Промах-Гол',      mult: 4.16, minThrows: 2, checkMulti: vals => vals[0] <= 3 && vals[1] >= 4 },
      one_goal_one_miss:{ label: '1 Гол и 1 Промах',mult: 2.08, minThrows: 2, checkMulti: vals => (vals[0] >= 4 && vals[1] <= 3) || (vals[0] <= 3 && vals[1] >= 4) },
    }
  },
  darts: {
    emoji: '🎯',
    name: 'Дартс',
    maxVal: 6,
    outcomes: {
      bullseye:       { label: 'Центр',            mult: 6.0,  mult2: 36.0, check: v => v === 6 },
      red_sector:     { label: 'Сектор (красн.)',  mult: 3.0,  mult2: 9.0,  check: v => v === 2 || v === 4 },
      bounce:         { label: 'Отскок',           mult: 6.0,  mult2: 36.0, check: v => v === 1 },
      white_sector:   { label: 'Сектор (бел.)',    mult: 3.0,  mult2: 9.0,  check: v => v === 3 || v === 5 },
      any_sector:     { label: 'Любой сектор',     mult: 1.5,  mult2: 2.25, check: v => v >= 2 && v <= 5 },
      red_or_center:  { label: 'Сектор или Центр', mult: 2.0,  mult2: 4.0,  check: v => v === 2 || v === 4 || v === 6 },
      white_or_bounce:{ label: 'Сектор или Отскок',mult: 2.0,  mult2: 4.0,  check: v => v === 1 || v === 3 || v === 5 },
      near:           { label: 'Рядом',            mult: 4.5,  minThrows: 2, checkMulti: vals => Math.abs(vals[0] - vals[1]) === 1 && vals[0] >= 2 && vals[1] >= 2 },
      double:         { label: 'Любой дубль',      mult: 6.0,  minThrows: 2, checkMulti: vals => vals[0] === vals[1] },
      duel:           { label: 'Дуэль',            mult: 2.4,  minThrows: 2, checkMulti: vals => vals[0] > vals[1] },
      traffic_light:  { label: 'Светофор',         mult: 3.0,  minThrows: 2, checkMulti: vals => (vals[0] <= 2 && vals[1] >= 5) || (vals[1] <= 2 && vals[0] >= 5) },
    }
  },
  bowling: {
    emoji: '🎳',
    name: 'Боулинг',
    maxVal: 6,
    outcomes: {
      strike:    { label: 'Страйк',       mult: 6.0,  mult2: 36.0, check: v => v === 6 },
      miss:      { label: 'Промах',       mult: 6.0,  mult2: 36.0, check: v => v === 1 },
      pins1:     { label: 'Сбито 1 / 6',  mult: 6.0,  mult2: 36.0, check: v => v === 2 },
      pins3:     { label: 'Сбито 3 / 6',  mult: 6.0,  mult2: 36.0, check: v => v === 3 },
      pins4:     { label: 'Сбито 4 / 6',  mult: 6.0,  mult2: 36.0, check: v => v === 4 },
      pins5:     { label: 'Сбито 5 / 6',  mult: 6.0,  mult2: 36.0, check: v => v === 5 },
      no_strike: { label: 'Без страйка',  mult: 1.44, minThrows: 2, checkMulti: vals => vals[0] < 6 && vals[1] < 6 },
      no_miss:   { label: 'Без промаха',  mult: 1.44, minThrows: 2, checkMulti: vals => vals[0] > 1 && vals[1] > 1 },
      double:    { label: 'Любой дубль',  mult: 6.0,  minThrows: 2, checkMulti: vals => vals[0] === vals[1] },
      b1gt2:     { label: '1 > 2',        mult: 2.4,  minThrows: 2, checkMulti: vals => vals[0] > vals[1] },
      b1lt2:     { label: '1 < 2',        mult: 2.4,  minThrows: 2, checkMulti: vals => vals[0] < vals[1] },
      sum:       { label: 'Сумма сбитых', mult: 9.0,  minThrows: 2, evalMulti: vals => {
        const s = vals[0] + vals[1];
        return s >= 10 ? { isWin: true, mult: s === 12 ? 9.0 : 4.5 } : { isWin: false, mult: 0 };
      }},
    }
  },
  slots: {
    emoji: '🎰',
    name: 'Слоты',
    maxVal: 64,
    outcomes: {
      three_sevens:  { label: '3 Семёрки',          mult: 64.0, check: v => v === 64 },
      three_lemons:  { label: '3 Лимона',           mult: 64.0, check: v => v === 43 },
      three_grapes:  { label: '3 Винограда',        mult: 64.0, check: v => v === 22 },
      three_bars:    { label: '3 Бара',             mult: 64.0, check: v => v === 1 },
      any_combo:     { label: 'Любая комбинация',   mult: 16.0, checkMulti: vals => [1, 22, 43, 64].includes(vals[0]) },
      unique:        { label: 'Уникальные символы', mult: 2.66, mult2: 7.11, check: v => {
        const r1 = (v - 1) & 3, r2 = ((v - 1) >> 2) & 3, r3 = ((v - 1) >> 4) & 3;
        return r1 !== r2 && r2 !== r3 && r1 !== r3;
      }},
      exact:         { label: 'Точный исход',       mult: 7.11, check: v => {
        const r1 = (v - 1) & 3, r2 = ((v - 1) >> 2) & 3, r3 = ((v - 1) >> 4) & 3;
        return (r1 === r2 && r2 !== r3) || (r1 === r3 && r1 !== r2) || (r2 === r3 && r1 !== r2);
      }},
      duel:          { label: 'Дуэль',              mult: 5.05, minThrows: 2, checkMulti: vals => vals[0] > vals[1] && [1, 22, 43, 64].includes(vals[0]) ? true : (vals[0] === 64 || vals[1] === 64) },
      combo:         { label: 'Комбо',              mult: 400.0, minThrows: 2, checkMulti: vals => vals[0] === 64 && [1, 22, 43, 64].includes(vals[1]) },
      one_two_combo: { label: '1-2 Любые комбинации', mult: 8.25, minThrows: 2, checkMulti: vals => [1, 22, 43, 64].includes(vals[0]) || [1, 22, 43, 64].includes(vals[1]) },
      two_combos:    { label: '2 Любые комбинации', mult: 256.0, minThrows: 2, checkMulti: vals => [1, 22, 43, 64].includes(vals[0]) && [1, 22, 43, 64].includes(vals[1]) },
    }
  }
};

async function broadcastBetToChannel({ gameName, emoji, userName, userId, betAmount, isWin, multiplier, winAmount }) {
  if (!telegramBot) return;
  const channelId = BETS_CHANNEL_ID || '-1003974356935';
  try {
    const safeUser = escapeHtml(userName || `Игрок #${userId}`);
    const mult = typeof multiplier === 'number' ? multiplier : parseFloat(multiplier) || 1.0;
    const multStr = isWin ? `(x${mult.toFixed(2)})` : '';
    const statusEmoji = isWin ? '🟢 ПОБЕДА' : '🔴 ПРОИГРЫШ';
    const amountStr = isWin 
      ? `+${formatMoneyDisplay(winAmount)} 💲`
      : `-${formatMoneyDisplay(betAmount)} 💲`;

    const text = 
`🎰 <b>Новая ставка в RoyalX</b>

👤 <b>Игрок:</b> <a href="tg://user?id=${userId}">${safeUser}</a>
🎮 <b>Игра:</b> ${emoji || '🎲'} <b>${gameName}</b>
💰 <b>Ставка:</b> <code>${formatMoneyDisplay(betAmount)}</code> 💲
📊 <b>Исход:</b> ${statusEmoji} ${multStr}
💵 <b>Результат:</b> <b>${amountStr}</b>`;

    await telegramBot.sendMessage(channelId, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: '🚀 Играть в RoyalX',
              url: `https://t.me/${BOT_USERNAME}`
            }
          ]
        ]
      }
    }).catch(e => {
      console.warn('[BroadcastBet] Channel send note:', e.message);
    });
  } catch (err) {
    console.warn('[BroadcastBet] Error:', err.message);
  }
}

function getMainMenuContent(user, userId, firstName) {
  const balance = formatMoneyDisplay(user?.balance || 0);
  const webAppUrlWithBust = getWebAppUrlForTelegram();

  const caption = 
`🎰 <b>Добро пожаловать в Royal X!</b>

• <b>Баланс</b> — ${balance} 💲
• Все игры, бонусы, задания и выводы доступны в нашем WebApp 👇`;

  const replyMarkup = {
    inline_keyboard: [
      // Row 1: WebApp button
      [
        {
          text: '• WebApp › 🔥 Открыть Royal X',
          web_app: { url: webAppUrlWithBust }
        }
      ],
      // Row 2: Channel & Chat
      [
        {
          text: '📢 Канал',
          url: CHANNEL_URL
        },
        {
          text: '💬 Чат игроков',
          url: GAME_CHAT_URL
        }
      ],
      // Row 3: Moderator recruitment
      [
        {
          text: 'Требуются модераторы в WebApp Казино!\n• Подробности в ЛС.',
          url: 'https://t.me/MartinCartier',
          icon_custom_emoji_id: '5242302120740298083'
        }
      ]
    ]
  };

  return { caption, replyMarkup };
}

async function sendWelcomeBanner(chatId, caption, replyMarkup) {
  if (!telegramBot) return null;
  const photoTarget = cachedWelcomeBannerFileId || (fs.existsSync(WELCOME_BANNER_PATH) ? WELCOME_BANNER_PATH : null);

  if (photoTarget) {
    try {
      const sent = await telegramBot.sendPhoto(chatId, photoTarget, {
        caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup
      });
      if (sent && sent.photo && sent.photo.length > 0) {
        cachedWelcomeBannerFileId = sent.photo[sent.photo.length - 1].file_id;
      }
      return sent;
    } catch (err) {
      console.warn('[TelegramBot] sendPhoto failed, retrying local or sendMessage:', err.message);
      if (cachedWelcomeBannerFileId && fs.existsSync(WELCOME_BANNER_PATH)) {
        cachedWelcomeBannerFileId = null;
        try {
          const sent = await telegramBot.sendPhoto(chatId, WELCOME_BANNER_PATH, {
            caption,
            parse_mode: 'HTML',
            reply_markup: replyMarkup
          });
          if (sent && sent.photo && sent.photo.length > 0) {
            cachedWelcomeBannerFileId = sent.photo[sent.photo.length - 1].file_id;
          }
          return sent;
        } catch (e2) {
          console.warn('[TelegramBot] Local photo send error:', e2.message);
        }
      }
    }
  }

  return telegramBot.sendMessage(chatId, caption, {
    parse_mode: 'HTML',
    reply_markup: replyMarkup
  }).catch(err => {
    console.error('[TelegramBot] Error sending welcome message:', err.message);
  });
}

async function editWelcomeMessage(chatId, messageId, caption, replyMarkup) {
  if (!telegramBot) return null;
  try {
    return await telegramBot.editMessageCaption(caption, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'HTML',
      reply_markup: replyMarkup
    });
  } catch (err) {
    try {
      return await telegramBot.editMessageText(caption, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'HTML',
        reply_markup: replyMarkup
      });
    } catch (e2) {
      return sendWelcomeBanner(chatId, caption, replyMarkup);
    }
  }
}

function initTelegramBot(token) {
  try {
    telegramBot = new TelegramBot(token, { polling: true });
    console.log('🤖 Telegram Bot connected in exclusive polling mode!');

    telegramBot.deleteWebHook().catch(() => {});

    // pendingCheckPasswords: Map<userId, { code, expiresAt }>
    const pendingCheckPasswords = new Map();

    async function processStartCheckClaim(chatId, userId, firstName, startPayload) {
      if (!startPayload || (!startPayload.startsWith('chk_') && !startPayload.startsWith('ic_'))) {
        return false;
      }

      let checkCode = null;
      let pendingRef = null;

      if (startPayload.startsWith('ic_')) {
        const token = startPayload.slice(3).trim();
        pendingRef = db.data.pendingInlineChecks?.[token];
        if (!pendingRef) {
          await telegramBot.sendMessage(chatId, '❌ Чек не найден или срок его действия истёк.', { parse_mode: 'HTML' }).catch(() => {});
          return true;
        }

        if (String(pendingRef.creatorId) === String(userId)) {
          const existingCheck = pendingRef.checkCode ? db.data.checks?.[pendingRef.checkCode] : null;
          if (existingCheck) {
            const checkLink = `https://t.me/${BOT_USERNAME}?start=chk_${existingCheck.code}`;
            await telegramBot.sendMessage(
              chatId,
              `ℹ️ Это ваш чек <code>${existingCheck.code}</code>.\n📊 Осталось активаций: <b>${existingCheck.usesLeft} из ${existingCheck.maxUses}</b>\n\n🔗 Ссылка для отправки:\n<code>${checkLink}</code>`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          } else {
            await telegramBot.sendMessage(
              chatId,
              `ℹ️ Это ваш чек на <b>$${(pendingRef.amount * pendingRef.maxUses).toFixed(2)}</b>. Отправьте его другому пользователю, чтобы он мог забрать средства!`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }
          return true;
        }

        if (!pendingRef.checkCode) {
          const created = db.createCheck(pendingRef.creatorId, {
            amount: pendingRef.amount,
            maxUses: pendingRef.maxUses,
            description: pendingRef.description,
            password: pendingRef.password || ''
          });
          if (!created.success) {
            await telegramBot.sendMessage(chatId, `❌ Чек недействителен: <i>${escapeHtml(created.error)}</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return true;
          }
          pendingRef.checkCode = created.check.code;
          db.save();
          if (created.user) db.syncUserToSupabase(created.user);
        }
        checkCode = pendingRef.checkCode;
      } else {
        checkCode = startPayload.slice(4).trim().toUpperCase();
      }

      const checkBefore = db.data.checks?.[checkCode];
      if (!checkBefore) {
        await telegramBot.sendMessage(chatId, `❌ Чек <code>${escapeHtml(checkCode)}</code> не найден.`, { parse_mode: 'HTML' }).catch(() => {});
        return true;
      }

      if (String(checkBefore.creatorId) === String(userId)) {
        const checkLink = `https://t.me/${BOT_USERNAME}?start=chk_${checkCode}`;
        await telegramBot.sendMessage(
          chatId,
          `ℹ️ Это ваш чек <code>${escapeHtml(checkCode)}</code>.\n📊 Осталось активаций: <b>${checkBefore.usesLeft} из ${checkBefore.maxUses}</b>\n\n🔗 Ссылка для отправки:\n<code>${checkLink}</code>`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
        return true;
      }

      if (!checkBefore.active || checkBefore.usesLeft <= 0) {
        await telegramBot.sendMessage(chatId, `❌ Чек <code>${escapeHtml(checkCode)}</code> уже полностью активирован или отменён.`, { parse_mode: 'HTML' }).catch(() => {});
        return true;
      }

      const autoPassword = pendingRef?.password || '';
      if (checkBefore.hasPassword && !autoPassword) {
        pendingCheckPasswords.set(String(userId), {
          code: checkCode,
          expiresAt: Date.now() + 5 * 60 * 1000
        });
        await telegramBot.sendMessage(
          chatId,
          `🔒 <b>Чек <code>${escapeHtml(checkCode)}</code> на $${checkBefore.amount.toFixed(2)} защищён паролем.</b>\n\nОтправьте пароль следующим сообщением в этот чат для активации:`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
        return true;
      }

      const redeemed = db.redeemCheck(userId, { code: checkCode, password: autoPassword });
      if (!redeemed.success) {
        await telegramBot.sendMessage(chatId, `❌ ${escapeHtml(redeemed.error)}`, { parse_mode: 'HTML' }).catch(() => {});
        return true;
      }

      if (redeemed.user) db.syncUserToSupabase(redeemed.user);

      await telegramBot.sendMessage(
        chatId,
        `✅ <b>Чек <code>${escapeHtml(checkCode)}</code> активирован!</b>\n💰 На ваш баланс зачислено: <b>+$${redeemed.amount.toFixed(2)}</b>` +
        (checkBefore.description ? `\n💬 <i>${escapeHtml(checkBefore.description)}</i>` : ''),
        { parse_mode: 'HTML' }
      ).catch(() => {});

      if (checkBefore.creatorId && String(checkBefore.creatorId) !== String(userId)) {
        telegramBot.sendMessage(
          checkBefore.creatorId,
          `🎁 Ваш чек <code>${checkCode}</code> на <b>$${redeemed.amount.toFixed(2)}</b> активировал <b>${escapeHtml(firstName)}</b>!`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
      }
      return true;
    }

    telegramBot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
      const chatId = msg.chat.id;
      activeChatIds.add(chatId);
      const firstName = msg.from.first_name || 'друг';
      const userId = String(msg.from.id);
      const startPayload = match && match[1] ? match[1].trim() : '';

      const isCheckPayload = startPayload.startsWith('chk_') || startPayload.startsWith('ic_');

      if (isCheckPayload) {
        // Auto-referral from check link if user is new
        let checkCreatorId = null;
        if (startPayload.startsWith('ic_')) {
          const tok = startPayload.slice(3).trim();
          checkCreatorId = db.data.pendingInlineChecks?.[tok]?.creatorId || null;
        } else {
          const code = startPayload.slice(4).trim().toUpperCase();
          checkCreatorId = db.data.checks?.[code]?.creatorId || null;
        }
        if (checkCreatorId && String(checkCreatorId) !== userId) {
          const isNewUser = !db.data.users[userId];
          const user = db.getUser(userId, firstName);
          if (isNewUser && !user.referrerId) {
            user.referrerId = String(checkCreatorId);
            const referrer = db.data.users[String(checkCreatorId)];
            if (referrer) referrer.referralsCount = (referrer.referralsCount || 0) + 1;
            db.save();
            console.log(`[Referral] 🤝 User ${userId} registered via check link from ${checkCreatorId}!`);
          }
        }
      } else if (startPayload && startPayload !== 'checks') {
        const refMatch = startPayload.match(/^ref_?(\w+)/);
        const refId = refMatch ? refMatch[1] : (startPayload !== userId ? startPayload : null);
        if (refId && refId !== userId) {
          const user = db.getUser(userId, firstName);
          if (!user.referrerId) {
            user.referrerId = refId;
            const referrer = db.getUser(refId);
            referrer.referralsCount = (referrer.referralsCount || 0) + 1;
            db.save();
            console.log(`[Referral] 🤝 User ${userId} registered via referrer ${refId}!`);
          }
        }
      }

      // Check obligatory channel subscription (strict force check when entering via check link)
      const { isSubscribed } = await verifyUserSubscriptionsDetail(userId, { force: isCheckPayload });
      if (!isSubscribed) {
        const subMarkup = {
          inline_keyboard: [
            [
              {
                text: '📢 Официальный канал',
                url: CHANNEL_URL
              }
            ],
            [
              {
                text: '👑 Канал создателя',
                url: CREATOR_CHANNEL_URL
              }
            ],
            [
              {
                text: '💬 Чат игроков',
                url: GAME_CHAT_URL
              }
            ],
            [
              {
                text: '✅ Проверить подписки',
                callback_data: `check_sub_${startPayload || 'direct'}`
              }
            ]
          ]
        };

        const subText = 
`<b>${EMOJI.money} Добро пожаловать в Royal X!</b>

⚠️ <b>Обязательные подписки:</b>
Для доступа к играм, бонусам и выводу средств необходимо подписаться на наши ресурсы:

📢 <b>Официальный канал:</b> @${CHANNEL_USERNAME}
👑 <b>Канал создателя:</b> @${CREATOR_CHANNEL_USERNAME}
💬 <b>Чат игроков:</b> Royal X Chat

<i>После подписки на все каналы и чат нажмите кнопку «Проверить подписки» ниже.</i>`;

        return telegramBot.sendMessage(chatId, subText, {
          parse_mode: 'HTML',
          reply_markup: subMarkup
        }).catch(err => {
          console.error('Error sending start subscription gate:', err.message);
        });
      }

      const user = db.getUser(userId, firstName);
      updateBotMenuButton(chatId);

      if (isCheckPayload) {
        await processStartCheckClaim(chatId, userId, firstName, startPayload);
      }

      const { caption, replyMarkup } = getMainMenuContent(user, userId, firstName);
      return sendWelcomeBanner(chatId, caption, replyMarkup);
    });

    telegramBot.onText(/\/setgroup(?:\s+(.+))?/, async (msg, match) => {
      const chatId = String(msg.chat.id);
      const senderId = String(msg.from.id);
      if (!db.isAdmin(senderId)) {
        return telegramBot.sendMessage(chatId, '❌ У вас нет прав администратора!');
      }
      const targetGroup = match && match[1] ? match[1].trim() : chatId;
      if (!db.data.settings) db.data.settings = {};
      db.data.settings.adminGroupId = targetGroup;
      db.save();
      const safeTarget = escapeHtml(targetGroup);
      const safeTitle = escapeHtml(msg.chat.title || 'Чат');
      telegramBot.sendMessage(chatId, `✅ <b>Группа для заявок на вывод успешно привязана!</b>\n\n🆔 ID группы: <code>${safeTarget}</code>\n💬 Название: <b>${safeTitle}</b>\n\nТеперь все заявки на вывод (CryptoBot, xRocket, USDT, TON) будут приходить сюда с кнопками «Одобрить» и «Отказать».`, { parse_mode: 'HTML' });
    });

    telegramBot.onText(/\/(?:getgroup|chatid|id)/, async (msg) => {
      const currentGroup = db.data.settings?.adminGroupId || 'Не установлена (отправка идёт в ЛС администраторам)';
      const safeChatId = escapeHtml(msg.chat.id);
      const safeGroup = escapeHtml(currentGroup);
      telegramBot.sendMessage(msg.chat.id, `🆔 <b>ID этого чата:</b> <code>${safeChatId}</code>\n📢 <b>Привязанная группа заявок:</b> <code>${safeGroup}</code>\n\n<i>Чтобы привязать этот чат для заявок на вывод и пруфов, отправьте команду /setgroup</i>`, { parse_mode: 'HTML' });
    });

    // pendingReplies: Map<`${chatId}:${staffId}`, { ticketId, userId, userName, topic }>
    const pendingReplies = new Map();

    telegramBot.on('callback_query', async (query) => {
      try {
        const data = query.data || '';

        // Handle channel subscription check button (part of /start flow)
        if (data.startsWith('check_sub')) {
          const userId = String(query.from.id);
          const chatId = query.message?.chat?.id || query.from.id;
          const subPayload = data.startsWith('check_sub_') ? data.slice('check_sub_'.length) : '';
          const { isSubscribed: isSub, missing } = await verifyUserSubscriptionsDetail(userId, { force: true });

          if (isSub) {
            await telegramBot.answerCallbackQuery(query.id, {
              text: '✅ Все подписки подтверждены! Добро пожаловать в Royal X!',
              show_alert: false
            }).catch(() => {});

            const firstName = query.from.first_name || 'друг';
            const user = db.getUser(userId, firstName);
            updateBotMenuButton(chatId);

            if (subPayload && (subPayload.startsWith('chk_') || subPayload.startsWith('ic_'))) {
              await processStartCheckClaim(chatId, userId, firstName, subPayload);
            }

            const { caption, replyMarkup } = getMainMenuContent(user, userId, firstName);
            return sendWelcomeBanner(chatId, caption, replyMarkup);
          } else {
            const missingNames = missing && missing.length > 0
              ? missing.map(m => m.name).join(', ')
              : 'указанные ресурсы';
            return telegramBot.answerCallbackQuery(query.id, {
              text: `❌ Вы ещё не подписались на: ${missingNames}! Пожалуйста, вступите во все ресурсы и повторите проверку.`,
              show_alert: true
            }).catch(() => {});
          }
        }

        // Handle ticket reply button: tkt_reply_<ticketId>
        if (data.startsWith('tkt_reply_')) {
          const ticketId = data.replace('tkt_reply_', '');
          const staffId = String(query.from.id);
          const chatId = String(query.message?.chat?.id || query.from.id);
          const ticket = db.data.tickets?.[ticketId];

          if (!ticket) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '❌ Тикет не найден в базе.',
              show_alert: true
            }).catch(() => {});
          }

          const key = `${chatId}:${staffId}`;
          pendingReplies.set(key, {
            ticketId,
            userId: ticket.userId,
            userName: ticket.userName,
            topic: ticket.topic,
            messageId: query.message?.message_id,
            chatId
          });

          const staffName = query.from.first_name || `@${query.from.username}` || `Сотрудник #${staffId}`;
          return telegramBot.answerCallbackQuery(query.id, {
            text: `✉️ Напишите ответ пользователю ${ticket.userName} следующим сообщением в этом чате.`,
            show_alert: true
          }).catch(() => {});
        }

        // Handle inline check claiming: ic_claim_<token> or chk_claim_<code>
        if (data.startsWith('ic_claim_') || data.startsWith('chk_claim_')) {
          const tgClaimerId = String(query.from.id);
          const claimerName = query.from.first_name || (query.from.username ? `@${query.from.username}` : `Игрок #${tgClaimerId}`);
          const existingClaimer = db.findUserByTelegramId(tgClaimerId) || db.data.users[tgClaimerId];
          const claimerIsNew = !existingClaimer;
          const claimerId = existingClaimer ? String(existingClaimer.id) : tgClaimerId;

          if (!db.data.pendingInlineChecks) db.data.pendingInlineChecks = {};
          let checkCode = null;
          let pendingRef = null;

          if (data.startsWith('ic_claim_')) {
            const token = data.replace('ic_claim_', '');
            pendingRef = db.data.pendingInlineChecks[token];
            if (!pendingRef) {
              return telegramBot.answerCallbackQuery(query.id, {
                text: '❌ Чек не найден или срок его действия истёк.',
                show_alert: true
              }).catch(() => {});
            }

            if (String(pendingRef.creatorId) === claimerId) {
              const existingCheck = pendingRef.checkCode ? db.data.checks?.[pendingRef.checkCode] : null;
              const infoText = existingCheck
                ? `ℹ️ Это ваш чек ${existingCheck.code}. Осталось активаций: ${existingCheck.usesLeft} из ${existingCheck.maxUses}.`
                : `ℹ️ Это ваш чек на $${(pendingRef.amount * pendingRef.maxUses).toFixed(2)}. Другие участники чата могут нажать кнопку, чтобы забрать его!`;
              return telegramBot.answerCallbackQuery(query.id, {
                text: infoText,
                show_alert: true
              }).catch(() => {});
            }
          }

          // Strictly verify mandatory subscriptions before redeeming any check
          const { isSubscribed: claimerSub, missing: claimerMissing } = await verifyUserSubscriptionsDetail(tgClaimerId, { force: true });
          if (!claimerSub) {
            const missingNames = claimerMissing && claimerMissing.length > 0
              ? claimerMissing.map(m => m.name).join(', ')
              : 'все обязательные ресурсы';

            await telegramBot.answerCallbackQuery(query.id, {
              text: `⚠️ Для активации чека необходимо подписаться на: ${missingNames}.\n\nОткройте @${BOT_USERNAME} и подпишитесь на все ресурсы, затем нажмите на чек снова.`,
              show_alert: true
            }).catch(() => {});

            // Best-effort DM with clickable subscription links if user has already started the bot
            const subMarkup = {
              inline_keyboard: [
                [{ text: '📢 Официальный канал', url: CHANNEL_URL }],
                [{ text: '👑 Канал создателя', url: CREATOR_CHANNEL_URL }],
                [{ text: '💬 Чат игроков', url: GAME_CHAT_URL }],
                [{ text: '✅ Проверить подписки', callback_data: 'check_sub_direct' }]
              ]
            };
            const subText =
`⚠️ <b>Обязательные подписки для активации чека:</b>
Чтобы забрать чек, подпишитесь на наши ресурсы:

📢 <b>Официальный канал:</b> @${CHANNEL_USERNAME}
👑 <b>Канал создателя:</b> @${CREATOR_CHANNEL_USERNAME}
💬 <b>Чат игроков:</b> Royal X Chat

<i>После подписки нажмите «Проверить подписки» и повторите активацию чека.</i>`;
            telegramBot.sendMessage(tgClaimerId, subText, {
              parse_mode: 'HTML',
              reply_markup: subMarkup
            }).catch(() => {});

            return;
          }

          if (data.startsWith('ic_claim_')) {
            if (!pendingRef.checkCode) {
              const created = db.createCheck(pendingRef.creatorId, {
                amount: pendingRef.amount,
                maxUses: pendingRef.maxUses,
                description: pendingRef.description
              });
              if (!created.success) {
                if (query.inline_message_id) {
                  telegramBot.editMessageText(`❌ <b>Чек недействителен</b>\n<i>${escapeHtml(created.error)}</i>`, {
                    inline_message_id: query.inline_message_id,
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть Royal X', url: `https://t.me/${BOT_USERNAME}` }]] }
                  }).catch(() => {});
                }
                return telegramBot.answerCallbackQuery(query.id, {
                  text: `❌ ${created.error}`,
                  show_alert: true
                }).catch(() => {});
              }
              pendingRef.checkCode = created.check.code;
              db.save();
              if (created.user) db.syncUserToSupabase(created.user);
            }
            checkCode = pendingRef.checkCode;
          } else {
            checkCode = data.replace('chk_claim_', '').trim().toUpperCase();
          }

          const checkBefore = db.data.checks?.[checkCode];
          if (!checkBefore) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '❌ Чек не найден.',
              show_alert: true
            }).catch(() => {});
          }

          // Ensure claimer exists with their name before redeeming
          const claimerUser = db.getUser(claimerId, claimerName);

          // Auto-referral: if claimer is new and check is referral, link to creator
          if (claimerIsNew && pendingRef?.isReferral && checkBefore?.creatorId) {
            if (claimerUser && !claimerUser.referrerId && String(checkBefore.creatorId) !== claimerId) {
              claimerUser.referrerId = String(checkBefore.creatorId);
              const referrer = db.data.users[String(checkBefore.creatorId)];
              if (referrer) referrer.referralsCount = (referrer.referralsCount || 0) + 1;
              console.log(`[InlineCheck] 🤝 New user ${claimerId} became referral of ${checkBefore.creatorId}`);
            }
          }

          // Get password from pending token if applicable
          const checkPassword = pendingRef?.password || '';
          // If this is a direct chk_claim_ (no pendingRef) and check has password, it can't be redeemed via button
          if (!pendingRef && checkBefore.hasPassword) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '🔒 Этот чек защищён паролем. Активируйте его вручную в приложении Royal X.',
              show_alert: true
            }).catch(() => {});
          }
          const redeemed = db.redeemCheck(claimerId, { code: checkCode, password: checkPassword });

          if (!redeemed.success) {
            if (query.inline_message_id && (!checkBefore.active || checkBefore.usesLeft <= 0)) {
              const totalAmt = (checkBefore.amount * checkBefore.maxUses).toFixed(2);
              telegramBot.editMessageText(
                `✅ <b>Чек Royal X на $${totalAmt} полностью активирован!</b>\n` +
                `👤 Отправитель: <b>${escapeHtml(checkBefore.creatorName || 'Игрок')}</b>` +
                (checkBefore.description ? `\n💬 <i>${escapeHtml(checkBefore.description)}</i>` : ''),
                {
                  inline_message_id: query.inline_message_id,
                  parse_mode: 'HTML',
                  reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть Royal X', url: `https://t.me/${BOT_USERNAME}` }]] }
                }
              ).catch(() => {});
            }
            return telegramBot.answerCallbackQuery(query.id, {
              text: `❌ ${redeemed.error}`,
              show_alert: true
            }).catch(() => {});
          }

          if (redeemed.user) db.syncUserToSupabase(redeemed.user);

          await telegramBot.answerCallbackQuery(query.id, {
            text: `✅ Чек активирован! +$${redeemed.amount.toFixed(2)} зачислено на ваш баланс!`,
            show_alert: true
          }).catch(() => {});

          const updatedCheck = db.data.checks?.[checkCode];
          if (query.inline_message_id && updatedCheck) {
            const totalAmt = (updatedCheck.amount * updatedCheck.maxUses).toFixed(2);
            if (updatedCheck.usesLeft > 0) {
              const cardText =
                `💳 <b>Чек Royal X на $${updatedCheck.amount.toFixed(2)}</b>\n` +
                `👤 От: <b>${escapeHtml(updatedCheck.creatorName || 'Игрок')}</b>\n` +
                (updatedCheck.description ? `💬 <i>${escapeHtml(updatedCheck.description)}</i>\n` : '') +
                `📊 Осталось активаций: <b>${updatedCheck.usesLeft} из ${updatedCheck.maxUses}</b>`;
              const btnCb = pendingRef ? `ic_claim_${data.replace('ic_claim_', '')}` : `chk_claim_${checkCode}`;
              telegramBot.editMessageText(cardText, {
                inline_message_id: query.inline_message_id,
                parse_mode: 'HTML',
                reply_markup: {
                  inline_keyboard: [[{
                    text: `🎁 Забрать $${updatedCheck.amount.toFixed(2)} (${updatedCheck.usesLeft}/${updatedCheck.maxUses})`,
                    callback_data: btnCb
                  }]]
                }
              }).catch(() => {});
            } else {
              const doneText =
                `✅ <b>Чек Royal X на $${totalAmt} активирован!</b>\n` +
                `👤 От: <b>${escapeHtml(updatedCheck.creatorName || 'Игрок')}</b>\n` +
                `🏆 Забрал: <b>${escapeHtml(claimerName)}</b>` +
                (updatedCheck.description ? `\n💬 <i>${escapeHtml(updatedCheck.description)}</i>` : '');
              telegramBot.editMessageText(doneText, {
                inline_message_id: query.inline_message_id,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть Royal X', url: `https://t.me/${BOT_USERNAME}` }]] }
              }).catch(() => {});
            }
          }

          if (updatedCheck?.creatorId && String(updatedCheck.creatorId) !== claimerId) {
            telegramBot.sendMessage(
              updatedCheck.creatorId,
              `🎁 Ваш чек <code>${checkCode}</code> на <b>$${redeemed.amount.toFixed(2)}</b> активировал <b>${escapeHtml(claimerName)}</b>!`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }
          return;
        }

        const adminId = String(query.from.id);
        const chatId = String(query.message?.chat?.id || '');

        // Handle proof approvals/rejections: p_appr_ / p_rejc_
        if (data.startsWith('p_appr_') || data.startsWith('p_rejc_')) {
          const isGroupTarget = db.data.settings?.adminGroupId && chatId === String(db.data.settings.adminGroupId);
          if (!db.isAdmin(adminId) && !isGroupTarget) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '❌ У вас нет прав администратора!',
              show_alert: true
            });
          }

          const isApprove = data.startsWith('p_appr_');
          const proofId = data.replace('p_appr_', '').replace('p_rejc_', '');
          const adminName = query.from.username ? `@${query.from.username}` : (query.from.first_name || adminId);

          const proof = (db.data.proofs || []).find(p => p.id === proofId);
          if (!proof) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '❌ Пруф не найден в базе данных!',
              show_alert: true
            });
          }
          if (proof.status !== 'pending') {
            return telegramBot.answerCallbackQuery(query.id, {
              text: `ℹ️ Этот пруф уже обработан со статусом: ${proof.status}`,
              show_alert: true
            });
          }

          const newStatus = isApprove ? 'approved' : 'rejected';
          db.updateProofStatus(proofId, newStatus, adminName);

          const safeProofId = escapeHtml(proof.id);
          const safeUser = escapeHtml(proof.username ? `@${proof.username}` : (proof.firstName || proof.userId));
          const safeUid = escapeHtml(proof.userId);
          const safeCaption = escapeHtml(proof.caption || 'Не указано');
          const safeAdmin = escapeHtml(adminName);

          const updatedCaption = isApprove
            ? `✅ <b>ПРУФ #${safeProofId} ОДОБРЕН</b>\n\n👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)\n📝 <b>Описание:</b> <i>${safeCaption}</i>\n👨‍💻 <b>Одобрил:</b> ${safeAdmin}`
            : `❌ <b>ПРУФ #${safeProofId} ОТКЛОНЕН</b>\n\n👤 <b>Игрок:</b> ${safeUser} (ID: <code>${safeUid}</code>)\n📝 <b>Описание:</b> <i>${safeCaption}</i>\n👨‍💻 <b>Отклонил:</b> ${safeAdmin}`;

          if (Array.isArray(proof.messageRefs)) {
            for (const ref of proof.messageRefs) {
              try {
                await telegramBot.editMessageCaption(updatedCaption, {
                  chat_id: ref.chatId,
                  message_id: ref.messageId,
                  parse_mode: 'HTML'
                }).catch(async () => {
                  await telegramBot.editMessageText(updatedCaption, {
                    chat_id: ref.chatId,
                    message_id: ref.messageId,
                    parse_mode: 'HTML'
                  }).catch(() => {});
                });
              } catch (e) {}
            }
          }

          if (proof.userId) {
            const userNotification = isApprove
              ? `🎉 <b>Ваш пруф #${safeProofId} одобрен!</b>\n\n📝 <b>Действие:</b> <i>${safeCaption}</i>\n✅ Администратор подтвердил выполнение. Спасибо за активность в Royal X! 👑`
              : `❌ <b>Ваш пруф #${safeProofId} отклонен</b>\n\n📝 <b>Действие:</b> <i>${safeCaption}</i>\nПредоставленный отчёт не прошёл проверку. Если это ошибка, обратитесь в поддержку через WebApp.`;

            telegramBot.sendMessage(proof.userId, userNotification, { parse_mode: 'HTML' }).catch(err => {
              console.warn('[Proof] User status notification error:', err.message);
            });
          }

          return telegramBot.answerCallbackQuery(query.id, {
            text: isApprove ? '✅ Пруф успешно одобрен!' : '❌ Пруф отклонен!',
            show_alert: false
          });
        }

        // Handle Telegram Gift deposit approvals/rejections: g_appr_ / g_rejc_
        if (data.startsWith('g_appr_') || data.startsWith('g_rejc_')) {
          const isGroupTarget = db.data.settings?.adminGroupId && chatId === String(db.data.settings.adminGroupId);
          if (!db.isAdmin(adminId) && !isGroupTarget) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '❌ У вас нет прав администратора!',
              show_alert: true
            });
          }

          const isApprove = data.startsWith('g_appr_');
          const rawRest = data.replace('g_appr_', '').replace('g_rejc_', '');
          let giftId = rawRest;
          let overrideAmount = null;
          if (isApprove && rawRest.includes('_')) {
            const lastUnderscore = rawRest.lastIndexOf('_');
            const maybeAmt = parseFloat(rawRest.slice(lastUnderscore + 1));
            if (!isNaN(maybeAmt) && maybeAmt > 0) {
              giftId = rawRest.slice(0, lastUnderscore);
              overrideAmount = maybeAmt;
            }
          }
          const gift = db.data.giftDeposits?.[giftId];
          if (!gift) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: '❌ Заявка не найдена.',
              show_alert: true
            });
          }
          if (gift.status !== 'pending') {
            return telegramBot.answerCallbackQuery(query.id, {
              text: `ℹ️ Заявка уже обработана (${gift.status === 'approved' ? 'одобрена' : 'отклонена'}).`,
              show_alert: true
            });
          }

          if (overrideAmount !== null) {
            gift.amount = parseFloat(overrideAmount.toFixed(2));
          }

          const adminName = query.from.username ? `@${query.from.username}` : (query.from.first_name || adminId);
          gift.status = isApprove ? 'approved' : 'rejected';
          gift.processedBy = adminName;
          gift.processedAt = new Date().toISOString();

          if (isApprove) {
            const updatedUser = db.recordDeposit(gift.userId, {
              amount: gift.amount,
              method: 'gifts',
              invoiceId: gift.id
            });
            db.syncUserToSupabase(updatedUser).catch(() => {});
            telegramBot.sendMessage(
              gift.userId,
              `✅ <b>Пополнение подарком одобрено!</b>\n\n🎁 Заявка: <code>${escapeHtml(gift.id)}</code>\n💰 Зачислено: <b>+$${gift.amount.toFixed(2)} USDT</b>\n💳 Баланс: <b>$${updatedUser.balance.toFixed(2)} USDT</b>`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          } else {
            db.save();
            telegramBot.sendMessage(
              gift.userId,
              `❌ <b>Заявка на пополнение подарком отклонена</b>\n\n🎁 Заявка: <code>${escapeHtml(gift.id)}</code>\n🔗 Подарок: ${escapeHtml(gift.giftInfo)}\n\nЕсли это ошибка, обратитесь в поддержку.`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }

          const statusText = isApprove
            ? `✅ <b>ОДОБРЕНО</b> (${escapeHtml(adminName)})`
            : `❌ <b>ОТКЛОНЕНО</b> (${escapeHtml(adminName)})`;
          if (query.message?.chat?.id && query.message?.message_id) {
            telegramBot.editMessageText(
              `🎁 <b>Заявка на пополнение подарком #${escapeHtml(gift.id)}</b>\n\n` +
              `👤 <b>Игрок:</b> ${escapeHtml(gift.userName)} (ID: <code>${escapeHtml(gift.userId)}</code>)\n` +
              `💰 <b>Сумма:</b> <b>$${gift.amount.toFixed(2)} USDT</b>\n` +
              `🔗 <b>Подарок:</b> ${escapeHtml(gift.giftInfo)}\n\n` +
              statusText,
              {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML'
              }
            ).catch(() => {});
          }

          return telegramBot.answerCallbackQuery(query.id, {
            text: isApprove ? `✅ Пополнение +$${gift.amount.toFixed(2)} зачислено!` : '❌ Заявка отклонена!',
            show_alert: false
          });
        }

        if (!data.startsWith('w_appr_') && !data.startsWith('w_rejc_')) {
          return telegramBot.answerCallbackQuery(query.id).catch(() => {});
        }

        const isGroupTarget = db.data.settings?.adminGroupId && chatId === String(db.data.settings.adminGroupId);
        if (!db.isAdmin(adminId) && !isGroupTarget) {
          return telegramBot.answerCallbackQuery(query.id, {
            text: '❌ У вас нет прав администратора!',
            show_alert: true
          });
        }

        const isApprove = data.startsWith('w_appr_');
        const withdrawalId = data.replace('w_appr_', '').replace('w_rejc_', '');
        const adminName = query.from.username ? `@${query.from.username}` : (query.from.first_name || adminId);

        if (isApprove) {
          const res = await approveWithdrawal(withdrawalId, adminName);
          if (!res.success) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: `❌ ${res.error}`,
              show_alert: true
            });
          }
          return telegramBot.answerCallbackQuery(query.id, {
            text: res.checkUrl ? '✅ Чек успешно создан и отправлен игроку в бота!' : '✅ Вывод успешно одобрен!',
            show_alert: false
          });
        } else {
          const res = await rejectWithdrawal(withdrawalId, adminName);
          if (!res.success) {
            return telegramBot.answerCallbackQuery(query.id, {
              text: `❌ ${res.error}`,
              show_alert: true
            });
          }
          return telegramBot.answerCallbackQuery(query.id, {
            text: `❌ Заявка отклонена, $${res.item.amount.toFixed(2)} USDT возвращены игроку на баланс!`,
            show_alert: true
          });
        }
      } catch (err) {
        console.error('[CallbackQuery] Error:', err.message);
      }
    });

    // ==========================================
    // INLINE MODE: CHECKS (@rxcasbot <amount>)
    // ==========================================
    telegramBot.on('inline_query', async (query) => {
      try {
        const tgUserId = String(query.from.id);
        const firstName = query.from.first_name || (query.from.username ? `@${query.from.username}` : 'Игрок');
        const user = db.findUserByTelegramId(tgUserId) || db.getUser(tgUserId, firstName);
        const userId = String(user.id);
        const balance = Number(user.balance || 0);
        const rawQ = (query.query || '').trim();
        console.log(`[InlineQuery] tgId=${tgUserId} (@${query.from.username || ''}) -> user=${userId} bal=$${balance.toFixed(2)} q="${rawQ}"`);

        if (!db.data.pendingInlineChecks) db.data.pendingInlineChecks = {};

        // Clean up stale pending tokens: unclaimed > 2h, or fully-used/old > 24h
        const nowMs = Date.now();
        let cleaned = false;
        for (const [k, v] of Object.entries(db.data.pendingInlineChecks)) {
          const ageMs = nowMs - (v.createdAt || 0);
          if (!v.checkCode && ageMs > 2 * 60 * 60 * 1000) {
            delete db.data.pendingInlineChecks[k];
            cleaned = true;
          } else if (v.checkCode && ageMs > 24 * 60 * 60 * 1000) {
            delete db.data.pendingInlineChecks[k];
            cleaned = true;
          }
        }

        // ---- Query parser ----
        // Format: <amount> [uses] [description] [pass:<password>]
        // Examples:
        //   "5"                   → $5, 1 use
        //   "5 3"                 → $5×3
        //   "5 3 Birthday gift"   → $5×3 with description
        //   "5 1 Gift pass:secret"→ $5, password "secret"
        //   "5 pass:abc"          → $5, password "abc"
        const parseQuery = (q) => {
          let str = q.trim();
          let password = '';
          const passMatch = str.match(/(?:^|\s)pass:(\S+)/i);
          if (passMatch) {
            password = passMatch[1];
            str = str.replace(passMatch[0], ' ').trim();
          }
          const tokens = str.split(/\s+/);
          const rawAmount = tokens[0] || '';
          const perUse = parseFloat(rawAmount.replace(',', '.'));
          let uses = 1;
          let description = '';
          if (tokens.length > 1) {
            const second = parseInt(tokens[1], 10);
            if (!isNaN(second) && second >= 1 && second <= 10000) {
              uses = second;
              description = tokens.slice(2).join(' ').trim();
            } else {
              description = tokens.slice(1).join(' ').trim();
            }
          }
          return { perUse, uses, description: description.slice(0, 120), password };
        };

        // ---- Article builder ----
        const makeCheckArticle = ({ perUse, uses, description = '', password = '' }) => {
          const totalCost = parseFloat((perUse * uses).toFixed(2));
          const token = crypto.randomBytes(4).toString('hex');
          db.data.pendingInlineChecks[token] = {
            creatorId: userId,
            creatorName: user.name || firstName,
            amount: perUse,
            maxUses: uses,
            description: String(description || '').trim().slice(0, 120),
            password: String(password || '').trim(),
            isReferral: true,  // всегда реферальный
            createdAt: nowMs,
            checkCode: null
          };

          const hasPass = Boolean(password);
          const totalStr = uses > 1 ? `$${totalCost.toFixed(2)} (${uses}×$${perUse.toFixed(2)})` : `$${perUse.toFixed(2)}`;
          const title = `💳 Чек ${totalStr}` +
            (hasPass ? ' 🔒' : '') +
            (description ? ` — ${description}` : '');
          const descLine = [
            `Баланс: $${balance.toFixed(2)}`,
            hasPass ? 'с паролем' : '',
            'Нажмите для отправки'
          ].filter(Boolean).join(' • ');

          const cardText =
            `💳 <b>Чек Royal X на $${perUse.toFixed(2)}</b>\n` +
            `👤 От: <b>${escapeHtml(user.name || firstName)}</b>\n` +
            (description ? `💬 <i>${escapeHtml(description)}</i>\n` : '') +
            (hasPass ? `🔒 <i>Защищён паролем</i>\n` : '') +
            `📊 Осталось активаций: <b>${uses} из ${uses}</b>`;

          const btnText = uses > 1
            ? `🎁 Забрать $${perUse.toFixed(2)} (${uses}/${uses})`
            : `🎁 Забрать $${perUse.toFixed(2)}`;

          return {
            type: 'article',
            id: `ic_${token}`,
            title,
            description: descLine,
            input_message_content: { message_text: cardText, parse_mode: 'HTML' },
            reply_markup: {
              inline_keyboard: [[{ text: btnText, url: `https://t.me/${BOT_USERNAME}?start=ic_${token}` }]]
            }
          };
        };

        const results = [];

        // ── Case 1: Existing check code CHK-… ──
        if (/^CHK-[A-Z0-9]+$/i.test(rawQ)) {
          const code = rawQ.toUpperCase();
          const existing = db.data.checks?.[code];
          if (existing && existing.active && existing.usesLeft > 0 && String(existing.creatorId) === userId) {
            const cardText =
              `💳 <b>Чек Royal X на $${existing.amount.toFixed(2)}</b>\n` +
              `👤 От: <b>${escapeHtml(existing.creatorName || firstName)}</b>\n` +
              (existing.description ? `💬 <i>${escapeHtml(existing.description)}</i>\n` : '') +
              (existing.hasPassword ? `🔒 <i>Защищён паролем</i>\n` : '') +
              `📊 Осталось активаций: <b>${existing.usesLeft} из ${existing.maxUses}</b>`;
            const btnText = existing.maxUses > 1
              ? `🎁 Забрать $${existing.amount.toFixed(2)} (${existing.usesLeft}/${existing.maxUses})`
              : `🎁 Забрать $${existing.amount.toFixed(2)}`;
            results.push({
              type: 'article',
              id: `chk_${code}`,
              title: `📤 Отправить чек ${code} ($${existing.amount.toFixed(2)})` + (existing.hasPassword ? ' 🔒' : ''),
              description: `Осталось: ${existing.usesLeft}/${existing.maxUses}`,
              input_message_content: { message_text: cardText, parse_mode: 'HTML' },
              reply_markup: { inline_keyboard: [[{ text: btnText, url: `https://t.me/${BOT_USERNAME}?start=chk_${code}` }]] }
            });
          }
        }

        // ── Case 2: Empty query → presets ──
        if (results.length === 0 && rawQ === '') {
          const presets = [1, 5, 10, 25, 50].filter(v => balance >= v);
          if (presets.length === 0 && balance >= 0.01) presets.push(parseFloat(balance.toFixed(2)));

          if (presets.length === 0) {
            results.push({
              type: 'article',
              id: 'ic_no_balance',
              title: `💳 Создать чек • Баланс: $${balance.toFixed(2)}`,
              description: 'Недостаточно средств.',
              input_message_content: {
                message_text: `🎰 <b>Royal X</b> — пополните баланс, чтобы создавать чеки!`,
                parse_mode: 'HTML'
              },
              reply_markup: { inline_keyboard: [[{ text: '💰 Пополнить в Royal X', url: `https://t.me/${BOT_USERNAME}` }]] }
            });
          } else {
            for (const amt of presets) {
              results.push(makeCheckArticle({ perUse: amt, uses: 1 }));
            }
            // Format hint card
            results.push({
              type: 'article',
              id: 'ic_hint',
              title: `✏️ Своя сумма / параметры...`,
              description: `Формат: сумма [кол-во] [описание] [pass:пароль] • Баланс: $${balance.toFixed(2)}`,
              input_message_content: {
                message_text:
                  `📋 <b>Формат создания чека:</b>\n\n` +
                  `<code>@${BOT_USERNAME} 5</code> — чек $5\n` +
                  `<code>@${BOT_USERNAME} 5 3</code> — чек $5 × 3 активации\n` +
                  `<code>@${BOT_USERNAME} 5 3 Подарок</code> — с описанием\n` +
                  `<code>@${BOT_USERNAME} 5 1 Имя pass:secret</code> — с паролем\n\n` +
                  `<i>Получатель чека станет вашим рефералом автоматически 🤝</i>`,
                parse_mode: 'HTML'
              }
            });
          }
        }

        // ── Case 3: Custom query ──
        if (results.length === 0 && rawQ !== '') {
          const { perUse, uses, description, password } = parseQuery(rawQ);

          if (!Number.isFinite(perUse) || perUse < 0.01) {
            results.push({
              type: 'article',
              id: 'ic_min_err',
              title: '❌ Минимальная сумма — $0.01',
              description: `Баланс: $${balance.toFixed(2)} • Формат: @${BOT_USERNAME} 5 [кол-во] [описание] [pass:пароль]`,
              input_message_content: { message_text: `❌ Минимальная сумма чека — $0.01.`, parse_mode: 'HTML' }
            });
          } else {
            const totalCost = parseFloat((perUse * uses).toFixed(2));
            if (balance < totalCost) {
              results.push({
                type: 'article',
                id: 'ic_low_balance',
                title: `❌ Не хватает средств (нужно $${totalCost.toFixed(2)}, баланс $${balance.toFixed(2)})`,
                description: `Пополните баланс в боте`,
                input_message_content: {
                  message_text: `🎰 <b>Royal X</b> — пополните баланс, чтобы создавать чеки!`, parse_mode: 'HTML'
                },
                reply_markup: { inline_keyboard: [[{ text: '💰 Пополнить', url: `https://t.me/${BOT_USERNAME}?start=checks` }]] }
              });
            } else {
              results.push(makeCheckArticle({ perUse, uses, description, password }));
            }
          }
        }

        if (cleaned) db.save();
        // Save newly created pending tokens
        const hasNew = results.some(r => {
          if (!r.id.startsWith('ic_')) return false;
          const tok = r.id.replace('ic_', '');
          return db.data.pendingInlineChecks[tok] && !db.data.pendingInlineChecks[tok].checkCode;
        });
        if (hasNew) db.save();

        await telegramBot.answerInlineQuery(query.id, results, {
          cache_time: 0,
          is_personal: true,
          switch_pm_text: '💳 Создать чек в приложении',
          switch_pm_parameter: 'checks'
        });
      } catch (err) {
        console.error('[InlineQuery] Error:', err.message);
      }
    });

    telegramBot.on('chosen_inline_result', async (chosen) => {
      try {
        const resultId = chosen.result_id || '';
        if (!resultId.startsWith('ic_')) return;
        const token = resultId.replace('ic_', '');
        const pending = db.data.pendingInlineChecks?.[token];
        if (!pending || pending.checkCode) return;

        const created = db.createCheck(pending.creatorId, {
          amount: pending.amount,
          maxUses: pending.maxUses,
          description: pending.description,
          password: pending.password || ''
        });

        if (created.success) {
          pending.checkCode = created.check.code;
          db.save();
          if (created.user) db.syncUserToSupabase(created.user);
        } else if (chosen.inline_message_id) {
          telegramBot.editMessageText(`❌ <b>Чек недействителен</b>\n<i>${escapeHtml(created.error)}</i>`, {
            inline_message_id: chosen.inline_message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть Royal X', url: `https://t.me/${BOT_USERNAME}` }]] }
          }).catch(() => {});
        }
      } catch (err) {
        console.error('[ChosenInlineResult] Error:', err.message);
      }
    });

    telegramBot.on('polling_error', (error) => {
      // Polling error handler
    });

    // ==========================================
    // TELEGRAM GIFTS AUTO-DETECTION (REGULAR & NFT)
    // ==========================================
    async function handleIncomingGiftMessage(msg) {
      if (!msg || (!msg.gift && !msg.unique_gift)) return false;
      try {
        const senderId = String(msg.from?.id || '');
        if (!senderId || msg.from?.is_bot) return true;

        const connId = msg.business_connection_id || null;
        const connInfo = connId ? db.data.businessConnections?.[connId] : null;
        // Ignore outgoing gifts sent by the business owner themselves
        if (connInfo && String(connInfo.userId) === senderId) return true;

        const senderName = msg.from?.first_name || (msg.from?.username ? `@${msg.from.username}` : `Игрок #${senderId}`);
        if (!db.data.processedGifts) db.data.processedGifts = {};

        // 1. Regular Gift -> auto-convert to Stars (if Business) & credit balance
        if (msg.gift) {
          const g = msg.gift;
          const giftKey = g.owned_gift_id || `reg_${msg.chat?.id}_${msg.message_id}`;
          if (db.data.processedGifts[giftKey]) return true;

          let starsEarned = Number(g.convert_star_count || 0);
          let converted = false;

          if (connId && g.owned_gift_id && g.convert_star_count && BOT_TOKEN) {
            try {
              const convRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/convertGiftToStars`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  business_connection_id: connId,
                  owned_gift_id: g.owned_gift_id
                })
              });
              const convData = await convRes.json();
              if (convRes.ok && convData.ok) {
                converted = true;
              } else {
                console.warn('[GiftAuto] convertGiftToStars note:', convData.description || convData);
              }
            } catch (convErr) {
              console.warn('[GiftAuto] convertGiftToStars error:', convErr.message);
            }
          }

          if (!starsEarned && g.gift?.star_count) {
            starsEarned = Math.max(1, Math.round(Number(g.gift.star_count) * 0.85));
          }
          if (!starsEarned || starsEarned <= 0) return true;

          const usdAmount = parseFloat((starsEarned / STARS_PER_USD).toFixed(2));
          if (usdAmount < 0.01) return true;

          db.data.processedGifts[giftKey] = {
            type: 'regular',
            userId: senderId,
            starsEarned,
            usdAmount,
            converted,
            at: new Date().toISOString()
          };

          db.getUser(senderId, senderName);
          const updatedUser = db.recordDeposit(senderId, {
            amount: usdAmount,
            method: 'gifts',
            invoiceId: `GIFT-${giftKey.slice(0, 16)}`
          });
          db.syncUserToSupabase(updatedUser).catch(() => {});

          console.log(`[GiftAuto] 🎁 Regular gift from ${senderId}: ${starsEarned} ⭐ -> +$${usdAmount.toFixed(2)} (converted=${converted})`);

          telegramBot.sendMessage(
            senderId,
            `🎁 <b>Подарок получен и автоматически зачислен!</b>\n\n⭐ Эквивалент: <b>${starsEarned} звёзд</b>\n💰 На баланс зачислено: <b>+$${usdAmount.toFixed(2)} USDT</b>\n💳 Текущий баланс: <b>$${updatedUser.balance.toFixed(2)} USDT</b>`,
            { parse_mode: 'HTML' }
          ).catch(() => {});
          return true;
        }

        // 2. Unique (NFT) Gift -> auto-estimate by floor/resale or send to admin with quick buttons
        if (msg.unique_gift) {
          const ug = msg.unique_gift;
          const giftObj = ug.gift || {};
          const giftSlug = giftObj.name || '';
          const giftKey = ug.owned_gift_id || giftSlug || `nft_${msg.chat?.id}_${msg.message_id}`;
          if (db.data.processedGifts[giftKey]) return true;

          const giftTitle = giftObj.base_name
            ? `${giftObj.base_name}${giftObj.number ? ` #${giftObj.number}` : ''}`
            : (giftSlug || 'NFT Подарок');
          const giftUrl = giftSlug ? `https://t.me/nft/${giftSlug}` : giftTitle;

          // Try automatic valuation:
          // 1) Admin-configured floor prices by collection name (db.data.settings.giftFloorPrices)
          // 2) last_resale_amount (TON or XTR) from Telegram Bot API
          let estimatedUsd = 0;
          const floorMap = db.data.settings?.giftFloorPrices || {};
          if (giftObj.base_name && floorMap[giftObj.base_name] > 0) {
            estimatedUsd = parseFloat((Number(floorMap[giftObj.base_name]) * GIFT_AUTO_DISCOUNT).toFixed(2));
          } else if (ug.last_resale_amount && ug.last_resale_currency) {
            if (ug.last_resale_currency === 'TON') {
              const tonPrice = await getLiveTonPrice().catch(() => 1.46);
              const tonVal = Number(ug.last_resale_amount) / 1e9;
              estimatedUsd = parseFloat((tonVal * tonPrice * GIFT_AUTO_DISCOUNT).toFixed(2));
            } else if (ug.last_resale_currency === 'XTR') {
              estimatedUsd = parseFloat(((Number(ug.last_resale_amount) / STARS_PER_USD) * GIFT_AUTO_DISCOUNT).toFixed(2));
            }
          }

          db.data.processedGifts[giftKey] = {
            type: 'unique',
            userId: senderId,
            giftSlug,
            giftTitle,
            estimatedUsd,
            at: new Date().toISOString()
          };

          db.getUser(senderId, senderName);

          if (estimatedUsd >= 1.0) {
            const updatedUser = db.recordDeposit(senderId, {
              amount: estimatedUsd,
              method: 'gifts',
              invoiceId: `NFT-${giftSlug || giftKey.slice(0, 12)}`
            });
            db.syncUserToSupabase(updatedUser).catch(() => {});

            console.log(`[GiftAuto] 💎 NFT gift "${giftTitle}" from ${senderId} auto-credited +$${estimatedUsd.toFixed(2)}`);

            telegramBot.sendMessage(
              senderId,
              `💎 <b>Коллекционный подарок «${escapeHtml(giftTitle)}» принят автоматически!</b>\n\n💰 На баланс зачислено: <b>+$${estimatedUsd.toFixed(2)} USDT</b>\n💳 Текущий баланс: <b>$${updatedUser.balance.toFixed(2)} USDT</b>`,
              { parse_mode: 'HTML' }
            ).catch(() => {});

            const targetGroup = db.data.settings?.adminGroupId;
            const infoText = `💎 <b>Авто-депозит NFT-подарком</b>\n👤 ${escapeHtml(senderName)} (ID: <code>${escapeHtml(senderId)}</code>)\n🎁 ${escapeHtml(giftTitle)}\n🔗 ${escapeHtml(giftUrl)}\n💰 Зачислено автоматически: <b>+$${estimatedUsd.toFixed(2)} USDT</b>`;
            if (targetGroup) {
              telegramBot.sendMessage(targetGroup, infoText, { parse_mode: 'HTML' }).catch(() => {});
            }
            return true;
          }

          // No automatic price available -> create pending giftDeposit and notify admins with quick-approve buttons
          const giftId = `GIFT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
          if (!db.data.giftDeposits) db.data.giftDeposits = {};
          db.data.giftDeposits[giftId] = {
            id: giftId,
            userId: senderId,
            userName: senderName,
            amount: 5.00,
            giftInfo: `${giftTitle} (${giftUrl})`,
            status: 'pending',
            autoDetected: true,
            createdAt: new Date().toISOString()
          };
          db.save();

          telegramBot.sendMessage(
            senderId,
            `🎁 <b>Коллекционный подарок «${escapeHtml(giftTitle)}» получен!</b>\n\nЗаявка <code>${giftId}</code> автоматически отправлена администратору на оценку. Баланс пополнится сразу после подтверждения.`,
            { parse_mode: 'HTML' }
          ).catch(() => {});

          const admText =
`🎁 <b>Автодетект NFT-подарка #${escapeHtml(giftId)}</b>

👤 <b>Игрок:</b> ${escapeHtml(senderName)} (ID: <code>${escapeHtml(senderId)}</code>)
💎 <b>Подарок:</b> ${escapeHtml(giftTitle)}
🔗 <b>Ссылка:</b> ${escapeHtml(giftUrl)}

<i>Выберите сумму зачисления или отклоните заявку:</i>`;
          const admMarkup = {
            inline_keyboard: [
              [
                { text: '✅ +$5', callback_data: `g_appr_${giftId}_5` },
                { text: '✅ +$15', callback_data: `g_appr_${giftId}_15` },
                { text: '✅ +$50', callback_data: `g_appr_${giftId}_50` },
                { text: '✅ +$100', callback_data: `g_appr_${giftId}_100` }
              ],
              [{ text: '❌ Отказать', callback_data: `g_rejc_${giftId}` }]
            ]
          };
          const targetGroup = db.data.settings?.adminGroupId;
          if (targetGroup) {
            telegramBot.sendMessage(targetGroup, admText, { parse_mode: 'HTML', reply_markup: admMarkup }).catch(() => {});
          } else {
            const admins = db.data.admins || DEFAULT_ADMINS;
            for (const aId of admins) {
              telegramBot.sendMessage(aId, admText, { parse_mode: 'HTML', reply_markup: admMarkup }).catch(() => {});
            }
          }
          return true;
        }
      } catch (err) {
        console.error('[GiftAuto] Error handling incoming gift:', err.message);
      }
      return false;
    }

    telegramBot.on('business_connection', (conn) => {
      try {
        if (!conn || !conn.id) return;
        if (!db.data.businessConnections) db.data.businessConnections = {};
        if (conn.is_enabled === false) {
          delete db.data.businessConnections[conn.id];
        } else {
          db.data.businessConnections[conn.id] = {
            id: conn.id,
            userId: String(conn.user?.id || ''),
            rights: conn.rights || null,
            updatedAt: new Date().toISOString()
          };
        }
        db.save();
        console.log(`[Business] 🔗 Connection ${conn.id} (${conn.is_enabled ? 'enabled' : 'disabled'}) for user ${conn.user?.id}`);
      } catch (e) {}
    });

    telegramBot.on('business_message', async (msg) => {
      await handleIncomingGiftMessage(msg);
    });

    // ==========================================
    // TELEGRAM STARS PAYMENTS (XTR)
    // ==========================================
    telegramBot.on('pre_checkout_query', async (query) => {
      try {
        let valid = true;
        if (query.currency === 'XTR' && query.invoice_payload) {
          const parsed = JSON.parse(query.invoice_payload);
          const inv = db.data.invoices?.[parsed.invoiceId];
          if (inv && inv.status === 'paid') valid = false;
        }
        await telegramBot.answerPreCheckoutQuery(query.id, valid, valid ? undefined : {
          error_message: 'Этот счёт уже оплачен.'
        });
      } catch (err) {
        console.error('[Stars] pre_checkout_query error:', err.message);
        telegramBot.answerPreCheckoutQuery(query.id, true).catch(() => {});
      }
    });

    // ==========================================
    // TICKET REPLY INTERCEPTOR
    // ==========================================
    telegramBot.on('message', async (msg) => {
      try {
        // Handle incoming Telegram Gifts (regular or NFT)
        if (msg.gift || msg.unique_gift) {
          await handleIncomingGiftMessage(msg);
          return;
        }

        // Handle successful Telegram Stars payment (XTR)
        if (msg.successful_payment && msg.successful_payment.currency === 'XTR') {
          try {
            const sp = msg.successful_payment;
            const parsed = JSON.parse(sp.invoice_payload || '{}');
            const invoiceId = parsed.invoiceId;
            const userId = String(parsed.userId || msg.from?.id || '');
            const inv = invoiceId ? db.data.invoices?.[invoiceId] : null;

            if (inv && inv.status === 'paid') {
              console.log(`[Stars] Duplicate successful_payment ignored for ${invoiceId}`);
              return;
            }

            const usdAmount = parseFloat(inv?.amount || parsed.usdAmount || (sp.total_amount / STARS_PER_USD) || 0);
            if (userId && usdAmount > 0) {
              if (inv) {
                inv.status = 'paid';
                inv.paidAt = Date.now();
                inv.telegramPaymentChargeId = sp.telegram_payment_charge_id;
              }
              const updatedUser = db.recordDeposit(userId, {
                amount: parseFloat(usdAmount.toFixed(2)),
                method: 'stars',
                invoiceId: invoiceId || `STR-${Date.now()}`
              });
              db.syncUserToSupabase(updatedUser).catch(() => {});
              console.log(`[Stars] ⭐ Payment confirmed! ${sp.total_amount} XTR -> +$${usdAmount.toFixed(2)} for user ${userId}`);
              telegramBot.sendMessage(
                msg.chat.id,
                `✅ <b>Пополнение через Telegram Stars успешно зачислено!</b>\n\n⭐ Оплачено: <b>${sp.total_amount} звёзд</b>\n💰 Зачислено: <b>+$${usdAmount.toFixed(2)} USDT</b>\n💳 Текущий баланс: <b>$${updatedUser.balance.toFixed(2)} USDT</b>`,
                { parse_mode: 'HTML' }
              ).catch(() => {});
            }
          } catch (spErr) {
            console.error('[Stars] successful_payment handling error:', spErr.message);
          }
          return;
        }

        // Only handle text/photo/document messages that aren't commands
        const staffId = String(msg.from?.id || '');
        const chatId = String(msg.chat?.id || '');
        if (!staffId || !chatId) return;

        // Handle password entry for password-protected check link in private chat
        if (msg.chat?.type === 'private' && msg.text && !msg.text.startsWith('/')) {
          const pendingPass = pendingCheckPasswords.get(staffId);
          if (pendingPass) {
            if (Date.now() > pendingPass.expiresAt) {
              pendingCheckPasswords.delete(staffId);
            } else {
              const { isSubscribed } = await verifyUserSubscriptionsDetail(staffId, { force: true });
              if (!isSubscribed) {
                pendingCheckPasswords.delete(staffId);
                return telegramBot.sendMessage(chatId, '⚠️ Сначала подпишитесь на все обязательные каналы и чат через /start.').catch(() => {});
              }
              const enteredPassword = msg.text.trim();
              const redeemed = db.redeemCheck(staffId, { code: pendingPass.code, password: enteredPassword });
              if (!redeemed.success) {
                if (redeemed.needPassword) {
                  return telegramBot.sendMessage(chatId, '❌ Неверный пароль. Попробуйте ещё раз или нажмите /start для отмены.').catch(() => {});
                }
                pendingCheckPasswords.delete(staffId);
                return telegramBot.sendMessage(chatId, `❌ ${escapeHtml(redeemed.error)}`, { parse_mode: 'HTML' }).catch(() => {});
              }
              pendingCheckPasswords.delete(staffId);
              if (redeemed.user) db.syncUserToSupabase(redeemed.user);
              const checkObj = db.data.checks?.[pendingPass.code];
              await telegramBot.sendMessage(
                chatId,
                `✅ <b>Чек <code>${escapeHtml(pendingPass.code)}</code> активирован!</b>\n💰 На ваш баланс зачислено: <b>+$${redeemed.amount.toFixed(2)}</b>`,
                { parse_mode: 'HTML' }
              ).catch(() => {});
              const claimerName = msg.from.first_name || (msg.from.username ? `@${msg.from.username}` : 'Игрок');
              if (checkObj?.creatorId && String(checkObj.creatorId) !== staffId) {
                telegramBot.sendMessage(
                  checkObj.creatorId,
                  `🎁 Ваш чек <code>${pendingPass.code}</code> на <b>$${redeemed.amount.toFixed(2)}</b> активировал <b>${escapeHtml(claimerName)}</b>!`,
                  { parse_mode: 'HTML' }
                ).catch(() => {});
              }
              return;
            }
          }
        }

        const key = `${chatId}:${staffId}`;
        const pending = pendingReplies.get(key);
        if (!pending) return; // No pending reply for this person in this chat

        pendingReplies.delete(key);

        const { ticketId, userId, userName, topic } = pending;
        const staffName = msg.from.first_name || (msg.from.username ? `@${msg.from.username}` : `Сотрудник #${staffId}`);

        const replyHeader = `💬 <b>Ответ от поддержки Royal X</b>\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `🎫 Тикет: <code>${ticketId}</code>\n` +
          `📂 Тема: <b>${escapeHtml(topic)}</b>\n` +
          `👤 Сотрудник: <b>${escapeHtml(staffName)}</b>\n` +
          `━━━━━━━━━━━━━━━━━━`;

        // Try sending to the user's private chat (Telegram DM)
        const targetChatId = userId.startsWith('u_') ? null : userId;
        if (!targetChatId) {
          // Web-registered user without Telegram ID — notify staff
          await telegramBot.sendMessage(chatId,
            `⚠️ Пользователь <b>${escapeHtml(userName)}</b> (ID: <code>${escapeHtml(userId)}</code>) зарегистрирован через веб-форму — Telegram DM недоступен.`,
            { parse_mode: 'HTML', reply_to_message_id: pending.messageId }
          ).catch(() => {});
          return;
        }

        let delivered = false;

        // Forward text
        if (msg.text && !msg.text.startsWith('/')) {
          await telegramBot.sendMessage(targetChatId,
            replyHeader + `\n\n${escapeHtml(msg.text)}`,
            { parse_mode: 'HTML' }
          ).then(() => { delivered = true; }).catch(() => {});
        }
        // Forward photo
        else if (msg.photo) {
          const fileId = msg.photo[msg.photo.length - 1].file_id;
          const caption = (replyHeader + (msg.caption ? `\n\n${escapeHtml(msg.caption)}` : '')).slice(0, 1024);
          await telegramBot.sendPhoto(targetChatId, fileId, { caption, parse_mode: 'HTML' })
            .then(() => { delivered = true; }).catch(() => {});
        }
        // Forward document/sticker
        else if (msg.document) {
          await telegramBot.sendMessage(targetChatId, replyHeader, { parse_mode: 'HTML' }).catch(() => {});
          await telegramBot.forwardMessage(targetChatId, chatId, msg.message_id)
            .then(() => { delivered = true; }).catch(() => {});
        }
        // Fallback: forward raw
        else {
          await telegramBot.forwardMessage(targetChatId, chatId, msg.message_id)
            .then(() => { delivered = true; }).catch(() => {});
        }

        // Update ticket status
        if (db.data.tickets?.[ticketId]) {
          db.data.tickets[ticketId].status = 'answered';
          db.data.tickets[ticketId].lastReplyAt = new Date().toISOString();
          db.save();
        }

        // Acknowledge in the support chat
        const ackText = delivered
          ? `✅ Ответ доставлен пользователю <b>${escapeHtml(userName)}</b> (тикет <code>${ticketId}</code>)`
          : `⚠️ Не удалось доставить ответ — возможно, пользователь не запускал бота.`;

        await telegramBot.sendMessage(chatId, ackText, {
          parse_mode: 'HTML',
          reply_to_message_id: pending.messageId
        }).catch(() => {});

        // Notify user to open the bot if delivery failed
        if (!delivered) {
          await telegramBot.sendMessage(chatId,
            `💡 Попросите пользователя написать боту <b>@${BOT_USERNAME}</b> — тогда DM станут доступны.`,
            { parse_mode: 'HTML' }
          ).catch(() => {});
        }

      } catch (err) {
        console.error('[TicketReply] Error:', err.message);
      }
    });

    updateBotMenuButton();

  } catch (err) {
    console.error('Bot init error:', err.message);
  }
}

async function updateBotMenuButton(chatId) {
  if (!telegramBot) return;
  try {
    const webAppUrlWithBust = getWebAppUrlForTelegram();

    const opts = {
      menu_button: JSON.stringify({
        type: 'web_app',
        text: 'Играть 🚀',
        web_app: { url: webAppUrlWithBust }
      })
    };
    if (chatId) opts.chat_id = chatId;
    await telegramBot.setChatMenuButton(opts);
  } catch (e) {
    // Menu button update note
  }
}

// Graceful Shutdown for Railway and Docker containers
const gracefulShutdown = (signal) => {
  console.log(`[Server] 🛑 Received ${signal}. Flushing database state before exit...`);
  try {
    if (db && typeof db.save === 'function') {
      db.save();
      console.log('[Server] 💾 Database state cleanly saved to disk.');
    }
  } catch (e) {
    console.error('[Server] Error saving database on shutdown:', e.message);
  }
  process.exit(0);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

export { app, db, crashEngine, DatabaseManager };
