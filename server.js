import express from 'express';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(express.json({ limit: '1mb' }));

// Allow browser previews (e.g., ViberHub UI) to call backend endpoints safely
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Telegram-Bot-Api-Secret-Token');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Initialize Supabase service-role client only when env vars are present
const supabase = (supabaseUrl && supabaseKey)
  ? createClient(supabaseUrl, supabaseKey)
  : null;

// Health check endpoint for Render / Railway uptime monitoring
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'viberhub-webhook',
    supabaseConfigured: Boolean(supabase),
    telegramTokenConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
    telegramSecretConfigured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET)
  });
});

// Helper: upsert contact, store incoming message, and return matching auto-reply
async function recordIncomingMessage({ channel, externalUserId, name, text }) {
  if (!supabase) {
    console.warn('[DB] Supabase env vars missing; skipping DB persistence.');
    return null;
  }

  try {
    const { data: contact, error: contactErr } = await supabase
      .from('contacts')
      .upsert({
        channel,
        external_user_id: String(externalUserId),
        name: name || `${channel} User`,
        notes: text
      }, { onConflict: 'channel,external_user_id' })
      .select()
      .single();

    if (contactErr) {
      console.error('[DB] Supabase contact upsert error:', contactErr.message);
      return null;
    }

    if (contact?.id) {
      const { error: msgErr } = await supabase.from('messages').insert({
        contact_id: contact.id,
        sender: 'user',
        text
      });
      if (msgErr) console.error('[DB] Supabase message insert error:', msgErr.message);
    }

    // Respect per-contact bot toggle when present
    if (contact && contact.bot_active === false) {
      console.log(`[BOT] Auto-reply paused for contact ${contact.id}`);
      return null;
    }

    const { data: rules, error: rulesErr } = await supabase
      .from('auto_replies')
      .select('*')
      .eq('is_active', true);

    if (rulesErr) {
      console.error('[DB] Supabase auto_replies query error:', rulesErr.message);
      return null;
    }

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
      console.log(`[BOT] Matched rule "${rule.keyword}" -> replying`);
      return rule.reply_text;
    }

    console.log(`[BOT] No active auto-reply rule matched for text="${text}"`);
    return null;
  } catch (err) {
    console.error('[DB] recordIncomingMessage error:', err);
    return null;
  }
}

// 1. VIBER WEBHOOK
app.post('/webhook/viber', async (req, res) => {
  try {
    console.log('[VIBER] Incoming event:', req.body?.event);
    if (req.body?.event === 'message') {
      const sender = req.body.sender || {};
      const text = req.body.message?.text || '';
      const reply = await recordIncomingMessage({
        channel: 'viber',
        externalUserId: sender.id,
        name: sender.name,
        text
      });
      if (reply && process.env.VIBER_BOT_TOKEN && sender.id) {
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
    console.error('[VIBER] webhook error:', err);
    res.sendStatus(200);
  }
});

// 2. TELEGRAM WEBHOOK
app.post('/webhook/telegram', async (req, res) => {
  try {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (secret && req.get('X-Telegram-Bot-Api-Secret-Token') !== secret) {
      console.warn('[TELEGRAM] Rejected request: secret token mismatch (401)');
      return res.sendStatus(401);
    }

    console.log('[TELEGRAM] Incoming update:', JSON.stringify(req.body || {}));

    const msg = req.body?.message || req.body?.edited_message;
    if (msg?.text && msg?.chat?.id) {
      const chatId = msg.chat.id;
      const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || msg.from?.username;
      const reply = await recordIncomingMessage({
        channel: 'telegram',
        externalUserId: chatId,
        name,
        text: msg.text
      });

      if (reply && process.env.TELEGRAM_BOT_TOKEN) {
        const tgRes = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: reply })
        });
        const tgData = await tgRes.json().catch(() => ({}));
        if (!tgRes.ok || tgData?.ok === false) {
          console.error('[TELEGRAM] sendMessage failed:', tgRes.status, tgData);
        } else {
          console.log(`[TELEGRAM] Reply sent to chat_id=${chatId}`);
        }
      } else if (reply && !process.env.TELEGRAM_BOT_TOKEN) {
        console.warn('[TELEGRAM] Auto-reply matched, but TELEGRAM_BOT_TOKEN is missing!');
      }
    } else {
      console.log('[TELEGRAM] Update received without message.text (ignored)');
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('[TELEGRAM] webhook error:', err);
    res.sendStatus(200);
  }
});

// Safe test route: verifies Render -> Supabase without needing Telegram
app.get('/webhook/telegram/test', async (_req, res) => {
  const reply = await recordIncomingMessage({
    channel: 'telegram',
    externalUserId: 'test_ping_user',
    name: 'Webhook Test Ping',
    text: 'price'
  });
  res.json({ ok: true, matchedReply: reply });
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
    console.log('[MESSENGER] Incoming webhook event');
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
    console.error('[MESSENGER] webhook error:', err);
    res.sendStatus(200);
  }
});

// Global Express error handler so malformed JSON never crashes the process
app.use((err, _req, res, _next) => {
  console.error('Unhandled server error:', err);
  res.status(400).json({ ok: false, error: 'Bad request' });
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Omnichannel Webhook running on port ${port}`));
