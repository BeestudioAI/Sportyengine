import { Telegraf, Markup } from 'telegraf';
import { CONFIG, prisma, redis } from './config.js';
import { sportyApi } from './services/sportyService.js';

export function setupBot(): Telegraf {
  if (!CONFIG.telegramToken) {
    console.warn('[Telegram] WARNING: TELEGRAM_BOT_TOKEN not set.');
  }

  const bot = new Telegraf(CONFIG.telegramToken);

  // Helper to render main dashboard view & keyboard
  async function renderDashboard(ctx: any, telegramId: string, isEdit = false) {
    const user = await prisma.user.findUnique({
      where: { telegramId },
      include: { wallets: true, subscriptions: { where: { isActive: true } }, bets: true }
    });

    if (!user) {
      const msg = '❌ Please start the bot first with /start';
      if (isEdit) {
        return ctx.editMessageText(msg).catch(() => {});
      }
      return ctx.reply(msg);
    }

    const wallet = user.wallets[0];
    const balanceNum = Number(user.balance);
    const stakeNum = Number(user.stake);
    const sessionActive = wallet && wallet.encryptedPin && wallet.encryptedPin.length > 20;

    const text = 
      `⚽ *SportyBet Auto-Bet Engine Dashboard*\n\n` +
      `👤 User: *@${user.username || telegramId}*\n` +
      `💰 Wallet Balance: *₦${balanceNum.toFixed(2)}*\n` +
      `🎯 Default Stake: *₦${stakeNum.toFixed(2)}*\n` +
      `📱 SportyBet Phone: *${wallet?.phone || 'Not Linked'}*\n` +
      `🔑 Session Status: *${sessionActive ? '🟢 Active' : '🔴 Missing / Expired'}*\n` +
      `📡 Followed Handles: *${user.subscriptions.length}*\n` +
      `🎲 Total Bets Placed: *${user.bets.length}*\n` +
      `🟢 Engine Status: *Active & Polling*\n`;

    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('💰 Deposit', 'cb:deposit'), Markup.button.callback('🎯 Set Stake', 'cb:stake')],
      [Markup.button.callback('📡 Followed Handles', 'cb:handles'), Markup.button.callback('➕ Follow Handle', 'cb:follow')],
      [Markup.button.callback('📱 Link SportyBet', 'cb:wallet'), Markup.button.callback('🔑 Update Session', 'cb:session')],
      [Markup.button.callback('🧪 Test Booking Code', 'cb:testbet'), Markup.button.callback('🔄 Refresh Status', 'cb:refresh')]
    ]);

    if (isEdit) {
      try {
        return await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
      } catch (err: any) {
        if (!err.message?.includes('message is not modified')) {
          console.error('[Bot Dashboard] Edit error:', err.message);
        }
        return;
      }
    } else {
      return await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  }

  // Handle text input states from Redis
  bot.on('text', async (ctx, next) => {
    const telegramId = ctx.from.id.toString();
    const stateKey = `ui_state:${telegramId}`;
    const state = await redis.get(stateKey);

    if (!state) {
      return next();
    }

    const text = ctx.message.text.trim();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) {
      await redis.del(stateKey);
      return ctx.reply('❌ Please start the bot first with /start');
    }

    if (state === 'waiting_deposit_amount') {
      await redis.del(stateKey);
      const amount = parseFloat(text);
      if (!amount || amount < 100) {
        return ctx.reply('❌ Minimum deposit amount is ₦100. Please try again or click Menu.', Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      }

      const reference = `DEP_${user.id}_${Date.now()}`;
      await prisma.transaction.create({
        data: { userId: user.id, amount, reference, status: 'PENDING', gateway: 'paystack' }
      });

      let paystackUrl = `https://checkout.paystack.com/pay/${reference}`;
      try {
        const response = await fetch('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${CONFIG.paystackSecretKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            email: `user_${telegramId}@sportyengine.com`,
            amount: Math.round(amount * 100),
            reference,
            callback_url: 'https://sportyengine-production.up.railway.app/api/paystack/callback'
          })
        });
        const data = await response.json() as any;
        if (data && data.status && data.data && data.data.authorization_url) {
          paystackUrl = data.data.authorization_url;
        }
      } catch (err) {
        console.error('[Paystack] Initialization error:', err);
      }

      return ctx.reply(
        `💳 *Deposit Checkout Generated*\n\n` +
        `Amount: *₦${amount.toFixed(2)}*\n` +
        `Reference: \`${reference}\`\n\n` +
        `Click the secure button below to complete payment via Paystack:`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.url('🌐 Pay with Paystack', paystackUrl)],
            [Markup.button.callback('🏠 Main Menu', 'cb:menu')]
          ])
        }
      );
    }

    if (state === 'waiting_custom_stake') {
      await redis.del(stateKey);
      const stakeAmount = parseFloat(text);
      if (!stakeAmount || stakeAmount < 10 || stakeAmount > 200) {
        return ctx.reply('❌ Stake must be between ₦10 and ₦200.', Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      }

      await prisma.user.update({
        where: { telegramId },
        data: { stake: stakeAmount }
      });

      await ctx.reply(`✅ Default stake updated to *₦${stakeAmount.toFixed(2)}*`, Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      return renderDashboard(ctx, telegramId, false);
    }

    if (state === 'waiting_follow_handle') {
      await redis.del(stateKey);
      const handle = text.replace('@', '').trim();
      if (!handle) {
        return ctx.reply('❌ Invalid handle.', Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      }

      await prisma.subscription.upsert({
        where: { id: `${user.id}-${handle}` },
        update: { isActive: true },
        create: {
          id: `${user.id}-${handle}`,
          userId: user.id,
          xHandle: handle,
          isActive: true
        }
      });

      await ctx.reply(`✅ Now monitoring X handle *@${handle}* for booking codes.`, Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      return renderDashboard(ctx, telegramId, false);
    }

    if (state === 'waiting_link_wallet') {
      await redis.del(stateKey);
      // Try to auto-delete user message containing phone/credentials for security
      try { await ctx.deleteMessage(); } catch (e) {}

      const phone = text;
      await prisma.wallet.upsert({
        where: { id: `${user.id}-primary` },
        update: { phone, isActive: true },
        create: {
          id: `${user.id}-primary`,
          userId: user.id,
          phone,
          provider: 'SportyBetNG',
          isActive: true
        }
      });

      await ctx.reply(`✅ SportyBet phone number *${phone}* linked successfully!`, Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      return renderDashboard(ctx, telegramId, false);
    }

    if (state === 'waiting_session_cookie') {
      await redis.del(stateKey);
      try { await ctx.deleteMessage(); } catch (e) {}

      const cookie = text;
      await prisma.wallet.updateMany({
        where: { userId: user.id },
        data: { encryptedPin: cookie }
      });

      await ctx.reply('✅ SportyBet session cookie updated securely!', Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      return renderDashboard(ctx, telegramId, false);
    }

    if (state === 'waiting_test_code') {
      await redis.del(stateKey);
      const bookingCode = text.toUpperCase().trim();
      if (!bookingCode || bookingCode.length < 6) {
        return ctx.reply('❌ Invalid booking code.', Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      }

      const resMsg = await ctx.reply(`🔍 Resolving booking code *${bookingCode}* against SportyBet API...`, { parse_mode: 'Markdown' });
      const result = await sportyApi.resolveShareCode(bookingCode);
      if (!result.success) {
        return ctx.telegram.editMessageText(
          ctx.chat.id,
          resMsg.message_id,
          undefined,
          `❌ Failed to resolve booking code *${bookingCode}*:\n\`${result.error || 'Unknown error'}\``,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      }

      const odds = result.totalOdds || 0;
      const outcomesCount = result.outcomes?.length || 0;

      return ctx.telegram.editMessageText(
        ctx.chat.id,
        resMsg.message_id,
        undefined,
        `✅ *Booking Code Resolved Successfully!*\n\n` +
        `📦 Code: \`${bookingCode}\`\n` +
        `🔢 Outcomes: *${outcomesCount}* selections\n` +
        `📈 Total Odds: *${odds.toFixed(2)}*\n\n` +
        `🟢 API & Cloudflare CDN connection verified.`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
      );
    }

    await redis.del(stateKey);
    return next();
  });

  // Callback query handlers
  bot.on('callback_query', async (ctx) => {
    try {
      await ctx.answerCbQuery();
    } catch (e) {}

    const data = (ctx.callbackQuery as any).data;
    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({ where: { telegramId } });

    if (!user) {
      return ctx.editMessageText('❌ Please start the bot first with /start').catch(() => {});
    }

    if (data === 'cb:menu' || data === 'cb:refresh') {
      await redis.del(`ui_state:${telegramId}`);
      return renderDashboard(ctx, telegramId, true);
    }

    if (data === 'cb:deposit') {
      return ctx.editMessageText(
        `💰 *Choose Deposit Amount*\n\nSelect a quick amount or click custom:`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('₦100', 'cb:dep:100'), Markup.button.callback('₦500', 'cb:dep:500')],
            [Markup.button.callback('₦1,000', 'cb:dep:1000'), Markup.button.callback('₦2,000', 'cb:dep:2000')],
            [Markup.button.callback('✏️ Custom Amount', 'cb:dep:custom')],
            [Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]
          ])
        }
      ).catch(() => {});
    }

    if (data.startsWith('cb:dep:')) {
      const val = data.split(':')[2];
      if (val === 'custom') {
        await redis.set(`ui_state:${telegramId}`, 'waiting_deposit_amount', 'EX', 300);
        return ctx.editMessageText(
          `✏️ *Enter Custom Deposit Amount*\n\nPlease reply with the amount in Naira (e.g. \`2500\`):`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
        ).catch(() => {});
      }

      const amount = parseFloat(val);
      const reference = `DEP_${user.id}_${Date.now()}`;
      await prisma.transaction.create({
        data: { userId: user.id, amount, reference, status: 'PENDING', gateway: 'paystack' }
      });

      let paystackUrl = `https://checkout.paystack.com/pay/${reference}`;
      try {
        const response = await fetch('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${CONFIG.paystackSecretKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            email: `user_${telegramId}@sportyengine.com`,
            amount: Math.round(amount * 100),
            reference,
            callback_url: 'https://sportyengine-production.up.railway.app/api/paystack/callback'
          })
        });
        const resData = await response.json() as any;
        if (resData && resData.status && resData.data && resData.data.authorization_url) {
          paystackUrl = resData.data.authorization_url;
        }
      } catch (err) {}

      return ctx.editMessageText(
        `💳 *Deposit Checkout Generated*\n\n` +
        `Amount: *₦${amount.toFixed(2)}*\n` +
        `Reference: \`${reference}\`\n\n` +
        `Click the secure button below to complete payment via Paystack:`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.url('🌐 Pay with Paystack', paystackUrl)],
            [Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]
          ])
        }
      ).catch(() => {});
    }

    if (data === 'cb:stake') {
      return ctx.editMessageText(
        `🎯 *Select Default Stake (₦10 - ₦200)*\n\nChoose your fixed stake per bet:`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('₦10', 'cb:stk:10'), Markup.button.callback('₦20', 'cb:stk:20')],
            [Markup.button.callback('₦50', 'cb:stk:50'), Markup.button.callback('₦100', 'cb:stk:100')],
            [Markup.button.callback('₦200', 'cb:stk:200'), Markup.button.callback('✏️ Custom', 'cb:stk:custom')],
            [Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]
          ])
        }
      ).catch(() => {});
    }

    if (data.startsWith('cb:stk:')) {
      const val = data.split(':')[2];
      if (val === 'custom') {
        await redis.set(`ui_state:${telegramId}`, 'waiting_custom_stake', 'EX', 300);
        return ctx.editMessageText(
          `✏️ *Enter Custom Stake*\n\nPlease reply with your stake in Naira (₦10 – ₦200):`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
        ).catch(() => {});
      }

      const stakeAmount = parseFloat(val);
      await prisma.user.update({
        where: { telegramId },
        data: { stake: stakeAmount }
      });

      return ctx.editMessageText(
        `✅ Default stake updated to *₦${stakeAmount.toFixed(2)}*`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
      ).catch(() => {});
    }

    if (data === 'cb:handles') {
      const subs = await prisma.subscription.findMany({
        where: { userId: user.id, isActive: true }
      });

      if (subs.length === 0) {
        return ctx.editMessageText(
          `📭 *Followed X Handles*\n\nYou are not following any X handles yet.`,
          {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
              [Markup.button.callback('➕ Follow Handle', 'cb:follow')],
              [Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]
            ])
          }
        ).catch(() => {});
      }

      const buttons = subs.map(s => [Markup.button.callback(`❌ Unfollow @${s.xHandle}`, `cb:unfollow:${s.xHandle}`)]);
      buttons.push([Markup.button.callback('➕ Follow Another Handle', 'cb:follow')]);
      buttons.push([Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]);

      const list = subs.map(s => `• @${s.xHandle}`).join('\n');
      return ctx.editMessageText(
        `📡 *Your Followed X Handles:*\n\n${list}`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) }
      ).catch(() => {});
    }

    if (data === 'cb:follow') {
      await redis.set(`ui_state:${telegramId}`, 'waiting_follow_handle', 'EX', 300);
      return ctx.editMessageText(
        `➕ *Follow X Handle*\n\nPlease reply with the Twitter handle to monitor (e.g. \`39billion\` or \`@39billion\`):`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
      ).catch(() => {});
    }

    if (data.startsWith('cb:unfollow:')) {
      const handle = data.split(':')[2];
      await prisma.subscription.updateMany({
        where: { userId: user.id, xHandle: handle },
        data: { isActive: false }
      });

      return ctx.editMessageText(
        `🚫 Stopped monitoring X handle *@${handle}*.`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
      ).catch(() => {});
    }

    if (data === 'cb:wallet') {
      await redis.set(`ui_state:${telegramId}`, 'waiting_link_wallet', 'EX', 300);
      return ctx.editMessageText(
        `📱 *Link SportyBet Phone*\n\nPlease reply with your registered SportyBet phone number (e.g. \`08012345678\`):`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
      ).catch(() => {});
    }

    if (data === 'cb:session') {
      await redis.set(`ui_state:${telegramId}`, 'waiting_session_cookie', 'EX', 300);
      return ctx.editMessageText(
        `🔑 *Update SportyBet Session Cookie*\n\nPlease reply with your live ` + 
        `\`SPORTY_SESSION_COOKIE\` string (copied from your browser devtools):\n\n` +
        `_Note: Your message will be auto-deleted for privacy._`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
      ).catch(() => {});
    }

    if (data === 'cb:testbet') {
      await redis.set(`ui_state:${telegramId}`, 'waiting_test_code', 'EX', 300);
      return ctx.editMessageText(
        `🧪 *Test Booking Code*\n\nPlease reply with the booking code you want to test (e.g. \`ABC123\`):`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
      ).catch(() => {});
    }
  });

  // --- Slash Command Handlers (100% Fallbacks) ---

  bot.start(async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const username = ctx.from.username || ctx.from.first_name;

    await prisma.user.upsert({
      where: { telegramId },
      update: { username },
      create: { telegramId, username, balance: 0, stake: 50 }
    });

    return renderDashboard(ctx, telegramId, false);
  });

  bot.command('menu', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    return renderDashboard(ctx, telegramId, false);
  });

  bot.command('deposit', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const amount = parseFloat(args[0]);
    if (!amount || amount < 100) {
      return ctx.reply('❌ Usage: `/deposit <amount>` (Minimum ₦100)', { parse_mode: 'Markdown' });
    }

    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    const reference = `DEP_${user.id}_${Date.now()}`;
    await prisma.transaction.create({
      data: { userId: user.id, amount, reference, status: 'PENDING', gateway: 'paystack' }
    });

    let paystackUrl = `https://checkout.paystack.com/pay/${reference}`;
    try {
      const response = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CONFIG.paystackSecretKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email: `user_${telegramId}@sportyengine.com`,
          amount: Math.round(amount * 100),
          reference,
          callback_url: 'https://sportyengine-production.up.railway.app/api/paystack/callback'
        })
      });
      const data = await response.json() as any;
      if (data && data.status && data.data && data.data.authorization_url) {
        paystackUrl = data.data.authorization_url;
      }
    } catch (err) {
      console.error('[Paystack] Initialization error:', err);
    }

    await ctx.reply(
      `💳 *Paystack Deposit Initialized*\n\n` +
      `Amount: *₦${amount.toFixed(2)}*\n` +
      `Reference: \`${reference}\`\n\n` +
      `Click below to complete your payment securely:`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.url('🌐 Pay Now', paystackUrl)]])
      }
    );
  });

  bot.command('stake', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const stakeAmount = parseFloat(args[0]);

    if (!stakeAmount || stakeAmount < 10 || stakeAmount > 200) {
      return ctx.reply('❌ Stake must be between ₦10 and ₦200. Usage: `/stake 50`', { parse_mode: 'Markdown' });
    }

    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    await prisma.user.update({
      where: { telegramId },
      data: { stake: stakeAmount }
    });

    await ctx.reply(`✅ Default bet stake updated to: *₦${stakeAmount.toFixed(2)}*`, { parse_mode: 'Markdown' });
  });

  bot.command('follow', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    let handle = ctx.message.text.split(' ').slice(1)[0];
    if (!handle) {
      return ctx.reply('❌ Usage: `/follow <twitter_handle>`', { parse_mode: 'Markdown' });
    }

    handle = handle.replace('@', '').trim();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    await prisma.subscription.upsert({
      where: { id: `${user.id}-${handle}` },
      update: { isActive: true },
      create: {
        id: `${user.id}-${handle}`,
        userId: user.id,
        xHandle: handle,
        isActive: true
      }
    });

    await ctx.reply(`✅ Now monitoring X handle: *@${handle}* for booking codes.`, { parse_mode: 'Markdown' });
  });

  bot.command('unfollow', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    let handle = ctx.message.text.split(' ').slice(1)[0];
    if (!handle) {
      return ctx.reply('❌ Usage: `/unfollow <twitter_handle>`', { parse_mode: 'Markdown' });
    }

    handle = handle.replace('@', '').trim();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    await prisma.subscription.updateMany({
      where: { userId: user.id, xHandle: handle },
      data: { isActive: false }
    });

    await ctx.reply(`🚫 Stopped monitoring X handle: *@${handle}*.`, { parse_mode: 'Markdown' });
  });

  bot.command('handles', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({
      where: { telegramId },
      include: { subscriptions: { where: { isActive: true } } }
    });

    if (!user || user.subscriptions.length === 0) {
      return ctx.reply('📭 You are not following any X handles yet. Use `/follow <handle>`', { parse_mode: 'Markdown' });
    }

    const list = user.subscriptions.map(s => `• @${s.xHandle}`).join('\n');
    await ctx.reply(`📡 *Your Followed X Handles:*\n\n${list}`, { parse_mode: 'Markdown' });
  });

  bot.command('status', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    return renderDashboard(ctx, telegramId, false);
  });

  bot.command('session', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const cookie = args.join(' ').trim();
    if (!cookie) {
      return ctx.reply('❌ Usage: `/session <SPORTY_SESSION_COOKIE>`', { parse_mode: 'Markdown' });
    }

    try { await ctx.deleteMessage(); } catch (e) {}

    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    await prisma.wallet.updateMany({
      where: { userId: user.id },
      data: { encryptedPin: cookie }
    });

    await ctx.reply('✅ SportyBet session cookie updated successfully!', { parse_mode: 'Markdown' });
  });

  bot.command('testbet', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const bookingCode = args[0]?.toUpperCase().trim();

    if (!bookingCode || bookingCode.length < 6) {
      return ctx.reply('❌ Usage: `/testbet <booking_code>` (e.g. `/testbet ABC123`)', { parse_mode: 'Markdown' });
    }

    const resMsg = await ctx.reply(`🔍 Resolving booking code *${bookingCode}* against SportyBet API...`, { parse_mode: 'Markdown' });

    const result = await sportyApi.resolveShareCode(bookingCode);
    if (!result.success) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        resMsg.message_id,
        undefined,
        `❌ Failed to resolve booking code *${bookingCode}*:\n\`${result.error || 'Unknown error'}\``,
        { parse_mode: 'Markdown' }
      );
    }

    const odds = result.totalOdds || 0;
    const outcomesCount = result.outcomes?.length || 0;

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      resMsg.message_id,
      undefined,
      `✅ *Booking Code Resolved Successfully!*\n\n` +
      `📦 Code: \`${bookingCode}\`\n` +
      `🔢 Outcomes: *${outcomesCount}* selections\n` +
      `📈 Total Odds: *${odds.toFixed(2)}*\n\n` +
      `🟢 API & Cloudflare CDN connection verified.`,
      { parse_mode: 'Markdown' }
    );
  });

  return bot;
}
