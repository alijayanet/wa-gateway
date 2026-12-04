import express from 'express';
import db from '../db/index.js';
import { requireAuth, setFlash } from '../middlewares/auth.js';
import { askAiAgent, clearMemory, getAgentByDeviceId, saveAgentConfig } from '../services/aiAgent.js';

const router = express.Router();
router.use('/ai-agent', requireAuth);

router.get('/ai-agent', (req, res) => {
  const devices = db.prepare('SELECT id, name, phone, status FROM devices WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
  const selectedDeviceId = req.query.device_id
    ? Number(req.query.device_id)
    : (devices[0]?.id || null);

  let agent = null;
  let memoryCount = 0;
  if (selectedDeviceId) {
    const owned = devices.find((d) => d.id === selectedDeviceId);
    if (owned) {
      agent = getAgentByDeviceId(selectedDeviceId) || {
        device_id: selectedDeviceId,
        is_enabled: 0,
        provider: 'gemini',
        base_url: '',
        model: 'gemini-2.5-flash',
        api_key_enc: '',
        system_prompt: '',
        group_mode: 'private_only',
        prefix: '!ai',
        max_history: 10,
      };
      memoryCount = db.prepare('SELECT COUNT(*) AS c FROM ai_memories WHERE device_id = ?').get(selectedDeviceId).c;
    }
  }

  res.render('ai-agent', {
    title: 'AI Agent',
    activeMenu: 'ai-agent',
    devices,
    selectedDeviceId,
    agent,
    memoryCount,
  });
});

router.post('/ai-agent/save', (req, res) => {
  const deviceId = Number(req.body.device_id);
  const device = db.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);
  if (!device) {
    setFlash(req, 'danger', 'Device tidak ditemukan.');
    return res.redirect('/ai-agent');
  }

  saveAgentConfig(req.user.id, deviceId, {
    is_enabled: req.body.is_enabled === '1',
    provider: req.body.provider,
    base_url: req.body.base_url,
    model: req.body.model,
    api_key: req.body.api_key,
    system_prompt: req.body.system_prompt,
    group_mode: req.body.group_mode,
    prefix: req.body.prefix,
    max_history: req.body.max_history,
  });

  setFlash(req, 'success', 'Konfigurasi AI Agent berhasil disimpan.');
  return res.redirect(`/ai-agent?device_id=${deviceId}`);
});

router.post('/ai-agent/clear-memory', (req, res) => {
  const deviceId = Number(req.body.device_id);
  const device = db.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);
  if (device) {
    clearMemory(deviceId);
    setFlash(req, 'success', 'Seluruh memori percakapan AI pada device ini berhasil dibersihkan.');
  }
  return res.redirect(`/ai-agent?device_id=${deviceId}`);
});

router.post('/ai-agent/test', async (req, res) => {
  const deviceId = Number(req.body.device_id);
  const message = String(req.body.message || '').trim();
  const device = db.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);

  if (!device || !message) {
    return res.status(400).json({ status: false, message: 'Device dan pesan wajib diisi.' });
  }

  const agent = getAgentByDeviceId(deviceId);
  if (!agent) {
    return res.status(400).json({ status: false, message: 'Simpan konfigurasi AI Agent terlebih dahulu.' });
  }

  try {
    const reply = await askAiAgent({ ...agent, is_enabled: 1 }, 'web-tester', message, {
      isGroup: false,
      senderName: req.user.name,
    });
    return res.json({ status: true, reply });
  } catch (err) {
    const apiErr = err.response?.data?.error?.message || err.message;
    return res.status(500).json({ status: false, message: apiErr });
  }
});

export default router;
