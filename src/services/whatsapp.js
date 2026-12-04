import path from 'path';
import fs from 'fs';
import axios from 'axios';
import pino from 'pino';
import QRCode from 'qrcode';
import mime from 'mime-types';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  downloadContentFromMessage,
} from 'baileys';
import db from '../db/index.js';
import { config } from '../config/env.js';
import { askAiAgent, getAgentByDeviceId } from './aiAgent.js';

const logger = pino({ level: 'silent' });
const sockets = new Map();
const connectingSet = new Set();
let ioInstance = null;

export function setIO(io) {
  ioInstance = io;
}

function emitDeviceEvent(phone, event, payload) {
  if (ioInstance) {
    ioInstance.to(`device:${phone}`).emit(event, { phone, ...payload });
  }
}

export function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  }
  return digits;
}

export function formatJid(to) {
  const str = String(to || '').trim();
  if (str.includes('@g.us') || str.includes('@s.whatsapp.net') || str.includes('@lid')) {
    return str;
  }
  return `${normalizePhone(str)}@s.whatsapp.net`;
}

function updateDeviceStatus(phone, status) {
  if (status === 'Connected') {
    db.prepare("UPDATE devices SET status = ?, last_connected_at = datetime('now') WHERE phone = ?").run(status, phone);
  } else {
    db.prepare('UPDATE devices SET status = ? WHERE phone = ?').run(status, phone);
  }
  emitDeviceEvent(phone, 'wa:status', { status });
}

