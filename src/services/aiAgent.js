import axios from 'axios';
import db from '../db/index.js';
import { decryptPassword, encryptPassword } from './mikrotik.js';

const DEFAULT_SYSTEM_PROMPT = `Kamu adalah asisten AI yang ramah, cerdas, dan membantu di WhatsApp.
Jawab setiap pertanyaan dengan jelas, akurat, dan bahasa Indonesia yang natural.
Jika tidak yakin atau butuh bantuan manusia/teknisi, sampaikan dengan jujur.`;

export function getAgentByDeviceId(deviceId) {
  return db.prepare('SELECT * FROM ai_agents WHERE device_id = ?').get(Number(deviceId));
}

export function saveAgentConfig(userId, deviceId, data) {
  const existing = getAgentByDeviceId(deviceId);
  const apiKeyEnc = data.api_key
    ? encryptPassword(data.api_key)
    : (existing?.api_key_enc || '');

  db.prepare(`
    INSERT INTO ai_agents (
      user_id, device_id, is_enabled, provider, base_url, model,
      api_key_enc, system_prompt, group_mode, prefix, max_history, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(device_id) DO UPDATE SET
      is_enabled = excluded.is_enabled,
      provider = excluded.provider,
      base_url = excluded.base_url,
      model = excluded.model,
      api_key_enc = excluded.api_key_enc,
      system_prompt = excluded.system_prompt,
      group_mode = excluded.group_mode,
      prefix = excluded.prefix,
      max_history = excluded.max_history,
      updated_at = datetime('now')
  `).run(
    userId,
    Number(deviceId),
    data.is_enabled ? 1 : 0,
    data.provider === 'openai' ? 'openai' : 'gemini',
    String(data.base_url || '').trim().replace(/\/+$/, ''),
    String(data.model || 'gemini-2.5-flash').trim(),
    apiKeyEnc,
    String(data.system_prompt || '').trim(),
    ['private_only', 'prefix', 'all'].includes(data.group_mode) ? data.group_mode : 'private_only',
    String(data.prefix || '!ai').trim() || '!ai',
    Math.min(30, Math.max(0, Number(data.max_history ?? 10)))
  );
}

export function clearMemory(deviceId, peer = null) {
  if (peer) {
    db.prepare('DELETE FROM ai_memories WHERE device_id = ? AND peer = ?').run(Number(deviceId), String(peer));
  } else {
    db.prepare('DELETE FROM ai_memories WHERE device_id = ?').run(Number(deviceId));
  }
}

function getRecentHistory(deviceId, peer, limit) {
  if (!limit || limit <= 0) return [];
  const rows = db.prepare(`
    SELECT role, content FROM ai_memories
    WHERE device_id = ? AND peer = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(Number(deviceId), String(peer), limit);
  return rows.reverse();
}

function appendMemory(deviceId, peer, userText, assistantText, maxHistory) {
  const ins = db.prepare('INSERT INTO ai_memories (device_id, peer, role, content) VALUES (?, ?, ?, ?)');
  const tx = db.transaction(() => {
    ins.run(Number(deviceId), String(peer), 'user', userText);
    ins.run(Number(deviceId), String(peer), 'assistant', assistantText);

    const keep = Math.max(20, (Number(maxHistory) || 10) * 3);
    db.prepare(`
      DELETE FROM ai_memories
      WHERE device_id = ? AND peer = ?
        AND id NOT IN (
          SELECT id FROM ai_memories WHERE device_id = ? AND peer = ? ORDER BY id DESC LIMIT ?
        )
    `).run(Number(deviceId), String(peer), Number(deviceId), String(peer), keep);
  });
  tx();
}

async function callGemini({ apiKey, model, systemPrompt, history, userMessage }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || 'gemini-2.5-flash')}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const contents = [
    ...history.map((h) => ({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.content }],
    })),
    { role: 'user', parts: [{ text: userMessage }] },
  ];

  const resp = await axios.post(
    endpoint,
    {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 1024 },
    },
    { timeout: 30000 }
  );

  const text = resp.data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
  if (!text) {
    throw new Error('Gemini tidak mengembalikan teks jawaban.');
  }
  return text;
}

async function callOpenAICompatible({ apiKey, baseUrl, model, systemPrompt, history, userMessage }) {
  const root = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = `${root}/chat/completions`;
  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: userMessage },
  ];

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const resp = await axios.post(
    endpoint,
    {
      model: model || 'gpt-4o-mini',
      messages,
      temperature: 0.7,
      max_tokens: 1024,
    },
    { headers, timeout: 30000 }
  );

  const text = resp.data?.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error('Provider AI tidak mengembalikan teks jawaban.');
  }
  return text;
}

export async function askAiAgent(agentRow, peer, rawText, { isGroup = false, senderName = '' } = {}) {
  if (!agentRow || !agentRow.is_enabled) return null;

  let promptText = String(rawText || '').trim();
  if (!promptText) return null;

  if (isGroup) {
    if (agentRow.group_mode === 'private_only') return null;
    if (agentRow.group_mode === 'prefix') {
      const pfx = String(agentRow.prefix || '!ai').trim();
      if (!promptText.toLowerCase().startsWith(pfx.toLowerCase())) return null;
      promptText = promptText.slice(pfx.length).trim();
      if (!promptText) return null;
    }
  }

  if (promptText.toLowerCase() === '/reset') {
    clearMemory(agentRow.device_id, peer);
    return 'Memori percakapan telah direset. Silakan ajukan pertanyaan baru!';
  }

  const apiKey = decryptPassword(agentRow.api_key_enc);
  if (!apiKey && agentRow.provider === 'gemini') {
    throw new Error('API Key Gemini belum diisi.');
  }

  const basePrompt = agentRow.system_prompt || DEFAULT_SYSTEM_PROMPT;
  const fullSystemPrompt = senderName
    ? `${basePrompt}\n\nNama pengirim saat ini: ${senderName}.`
    : basePrompt;

  const history = getRecentHistory(agentRow.device_id, peer, agentRow.max_history);

  const reply = agentRow.provider === 'openai'
    ? await callOpenAICompatible({
        apiKey,
        baseUrl: agentRow.base_url,
        model: agentRow.model,
        systemPrompt: fullSystemPrompt,
        history,
        userMessage: promptText,
      })
    : await callGemini({
        apiKey,
        model: agentRow.model,
        systemPrompt: fullSystemPrompt,
        history,
        userMessage: promptText,
      });

  appendMemory(agentRow.device_id, peer, promptText, reply, agentRow.max_history);
  return reply;
}
