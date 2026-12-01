import cron from 'node-cron';
import db from '../db/index.js';
import { sendWhatsAppMessage } from './whatsapp.js';

let isRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processCampaigns() {
  if (isRunning) return;
  isRunning = true;

  try {
    const campaign = db.prepare(`
      SELECT * FROM campaigns
      WHERE status IN ('pending', 'processing')
        AND datetime(scheduled_at) <= datetime('now')
      ORDER BY id ASC
      LIMIT 1
    `).get();

    if (!campaign) return;

    const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(campaign.device_id);
    if (!device || device.status !== 'Connected') {
      return;
    }

    if (campaign.status === 'pending') {
      db.prepare("UPDATE campaigns SET status = 'processing' WHERE id = ?").run(campaign.id);
    }

    const pendingMessages = db.prepare(`
      SELECT * FROM campaign_messages
      WHERE campaign_id = ? AND status = 'pending'
      ORDER BY id ASC
      LIMIT 20
    `).all(campaign.id);

    if (pendingMessages.length === 0) {
      db.prepare("UPDATE campaigns SET status = 'completed' WHERE id = ?").run(campaign.id);
      return;
    }

    for (const msgRow of pendingMessages) {
      // Re-check if campaign was paused/deleted mid-run
      const latest = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaign.id);
      if (!latest || latest.status === 'paused') break;

      const freshDevice = db.prepare('SELECT * FROM devices WHERE id = ?').get(campaign.device_id);
      if (!freshDevice || freshDevice.status !== 'Connected') break;

      const renderedText = String(campaign.message_text || '').replace(/\{name\}/gi, msgRow.recipient_name || 'Kak');

      try {
        await sendWhatsAppMessage(freshDevice, msgRow.recipient_phone, {
          type: campaign.message_type,
          message: renderedText,
          media: campaign.media_path,
          caption: renderedText,
        });

        db.prepare("UPDATE campaign_messages SET status = 'sent', sent_at = datetime('now') WHERE id = ?")
          .run(msgRow.id);
        db.prepare('UPDATE campaigns SET sent_count = sent_count + 1 WHERE id = ?').run(campaign.id);
      } catch (err) {
        db.prepare("UPDATE campaign_messages SET status = 'failed', error_message = ?, sent_at = datetime('now') WHERE id = ?")
          .run(err.message, msgRow.id);
        db.prepare('UPDATE campaigns SET failed_count = failed_count + 1 WHERE id = ?').run(campaign.id);
      }

      const minSec = Math.max(1, Number(campaign.delay_seconds || 5));
      const maxSec = Math.max(minSec, Number(campaign.delay_max_seconds || minSec));
      const randomDelaySec = minSec + Math.random() * (maxSec - minSec);
      await sleep(Math.round(randomDelaySec * 1000));
    }

    const remaining = db.prepare("SELECT COUNT(*) AS c FROM campaign_messages WHERE campaign_id = ? AND status = 'pending'")
      .get(campaign.id).c;
    if (remaining === 0) {
      db.prepare("UPDATE campaigns SET status = 'completed' WHERE id = ?").run(campaign.id);
    } else {
      // Cooldown antar batch 20 pesan (30-45 detik) untuk mengurangi risiko blokir WhatsApp
      const cooldownSec = 30 + Math.floor(Math.random() * 16);
      await sleep(cooldownSec * 1000);
    }
  } catch (err) {
    console.error('Blast worker error:', err.message);
  } finally {
    isRunning = false;
  }
}

export function startBlastWorker() {
  cron.schedule('*/10 * * * * *', () => {
    processCampaigns();
  });
}