function logMessage({ userId, deviceId, direction, peer, type, content, status, error = '' }) {
  try {
    db.prepare(`
      INSERT INTO message_logs (user_id, device_id, direction, recipient_or_sender, message_type, content, status, error_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, deviceId || null, direction, peer, type, String(content || '').slice(0, 2000), status, String(error || '').slice(0, 500));
  } catch (err) {
    console.error('Failed to log message:', err.message);
  }
}

function extractTextFromMessage(msg) {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ''
  );
}

async function resolveLidToPhone(jid, altJid, sock, devicePhone) {
  if (!jid) return '';
  if (!jid.endsWith('@lid')) {
    return jid.replace(/@s\.whatsapp\.net|@g\.us/g, '').replace(/:.*$/, '');
  }
  if (altJid && altJid.endsWith('@s.whatsapp.net')) {
    const pn = altJid.replace(/@s\.whatsapp\.net/g, '').replace(/:.*$/, '').replace(/\D/g, '');
    if (pn) return pn;
  }
  try {
    const lidMapping = sock?.signalRepository?.lidMapping;
    if (lidMapping && typeof lidMapping.getPNForLID === 'function') {
      const pnJid = await lidMapping.getPNForLID(jid);
      if (pnJid) {
        const pn = String(pnJid).replace(/@s\.whatsapp\.net/g, '').replace(/:.*$/, '').replace(/\D/g, '');
        if (pn) return pn;
      }
    }
  } catch {
    // ignore and fallback to file mapping
  }
  try {
    const lidDigits = jid.replace(/@lid/g, '').replace(/:.*$/, '').replace(/\D/g, '');
    if (lidDigits) {
      const mapFile = path.join(config.sessionsDir, normalizePhone(devicePhone), `lid-mapping-${lidDigits}_reverse.json`);
      if (fs.existsSync(mapFile)) {
        const raw = fs.readFileSync(mapFile, 'utf8');
        const parsed = JSON.parse(raw);
        const pn = String(parsed || '').replace(/\D/g, '');
        if (pn) return pn;
      }
    }
  } catch {
    // ignore
  }
  return jid;
}

async function handleIncomingMessage(deviceRow, msg, sock) {
  if (!msg.message || msg.key.fromMe) return;
  const remoteJid = msg.key.remoteJid || '';
  if (remoteJid === 'status@broadcast') return;

  const freshDevice = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceRow.id);
  if (!freshDevice) return;

  if (freshDevice.auto_read) {
    try {
      await sock.readMessages([msg.key]);
    } catch {
      // ignore
    }
  }

  const text = extractTextFromMessage(msg).trim();
  const isGroup = remoteJid.endsWith('@g.us');
  const resolvedSender = isGroup
    ? remoteJid.replace(/@g\.us/g, '')
    : await resolveLidToPhone(remoteJid, msg.key.remoteJidAlt, sock, freshDevice.phone);
  const participantRaw = msg.key.participant || '';
  const resolvedParticipant = participantRaw
    ? await resolveLidToPhone(participantRaw, msg.key.participantAlt, sock, freshDevice.phone)
    : '';
  const resolvedRemoteJid = (!isGroup && remoteJid.endsWith('@lid') && !resolvedSender.endsWith('@lid'))
    ? `${resolvedSender}@s.whatsapp.net`
    : remoteJid;
  const sender = resolvedSender;
  logMessage({
    userId: freshDevice.user_id,
    deviceId: freshDevice.id,
    direction: 'inbound',
    peer: sender,
    type: Object.keys(msg.message)[0] || 'text',
    content: text || '[media/non-text]',
    status: 'received',
  });

  // Check Auto-Reply rules
  let autoReplied = false;
  if (text) {
    const rules = db.prepare('SELECT * FROM autoreplies WHERE device_id = ? AND is_active = 1').all(freshDevice.id);
    const lowerText = text.toLowerCase();
    for (const rule of rules) {
      const kw = String(rule.keyword || '').trim().toLowerCase();
      if (!kw) continue;
      const matched = rule.match_type === 'equal' ? lowerText === kw : lowerText.includes(kw);
      if (matched) {
        try {
          if (rule.reply_type === 'media' && rule.media_path && fs.existsSync(rule.media_path)) {
            await sendMediaInternal(sock, remoteJid, rule.media_path, rule.reply_text || '');
          } else if (rule.reply_text) {
            await sock.sendMessage(remoteJid, { text: rule.reply_text }, { quoted: msg });
          }
          autoReplied = true;
          logMessage({
            userId: freshDevice.user_id,
            deviceId: freshDevice.id,
            direction: 'outbound',
            peer: sender,
            type: rule.reply_type,
            content: rule.reply_text || rule.media_path,
            status: 'sent',
          });
        } catch (err) {
          console.error('Auto-reply error:', err.message);
        }
        break;
      }
    }
  }

  // Check AI Agent if no Auto-Reply rule matched
  if (!autoReplied && text) {
    const agent = getAgentByDeviceId(freshDevice.id);
    if (agent && agent.is_enabled) {
      try {
        if (freshDevice.typing_indicator) {
          await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});
        }
        const aiReply = await askAiAgent(agent, sender, text, {
          isGroup,
          senderName: msg.pushName || '',
        });
        if (aiReply) {
          await sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });
          logMessage({
            userId: freshDevice.user_id,
            deviceId: freshDevice.id,
            direction: 'outbound',
            peer: sender,
            type: 'ai',
            content: aiReply,
            status: 'sent',
          });
        }
        if (freshDevice.typing_indicator) {
          await sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});
        }
      } catch (err) {
        console.error(`AI Agent error (${freshDevice.phone}):`, err.message);
      }
    }
  }

  // Forward to Webhook if configured
  if (freshDevice.webhook_url) {
    try {
      await axios.post(
        freshDevice.webhook_url,
        {
          device: freshDevice.phone,
          from: sender,
          from_lid: remoteJid.endsWith('@lid') ? remoteJid : undefined,
          participant: resolvedParticipant || undefined,
          participant_lid: participantRaw.endsWith('@lid') ? participantRaw : undefined,
          remoteJid: resolvedRemoteJid,
          pushName: msg.pushName || '',
          message: text,
          timestamp: msg.messageTimestamp,
          isGroup,
        },
        { timeout: 8000 }
      );
    } catch (err) {
      console.error(`Webhook error (${freshDevice.phone}):`, err.message);
    }
  }
}

let cachedBaileysVersion = null;
let cachedVersionAt = 0;

async function getBaileysVersion() {
  const now = Date.now();
  if (cachedBaileysVersion && now - cachedVersionAt < 6 * 60 * 60 * 1000) {
    return cachedBaileysVersion;
  }
  try {
    const { version } = await fetchLatestWaWebVersion();
    cachedBaileysVersion = version;
    cachedVersionAt = now;
    return version;
  } catch (err1) {
    try {
      const { version } = await fetchLatestBaileysVersion();
      cachedBaileysVersion = version;
      cachedVersionAt = now;
      return version;
    } catch (err2) {
      console.warn('[WA] version fetch failed, using fallback:', err1.message, err2.message);
      return cachedBaileysVersion || [2, 3000, 1056633114];
    }
  }
}

export async function connectDevice(phone, { usePairingCode = false } = {}) {
  const cleanPhone = normalizePhone(phone);
  const deviceRow = db.prepare('SELECT * FROM devices WHERE phone = ?').get(cleanPhone);
  if (!deviceRow) {
    return { status: false, message: 'Device tidak ditemukan.' };
  }

  if (sockets.has(cleanPhone) && deviceRow.status === 'Connected') {
    emitDeviceEvent(cleanPhone, 'wa:status', { status: 'Connected', message: 'Device sudah terhubung.' });
    return { status: true, message: 'Device sudah terhubung.' };
  }

  if (connectingSet.has(cleanPhone)) {
    return { status: true, message: 'Sedang menghubungkan...' };
  }

  connectingSet.add(cleanPhone);
  updateDeviceStatus(cleanPhone, 'Connecting');

  try {
    const sessionPath = path.join(config.sessionsDir, cleanPhone);
    fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const version = await getBaileysVersion();

    const sock = makeWASocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
    });

    sockets.set(cleanPhone, sock);
    sock.ev.on('creds.update', saveCreds);

    if (usePairingCode && !sock.authState.creds.registered) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(cleanPhone);
          const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
          emitDeviceEvent(cleanPhone, 'wa:pairing', { code: formatted });
        } catch (err) {
          emitDeviceEvent(cleanPhone, 'wa:error', { message: `Gagal membuat pairing code: ${err.message}` });
        }
      }, 2000);
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !usePairingCode) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr);
          emitDeviceEvent(cleanPhone, 'wa:qr', { qrDataUrl });
        } catch (err) {
          console.error('QR generation failed:', err.message);
        }
      }

      if (connection === 'open') {
        connectingSet.delete(cleanPhone);
        console.log(`[WA ${cleanPhone}] Connected`);
        updateDeviceStatus(cleanPhone, 'Connected');
      } else if (connection === 'close') {
        connectingSet.delete(cleanPhone);
        sockets.delete(cleanPhone);

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || 'unknown';
        console.warn(`[WA ${cleanPhone}] Closed (code=${statusCode}, reason=${reason})`);

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isUnregistered405 = statusCode === 405 && !sock.authState.creds.registered;

        if (isLoggedOut || isUnregistered405) {
          fs.rmSync(sessionPath, { recursive: true, force: true });
          updateDeviceStatus(cleanPhone, 'Disconnected');
          emitDeviceEvent(cleanPhone, 'wa:error', {
            message: isLoggedOut
              ? 'Sesi logout dari WhatsApp. Silakan scan ulang.'
              : `Koneksi ditolak WhatsApp (405). Silakan refresh untuk QR baru.`,
          });
        } else {
          updateDeviceStatus(cleanPhone, 'Disconnected');
          setTimeout(() => {
            const stillExists = db.prepare('SELECT id FROM devices WHERE phone = ?').get(cleanPhone);
            if (stillExists) {
              connectDevice(cleanPhone, { usePairingCode: false });
            }
          }, 4000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        await handleIncomingMessage(deviceRow, msg, sock);
      }
    });

    sock.ev.on('call', async (calls) => {
      const fresh = db.prepare('SELECT auto_reject_call FROM devices WHERE phone = ?').get(cleanPhone);
      if (!fresh?.auto_reject_call) return;
      for (const call of calls) {
        if (call.status === 'offer') {
          try {
            await sock.rejectCall(call.id, call.from);
          } catch {
            // ignore
          }
        }
      }
    });

    return { status: true, message: 'Proses koneksi dimulai.' };
  } catch (err) {
    connectingSet.delete(cleanPhone);
    console.error(`[WA ${cleanPhone}] Connect error:`, err.message);
    updateDeviceStatus(cleanPhone, 'Disconnected');
    emitDeviceEvent(cleanPhone, 'wa:error', { message: err.message });

    const credsFile = path.join(config.sessionsDir, cleanPhone, 'creds.json');
    if (fs.existsSync(credsFile)) {
      try {
        const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
        if (creds?.registered) {
          setTimeout(() => connectDevice(cleanPhone, { usePairingCode: false }), 10000);
        }
      } catch {
        // ignore invalid creds
      }
    }
    return { status: false, message: err.message };
  }
}

export async function disconnectDevice(phone, deleteSession = true) {
  const cleanPhone = normalizePhone(phone);
  const sock = sockets.get(cleanPhone);
  if (sock) {
    try {
      await sock.logout();
    } catch {
      try { sock.end(); } catch { /* ignore */ }
    }
    sockets.delete(cleanPhone);
  }
  connectingSet.delete(cleanPhone);
  if (deleteSession) {
    fs.rmSync(path.join(config.sessionsDir, cleanPhone), { recursive: true, force: true });
  }
  updateDeviceStatus(cleanPhone, 'Disconnected');
}

async function sendMediaInternal(sock, jid, source, caption = '', explicitMime = '') {
  const isUrl = /^https?:\/\//i.test(source);
  let buffer;
  let mimeType = explicitMime || mime.lookup(source) || 'application/octet-stream';
  let fileName = path.basename(source.split('?')[0]) || 'file';

  if (isUrl) {
    const resp = await axios.get(source, { responseType: 'arraybuffer', timeout: 20000 });
    buffer = Buffer.from(resp.data);
    if (!explicitMime && resp.headers['content-type']) {
      mimeType = resp.headers['content-type'].split(';')[0];
    }
  } else {
    buffer = fs.readFileSync(source);
  }

  if (mimeType.startsWith('image/')) {
    return sock.sendMessage(jid, { image: buffer, caption });
  }
  if (mimeType.startsWith('video/')) {
    return sock.sendMessage(jid, { video: buffer, caption });
  }
  if (mimeType.startsWith('audio/')) {
    return sock.sendMessage(jid, { audio: buffer, mimetype: mimeType, ptt: false });
  }
  return sock.sendMessage(jid, { document: buffer, mimetype: mimeType, fileName, caption });
}

export async function sendWhatsAppMessage(deviceRow, to, payload) {
  const sock = sockets.get(deviceRow.phone);
  if (!sock || deviceRow.status !== 'Connected') {
    throw new Error(`Device ${deviceRow.phone} tidak terhubung.`);
  }

  const jid = formatJid(to);

  if (deviceRow.typing_indicator) {
    try {
      await sock.sendPresenceUpdate('composing', jid);
      await new Promise((r) => setTimeout(r, 800));
      await sock.sendPresenceUpdate('paused', jid);
    } catch {
      // ignore
    }
  }

  let result;
  const type = payload.type || 'text';

  try {
    if (type === 'text') {
      result = await sock.sendMessage(jid, { text: String(payload.message || '') });
    } else if (type === 'media') {
      result = await sendMediaInternal(sock, jid, payload.media, payload.caption || '', payload.mimetype || '');
    } else if (type === 'location') {
      result = await sock.sendMessage(jid, {
        location: {
          degreesLatitude: Number(payload.latitude),
          degreesLongitude: Number(payload.longitude),
          name: payload.name || '',
          address: payload.address || '',
        },
      });
    } else if (type === 'vcard') {
      const vcard = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${payload.fullName || 'Contact'}`,
        payload.org ? `ORG:${payload.org};` : '',
        `TEL;type=CELL;type=VOICE;waid=${normalizePhone(payload.phoneNumber)}:+${normalizePhone(payload.phoneNumber)}`,
        'END:VCARD',
      ].filter(Boolean).join('\n');
      result = await sock.sendMessage(jid, {
        contacts: { displayName: payload.fullName || 'Contact', contacts: [{ vcard }] },
      });
    } else if (type === 'poll') {
      const values = Array.isArray(payload.values)
        ? payload.values
        : String(payload.values || '').split(',').map((s) => s.trim()).filter(Boolean);
      result = await sock.sendMessage(jid, {
        poll: {
          name: String(payload.name || 'Poll'),
          values,
          selectableCount: Number(payload.selectableCount || 1),
        },
      });
    } else {
      throw new Error(`Tipe pesan "${type}" tidak didukung.`);
    }

    logMessage({
      userId: deviceRow.user_id,
      deviceId: deviceRow.id,
      direction: 'outbound',
      peer: String(to),
      type,
      content: payload.message || payload.caption || payload.media || payload.name || type,
      status: 'sent',
    });

    return result;
  } catch (err) {
    logMessage({
      userId: deviceRow.user_id,
      deviceId: deviceRow.id,
      direction: 'outbound',
      peer: String(to),
      type,
      content: payload.message || payload.caption || type,
      status: 'failed',
      error: err.message,
    });
    throw err;
  }
}

