import { Telegraf, Markup } from 'telegraf';
import { CONFIG, prisma } from './config.js';
import { sportyApi } from './services/sportyService.js';

export function setupBot(): Telegraf {
  if (!CONFIG.telegramToken) {
    console.warn('[Telegram] WARNING: TELEGRAM_BOT_TOKEN not set.');
  }

  const bot = new Telegraf(CONFIG.telegramToken);

  bot.start(async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const username = ctx.from.username || ctx.from.first_name;

    await prisma.user.upsert({
      where: { telegramId },
      update: { username },
      create: { telegramId, username, balance: 0, stake: 50 }
    });

    await ctx.reply(
      "⚽ *Welcome to SportyBet Auto-Bet Bot NG!*\n\n" +
      "We monitor X (Twitter) handles for SportyBet booking codes and automatically place bets with your isolated Naira wallet balance (₦10 – ₦200 fixed stake).\n\n" +
      "*Commands:*\n" +
      "/wallet <phone> <pin> — Link SportyBet account\n" +
      "/deposit <amount> — Fund wallet via Paystack\n" +
      "/stake <amount> — Set default stake (₦10-₦200)\n" +
      "/follow <handle> — Follow an X handle\n" +
      "/unfollow <handle> — Stop following an X handle\n" +
      "/handles — View your followed X handles\n" +
      "/status — Check your wallet balance & stats\n" +
      "/help — Show command guide",
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('help', async (ctx) => {
    await ctx.reply(
      "📖 *SportyBet Bot Guide*\n\n" +
      "1. *Link SportyBet Wallet:* `/wallet 08012345678 mypassword`\n" +
      "2. *Deposit Funds:* `/deposit 1000` (Paystack checkout link)\n" +
      "3. *Set Stake:* `/stake 100` (₦10 to ₦200 per bet)\n" +
      "4. *Follow X Handle:* `/follow sportybet_ng`\n" +
      "5. *Check Status:* `/status`",
      { parse_mode: 'Markdown' }
    );
  });

  // /wallet <phone> <pin>
  bot.command('wallet', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    if (args.length < 2) {
      return ctx.reply('❌ Usage: `/wallet <phone> <pin>`', { parse_mode: 'Markdown' });
    }

    const [phone, pin] = args;
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    await prisma.wallet.upsert({
      where: { id: `${user.id}-sporty` },
      update: { phone, encryptedPin: pin, isActive: true },
      create: {
        id: `${user.id}-sporty`,
        userId: user.id,
        provider: 'SportyBetNG',
        phone,
        encryptedPin: pin,
        isActive: true
      }
    });

    await ctx.reply(`✅ SportyBet wallet linked successfully for phone: *${phone}*`, { parse_mode: 'Markdown' });
  });

  // /deposit <amount>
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
      data: {
        userId: user.id,
        amount,
        reference,
        status: 'PENDING',
        gateway: 'paystack'
      }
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
      `💳 *Deposit Naira Wallet*\n\n` +
      `Amount: ₦${amount.toFixed(2)}\n` +
      `Reference: \`${reference}\`\n\n` +
      `Click below to complete payment via Paystack:`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.url('Pay with Paystack', paystackUrl)]
        ])
      }
    );
  });

  // /stake <amount>
  bot.command('stake', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const stakeAmount = parseFloat(args[0]);

    if (!stakeAmount || stakeAmount < 10 || stakeAmount > 200) {
      return ctx.reply('❌ Stake must be between ₦10 and ₦200. Usage: `/stake 50`', { parse_mode: 'Markdown' });
    }

    await prisma.user.update({
      where: { telegramId },
      data: { stake: stakeAmount }
    });

    await ctx.reply(`✅ Default bet stake updated to: *₦${stakeAmount.toFixed(2)}*`, { parse_mode: 'Markdown' });
  });

  // /follow <handle>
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

  // /unfollow <handle>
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

  // /handles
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

  // /status
  bot.command('status', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({
      where: { telegramId },
      include: { wallets: true, subscriptions: { where: { isActive: true } }, bets: { take: 5, orderBy: { createdAt: 'desc' } } }
    });

    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    const wallet = user.wallets[0];
    const balanceNum = Number(user.balance);
    const stakeNum = Number(user.stake);

    await ctx.reply(
      `📊 *Your Account Status*\n\n` +
      `💰 Wallet Balance: *₦${balanceNum.toFixed(2)}*\n` +
      `🎯 Default Stake: *₦${stakeNum.toFixed(2)}*\n` +
      `📱 SportyBet Phone: *${wallet?.phone || 'Not Linked'}*\n` +
      `📡 Followed Handles: *${user.subscriptions.length}*\n` +
      `🎲 Total Bets Placed: *${user.bets.length}*\n\n` +
      `🟢 Engine Status: *Active & Polling*`,
      { parse_mode: 'Markdown' }
    );
  });

  // /session <cookie>
  bot.command('session', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const cookie = args.join(' ').trim();
    if (!cookie) {
      return ctx.reply('❌ Usage: `/session <SPORTY_SESSION_COOKIE>`', { parse_mode: 'Markdown' });
    }

    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    await prisma.wallet.updateMany({
      where: { userId: user.id },
      data: { encryptedPin: cookie } // storing session cookie in encryptedPin field for live API auth
    });

    await ctx.reply('✅ SportyBet session cookie updated successfully!', { parse_mode: 'Markdown' });
  });

  // /testbet <booking_code> (Admin-only or user test)
  bot.command('testbet', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const bookingCode = args[0]?.toUpperCase().trim();

    if (!bookingCode || bookingCode.length < 6) {
      return ctx.reply('❌ Usage: `/testbet <booking_code>` (e.g. `/testbet ABC123`)', { parse_mode: 'Markdown' });
    }

    await ctx.reply(`🔍 Resolving booking code *${bookingCode}* against SportyBet API...`, { parse_mode: 'Markdown' });

    const result = await sportyApi.resolveShareCode(bookingCode);
    if (!result.success) {
      return ctx.reply(`❌ Failed to resolve booking code *${bookingCode}*:\n\`${result.error || 'Unknown error'}\``, { parse_mode: 'Markdown' });
    }

    const odds = result.totalOdds || 0;
    const outcomesCount = result.outcomes?.length || 0;

    await ctx.reply(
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
