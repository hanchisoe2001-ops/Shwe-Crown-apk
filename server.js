import express from 'express';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(express.json());

// Initialize Supabase service-role client on the server (never expose service_role in frontend)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Health check endpoint for Render / Railway uptime monitoring
app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, service: 'viberhub-webhook' });
});

// Helper: upsert contact, store incoming message, and return matching auto-reply
async function recordIncomingMessage({ channel, externalUserId, name, text }) {
  const { data: contact } = await supabase
    .from('contacts')
    .upsert({
      channel,
      external_user_id: String(externalUserId),
      name: name || `${channel} User`,
      notes: text
    }, { onConflict: 'channel,external_user_id' })
    .select()
    .single();

  if (contact?.id) {
    await supabase.from('messages').insert({
      contact_id: contact.id,
      sender: 'user',
      text
    });
  }

  // Respect per-contact bot toggle when present
  if (contact && contact.bot_active === false) {
    return null;
  }

  const { data: rules } = await supabase
    .from('auto_replies')
    .select('*')
    .eq('is_active', true);

  const lower = (text || '').toLowerCase();
  const rule = (rules || []).find(r => {
    if (r.channel !== 'all' && r.channel !== channel) return false;
    const kw = (r.keyword || '').toLowerCase();
    return r.match_type === 'exact' ? lower === kw : lower.includes(kw);
  });

  if (rule && contact?.id) {
    await supabase.from('messages').insert({
      contact_id: contact.id,
      sender: 'bot',
      text: rule.reply_text
    });
    return rule.reply_text;
  }
  return null;
}

// 1. VIBER WEBHOOK
app.post('/webhook/viber', async (req, res) => {
  try {
    if (req.body?.event === 'message') {
      const sender = req.body.sender || {};
      const text = req.body.message?.text || '';
      const reply = await recordIncomingMessage({
        channel: 'viber',
        externalUserId: sender.id,
        name: sender.name,
        text
      });
      if (reply && process.env.VIBER_BOT_TOKEN) {
        await fetch('https://chatapi.viber.com/pa/send_message', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Viber-Auth-Token': process.env.VIBER_BOT_TOKEN
          },
          body: JSON.stringify({ receiver: sender.id, type: 'text', text: reply })
        });
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('Viber webhook error:', err);
    res.sendStatus(200);
  }
});

// 2. TELEGRAM WEBHOOK
app.post('/webhook/telegram', async (req, res) => {
  try {
    const msg = req.body?.message || req.body?.edited_message;
    if (msg?.text) {
      const chatId = msg.chat.id;
      const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || msg.from?.username;
      const reply = await recordIncomingMessage({
        channel: 'telegram',
        externalUserId: chatId,
        name,
        text: msg.text
      });
      if (reply && process.env.TELEGRAM_BOT_TOKEN) {
        await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: reply })
        });
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('Telegram webhook error:', err);
    res.sendStatus(200);
  }
});

// 3. FACEBOOK MESSENGER WEBHOOK (Verify + Receive)
app.get('/webhook/messenger', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

app.post('/webhook/messenger', async (req, res) => {
  try {
    for (const entry of req.body?.entry || []) {
      for (const event of entry.messaging || []) {
        const senderId = event.sender?.id;
        const text = event.message?.text;
        if (senderId && text) {
          const reply = await recordIncomingMessage({
            channel: 'messenger',
            externalUserId: senderId,
            name: `FB User ${senderId}`,
            text
          });
          if (reply && process.env.META_PAGE_ACCESS_TOKEN) {
            await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${process.env.META_PAGE_ACCESS_TOKEN}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ recipient: { id: senderId }, message: { text: reply } })
            });
          }
        }
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('Messenger webhook error:', err);
    res.sendStatus(200);
  }
});

app.listen(process.env.PORT || 3000, () => console.log('Omnichannel Webhook running'));