export async function checkWhatsAppNumber(phone, target) {
  const sock = sockets.get(normalizePhone(phone));
  if (!sock) throw new Error('Device tidak terhubung.');
  const cleanTarget = normalizePhone(target);
  const [res] = await sock.onWhatsApp(`${cleanTarget}@s.whatsapp.net`);
  return { exists: Boolean(res?.exists), jid: res?.jid || null };
}

export async function fetchWhatsAppGroups(phone) {
  const sock = sockets.get(normalizePhone(phone));
  if (!sock) throw new Error('Device tidak terhubung.');
  const groups = await sock.groupFetchAllParticipating();
  return Object.values(groups).map((g) => ({
    id: g.id,
    subject: g.subject,
    size: g.participants?.length || 0,
  }));
}

export function restoreConnectedDevices() {
  const rows = db.prepare('SELECT phone, status FROM devices').all();
  for (const row of rows) {
    if (row.status === 'Connected' || row.status === 'Connecting') {
      connectDevice(row.phone, { usePairingCode: false });
      continue;
    }
    const credsFile = path.join(config.sessionsDir, row.phone, 'creds.json');
    if (fs.existsSync(credsFile)) {
      try {
        const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
        if (creds?.registered) {
          connectDevice(row.phone, { usePairingCode: false });
        }
      } catch {
        // ignore invalid creds
      }
    }
  }
}

export { downloadContentFromMessage };
