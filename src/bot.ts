import { Telegraf, Markup } from 'telegraf';
import { CONFIG, prisma, redis } from './config.js';
import { sportyApi, encryptPassword } from './services/sportyService.js';

// Unified helper to check if user is admin
export function isAdminUser(user: { role?: string | null; telegramId?: string | null } | null, telegramId?: string): boolean {
  const tId = telegramId || user?.telegramId || undefined;
  if (tId && CONFIG.adminTelegramIds.includes(tId)) return true;
  if (user?.role === 'ADMIN') return true;
  return false;
}

// Unified entitlement helper

export function hasActiveAccess(user: { role?: string | null; telegramId?: string | null; isBlocked?: boolean | null; isFreePass?: boolean | null; subscriptionExpiresAt?: Date | null } | null, telegramId?: string): boolean {
  if (!user || user.isBlocked) return false;
  const tId = telegramId || user.telegramId || undefined;
  if (isAdminUser(user, tId)) return true;
  if (user.isFreePass) return true;
  if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > new Date()) return true;
  return false;
}

export function hasActiveSubscription(user: { role?: string | null; telegramId?: string | null; isBlocked?: boolean | null; isFreePass?: boolean | null; subscriptionExpiresAt?: Date | null } | null, telegramId?: string): boolean {
  if (!user || user.isBlocked) return false;
  const tId = telegramId || user.telegramId || undefined;
  if (isAdminUser(user, tId)) return true;
  if (user.isFreePass) return true;
  if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > new Date()) return true;
  return false;
}

export function setupBot(): Telegraf {
  if (!CONFIG.telegramToken) {
    console.warn('[Telegram] WARNING: TELEGRAM_BOT_TOKEN not set.');
  }

  const bot = new Telegraf(CONFIG.telegramToken);

  // Strict access control middleware
  bot.use(async (ctx: any, next: any) => {
    try {
      const from = ctx.from;
      if (!from) return next();
      const telegramId = from.id.toString();

      let user = await prisma.user.findUnique({ where: { telegramId } });
      if (!user) {
        user = await prisma.user.create({
          data: {
            telegramId,
            username: from.username || null,
            role: CONFIG.adminTelegramIds.includes(telegramId) ? "ADMIN" : "USER"
          }
        });
      }

      const active = hasActiveAccess(user, telegramId);
      const msgText = ctx.message?.text || "";
      const cbData = ctx.callbackQuery?.data || "";

      const isStartCmd = msgText.startsWith("/start");
      const isSubCb = cbData === "cb:subscribe" || cbData.startsWith("cb:pay:") || cbData === "cb:verify_pay";

      if (!active && !isStartCmd && !isSubCb) {
        await redis.del(`ui_state:${telegramId}`).catch(() => {});

        const lockedText = 
          `🔒 *Access Locked - Subscription Required*\n\n` +
          `Your Telegram ID: \`${telegramId}\`\n` +
          `Pass Status: 🔒 Locked (Subscription Required)\n\n` +
          `To use the SportyBet Auto-Bet Engine, please subscribe for ₦1,000 / 30 days.`;

        const lockedKeyboard = Markup.inlineKeyboard([
          [Markup.button.callback("💳 Subscribe / Renew (₦1k/30d)", "cb:subscribe")]
        ]);

        if (ctx.callbackQuery) {
          await ctx.answerCbQuery("❌ Subscription required!").catch(() => {});
          return ctx.editMessageText(lockedText, { parse_mode: "Markdown", ...lockedKeyboard }).catch(() => {
            return ctx.reply(lockedText, { parse_mode: "Markdown", ...lockedKeyboard });
          });
        }

        return ctx.reply(lockedText, { parse_mode: "Markdown", ...lockedKeyboard });
      }

      return next();
    } catch (err) {
      return next();
    }
  });

  // Helper to render main dashboard view & keyboard
  async function renderDashboard(ctx: any, telegramId: string, isEdit = false) {
    const user = await prisma.user.findUnique({
      where: { telegramId },
      include: { wallets: true, subscriptions: { where: { isActive: true } } }
    });

    if (!user) {
      const msg = '❌ Please start the bot first with /start';
      if (isEdit) {
        return ctx.editMessageText(msg).catch(() => {});
      }
      return ctx.reply(msg);
    }

    const wallet = user.wallets[0];
    const stakeNum = Number(user.stake);
    const sessionActive = wallet && wallet.encryptedPin && wallet.encryptedPin.length > 20;

    const userIsAdmin = isAdminUser(user, telegramId);

    // Subscription status calculation
    let passStatus = '⛔ Inactive / Expired';
    if (userIsAdmin) {
      passStatus = '👑 Admin (Free Access)';
    } else if (user.isFreePass) {
      passStatus = '🆓 Free Pass (Active)';
    } else if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > new Date()) {
      const expStr = new Date(user.subscriptionExpiresAt).toISOString().split('T')[0];
      passStatus = `✅ Active (expires ${expStr})`;
    }

    const text = 
      `⚽ *Road To Milli - SportyBet Auto-Bet Engine*\n\n` +
      `👤 User: *@${user.username || telegramId}*\n` +
      `💎 Pass Status: *${passStatus}*\n` +
      `🎯 Default Stake: *₦${stakeNum.toFixed(2)}* per bet\n` +
      `🎛️ Flex Preference: *${user.flexMode ? '🟢 ON' : '🔴 OFF'}*\n` +
      `📱 SportyBet Phone: *${wallet?.phone || 'Not Linked'}*\n` +
      `🔑 Session Status: *${sessionActive ? '🟢 Active' : '🔴 Missing / Expired'}*\n` +
      `📡 Followed Handles: *${user.subscriptions.length}*\n` +
      `🎲 Total Bets Placed: *${user.totalBetsPlaced}*\n` +
      `🟢 Engine Status: *Active & Polling*\n`;

    const keyboardRows = [
      [Markup.button.callback('💎 Subscribe / Renew (₦1k/30d)', 'cb:subscribe')],
      [Markup.button.callback('🎯 Set Stake', 'cb:stake'), Markup.button.callback(user.flexMode ? '🎛️ Flex: ON' : '🎛️ Flex: OFF', 'cb:toggleflex')],
      [Markup.button.callback('📡 Handles', 'cb:handles'), Markup.button.callback('➕ Follow Handle', 'cb:follow')],
      [Markup.button.callback('📱 Link Phone', 'cb:wallet'), Markup.button.callback('🔑 Update Session', 'cb:session')],
      [Markup.button.callback('🔐 Link Credentials (Auto-Login)', 'link_credentials')],
      ...(user.sportyPhone || (wallet && (wallet.phone || wallet.encryptedPin)) ? [[Markup.button.callback('🚪 Logout Account', 'logout_sporty_prompt')]] : []),
      [Markup.button.callback('🧪 Test Code', 'cb:testbet'), Markup.button.callback('❓ Help & Guide', 'cb:help')],
      [Markup.button.callback('🔄 Refresh Status', 'cb:refresh')]
    ];

    if (userIsAdmin) {
      keyboardRows.unshift([Markup.button.callback('🛡️ Admin Control Panel', 'cb:admin:home')]);
    }

    const keyboard = Markup.inlineKeyboard(keyboardRows);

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

    const userIsAdmin = isAdminUser(user, telegramId);

    // Admin Broadcast text capture
    if (state === 'waiting_broadcast_msg' && userIsAdmin) {
      await redis.del(stateKey);
      const allUsers = await prisma.user.findMany({ select: { telegramId: true } });
      let sentCount = 0;
      let failCount = 0;

      for (const u of allUsers) {
        try {
          await bot.telegram.sendMessage(u.telegramId, `📢 *Announcement*\n\n${text}`, { parse_mode: 'Markdown' });
          sentCount++;
        } catch (e) {
          failCount++;
        }
      }

      return ctx.reply(
        `📢 *Broadcast Complete*\n\nSuccessfully sent to *${sentCount}* users (Failed: ${failCount}).`,
        Markup.inlineKeyboard([[Markup.button.callback('🛡️ Admin Home', 'cb:admin:home')]])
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

    if (state === 'AWAITING_AUTO_LOGIN') {
      await redis.del(stateKey);
      try { await ctx.deleteMessage(); } catch (e) {}

      let phone = '';
      let rawPassword = '';
      const trimmedText = text.trim();

      if (trimmedText.includes(':')) {
        const parts = trimmedText.split(':');
        phone = parts[0].trim();
        rawPassword = parts.slice(1).join(':').trim();
      } else {
        phone = user.sportyPhone || '';
        rawPassword = trimmedText;
      }

      if (!phone || !rawPassword) {
        return ctx.reply(
          '❌ Invalid format. Please send your phone and password separated by a colon (e.g. `09138972820:YourPassword`).',
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      }

      const encPassword = encryptPassword(rawPassword);

      await prisma.user.update({
        where: { id: user.id },
        data: {
          sportyPhone: phone,
          sportyPasswordEnc: encPassword,
          sessionUpdatedAt: new Date()
        }
      });

      await prisma.wallet.upsert({
        where: { id: `${user.id}-primary` },
        update: {
          phone,
          sportyPhone: phone,
          sportyPasswordEnc: encPassword,
          sessionUpdatedAt: new Date(),
          isActive: true
        },
        create: {
          id: `${user.id}-primary`,
          userId: user.id,
          phone,
          sportyPhone: phone,
          sportyPasswordEnc: encPassword,
          sessionUpdatedAt: new Date(),
          provider: 'SportyBetNG',
          isActive: true
        }
      });

      const waitMsg = await ctx.reply('🔐 Saving credentials & activating bot-owned session with SportyBet...');
      try {
        await sportyApi.autoLoginSportyBet({ id: user.id, sportyPhone: phone, sportyPasswordEnc: encPassword });
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          '✅ Auto-login credentials saved & bot session activated for \`' + phone + '\`! You can continue using SportyBet normally on your phone.',
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      } catch (loginErr: any) {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          '⚠️ Credentials saved securely for \`' + phone + '\`, but auto-login activation encountered an alert: \`' + loginErr.message + '\`. Auto-login will retry automatically on the next cycle.',
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      }
      return renderDashboard(ctx, telegramId, false);
    }

    if (state === 'waiting_session_cookie') {
      await redis.del(stateKey);
      try { await ctx.deleteMessage(); } catch (e) {}

      const cookie = text.replace(/^\/session\s+/i, '').replace(/^cookie:\s*/i, '').trim();
      await prisma.wallet.updateMany({
        where: { userId: user.id },
        data: { encryptedPin: cookie, sessionUpdatedAt: new Date() }
      });

      await ctx.reply('✅ SportyBet session cookie updated securely!', Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]));
      return renderDashboard(ctx, telegramId, false);
    }

    if (state === 'waiting_link_creds') {
      await redis.del(stateKey);
      try { await ctx.deleteMessage(); } catch (e) {}

      const parts = text.trim().split(/\s+/);
      if (parts.length < 2) {
        return ctx.reply(
          "❌ Invalid format. Please send your phone and password separated by space:\n`08012345678 MyPassword`",
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      }

      const phone = parts[0].trim();
      const rawPassword = parts.slice(1).join(' ').trim();
      const encPassword = encryptPassword(rawPassword);

      await prisma.user.update({
        where: { id: user.id },
        data: {
          sportyPhone: phone,
          sportyPasswordEnc: encPassword,
          sessionUpdatedAt: new Date()
        }
      });

      await prisma.wallet.upsert({
        where: { id: `${user.id}-primary` },
        update: {
          phone,
          sportyPhone: phone,
          sportyPasswordEnc: encPassword,
          sessionUpdatedAt: new Date(),
          isActive: true
        },
        create: {
          id: `${user.id}-primary`,
          userId: user.id,
          phone,
          sportyPhone: phone,
          sportyPasswordEnc: encPassword,
          sessionUpdatedAt: new Date(),
          provider: 'SportyBetNG',
          isActive: true
        }
      });

      const waitMsg = await ctx.reply("🔐 Testing auto-login with SportyBet servers...");
      try {
        const freshCookie = await sportyApi.autoLoginSportyBet({ id: user.id, sportyPhone: phone, sportyPasswordEnc: encPassword });
        await prisma.wallet.updateMany({
          where: { userId: user.id },
          data: { encryptedPin: freshCookie, sessionUpdatedAt: new Date() }
        });
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          "✅ *SportyBet Credentials Linked & Logged In!*\nYour account session will now auto-renew automatically.",
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      } catch (err: any) {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          `⚠️ Credentials saved securely, but auto-login encountered an alert:\n*${err.message}*\n\nYou can also update your session cookie manually anytime.`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      }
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
        try {
          return await ctx.telegram.editMessageText(
            ctx.chat.id,
            resMsg.message_id,
            undefined,
            `❌ Failed to resolve booking code *${bookingCode}*:\n\`${result.error || 'Unknown error'}\``,
            { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
          );
        } catch (e) {
          return await ctx.telegram.editMessageText(
            ctx.chat.id,
            resMsg.message_id,
            undefined,
            `❌ Failed to resolve booking code ${bookingCode}:\n${result.error || 'Unknown error'}`,
            Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]])
          );
        }
      }

      const odds = result.totalOdds || 0;
      const outcomesCount = result.outcomes?.length || 0;

      // Find user wallet and session
      const fullUser = await prisma.user.findUnique({
        where: { telegramId },
        include: { wallets: true }
      });

      const wallet = fullUser?.wallets[0];
      if (!wallet || (!wallet.encryptedPin && !wallet.sessionData)) {
        try {
          return await ctx.telegram.editMessageText(
            ctx.chat.id,
            resMsg.message_id,
            undefined,
            `✅ *Booking Code Resolved Successfully!*\n\n` +
            `📦 Code: \`${bookingCode}\`\n` +
            `🔢 Outcomes: *${outcomesCount}* selections\n` +
            `📈 Total Odds: *${odds.toFixed(2)}*\n\n` +
            `⚠️ *Test order not placed:* No active SportyBet session cookie linked. Use \`/session <cookie>\` first.`,
            { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
          );
        } catch (e) {
          return await ctx.telegram.editMessageText(
            ctx.chat.id,
            resMsg.message_id,
            undefined,
            `✅ Booking Code Resolved Successfully!\n\n` +
            `📦 Code: ${bookingCode}\n` +
            `🔢 Outcomes: ${outcomesCount} selections\n` +
            `📈 Total Odds: ${odds.toFixed(2)}\n\n` +
            `⚠️ Test order not placed: No active SportyBet session cookie linked. Use /session <cookie> first.`,
            Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]])
          );
        }
      }

      const stakeNum = Number(fullUser.stake || 50);
      const sessionCookie = wallet.encryptedPin || wallet.sessionData || '';

      // Place actual test order
      const orderResult = await sportyApi.placeOrder({
        bookingCode,
        stake: stakeNum,
        phone: wallet.phone || '',
        sessionToken: sessionCookie,
        preferFlex: fullUser.flexMode
      });

      if (!orderResult.success) {
        try {
          return await ctx.telegram.editMessageText(
            ctx.chat.id,
            resMsg.message_id,
            undefined,
            `❌ *Test Bet Placement Failed*\n\n` +
            `📦 Code: \`${bookingCode}\`\n` +
            `📈 Odds: *${odds.toFixed(2)}*\n` +
            `🛑 SportyBet Error: \`${orderResult.error || 'Order rejected by API'}\``,
            { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
          );
        } catch (e) {
          return await ctx.telegram.editMessageText(
            ctx.chat.id,
            resMsg.message_id,
            undefined,
            `❌ Test Bet Placement Failed\n\n` +
            `📦 Code: ${bookingCode}\n` +
            `📈 Odds: ${odds.toFixed(2)}\n` +
            `🛑 SportyBet Error: ${orderResult.error || 'Order rejected by API'}`,
            Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]])
          );
        }
      }

      // Record BetRecord & Bet
      await prisma.$transaction([
        prisma.betRecord.create({
          data: {
            userId: fullUser.id,
            bookingCode,
            handle: 'test-command',
            stake: stakeNum,
            status: 'PLACED',
            sportyBetRef: orderResult.orderId
          }
        }),
        prisma.bet.create({
          data: {
            userId: fullUser.id,
            bookingCode,
            stake: stakeNum,
            potentialWin: stakeNum * odds,
            status: 'PLACED',
            sportyOrderId: orderResult.orderId
          }
        })
      ]);

      try {
        return await ctx.telegram.editMessageText(
          ctx.chat.id,
          resMsg.message_id,
          undefined,
          `✅ *Test Bet Placed Successfully!*\n\n` +
          `📦 Code: \`${bookingCode}\`\n` +
          `📈 Total Odds: *${odds.toFixed(2)}*\n` +
          `💵 Stake: *₦${stakeNum.toFixed(2)}*\n` +
          `🏆 Potential Win: *₦${(stakeNum * odds).toFixed(2)}*\n` +
          `🆔 Order ID: \`${orderResult.orderId}\``,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]]) }
        );
      } catch (e) {
        return await ctx.telegram.editMessageText(
          ctx.chat.id,
          resMsg.message_id,
          undefined,
          `✅ Test Bet Placed Successfully!\n\n` +
          `📦 Code: ${bookingCode}\n` +
          `📈 Total Odds: ${odds.toFixed(2)}\n` +
          `💵 Stake: ₦${stakeNum.toFixed(2)}\n` +
          `🏆 Potential Win: ₦${(stakeNum * odds).toFixed(2)}\n` +
          `🆔 Order ID: ${orderResult.orderId}`,
          Markup.inlineKeyboard([[Markup.button.callback('🏠 Main Menu', 'cb:menu')]])
        );
      }
    }

    await redis.del(stateKey);
    return next();
  });

  bot.action('logout_sporty_prompt', async (ctx) => {
    try {
      await ctx.answerCbQuery();
    } catch (e) {}

    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({
      where: { telegramId },
      include: { wallets: true }
    });
    if (!user) {
      return ctx.editMessageText('❌ Please start the bot first with /start').catch(() => {});
    }

    const linkedPhone = user.sportyPhone || user.wallets[0]?.phone || 'Linked Account';

    return ctx.editMessageText(
      '🚪 *Logout SportyBet Account*\n\nAre you sure you want to log out and unlink your SportyBet account (`' + linkedPhone + '`)?\n\n_Auto-betting will pause until you link an account again._',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Yes, Logout & Unlink', 'logout_sporty_confirm')],
          [Markup.button.callback('❌ Cancel', 'cb:menu')]
        ])
      }
    ).catch(() => {});
  });

  bot.action('logout_sporty_confirm', async (ctx) => {
    try {
      await ctx.answerCbQuery();
    } catch (e) {}

    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) {
      return ctx.editMessageText('❌ Please start the bot first with /start').catch(() => {});
    }

    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: {
          sportyPhone: null,
          sportyPasswordEnc: null,
          deviceId: null,
          sessionUpdatedAt: null
        }
      }),
      prisma.wallet.updateMany({
        where: { userId: user.id },
        data: {
          encryptedPin: null,
          sessionData: null,
          sportyPhone: null,
          sportyPasswordEnc: null,
          deviceId: null,
          sessionUpdatedAt: null,
          phone: null
        }
      })
    ]);

    await ctx.reply(
      '✅ SportyBet account logged out and unlinked. Auto-betting is now paused.',
      { parse_mode: 'Markdown' }
    ).catch(() => {});

    return renderDashboard(ctx, telegramId, false);
  });

  // Link credentials action (auto-login flow)
  bot.action('link_credentials', async (ctx) => {
    try {
      await ctx.answerCbQuery();
    } catch (e) {}

    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) {
      return ctx.editMessageText('❌ Please start the bot first with /start').catch(() => {});
    }

    await redis.set(`ui_state:${telegramId}`, 'AWAITING_AUTO_LOGIN', 'EX', 300);

    const sportyPhone = user.sportyPhone || '';
    if (sportyPhone) {
      return ctx.editMessageText(
        `🔐 *Link Auto-Login Credentials*\n\nYour linked phone is \`${sportyPhone}\`.\nReply with your *SportyBet password* (or send \`phone:password\` to use a different number).\n\n_Your message will be deleted immediately for privacy._`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
      ).catch(() => {});
    } else {
      return ctx.editMessageText(
        `🔐 *Link Auto-Login Credentials*\n\nReply with your SportyBet phone and password separated by a colon (e.g. \`09138972820:YourPassword\`).\n\n_Your message will be deleted immediately for privacy._`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:menu')]]) }
      ).catch(() => {});
    }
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

    const userIsAdmin = isAdminUser(user, telegramId);

    // --- Admin Callbacks ---
    if (data.startsWith('cb:admin:')) {
      if (!userIsAdmin) {
        return ctx.editMessageText('❌ Unauthorized admin action.').catch(() => {});
      }

      if (data === 'cb:admin:home') {
        const totalUsers = await prisma.user.count();
        const freePassUsers = await prisma.user.count({ where: { isFreePass: true } });
        const blockedUsers = await prisma.user.count({ where: { isBlocked: true } });
        const now = new Date();
        const paidSubs = await prisma.user.count({ where: { subscriptionExpiresAt: { gt: now } } });
        const totalBets = await prisma.betRecord.count();
        const wonBets = await prisma.betRecord.count({ where: { status: 'WON' } });

        return ctx.editMessageText(
          `🛡️ *Admin Control Panel*\n\n` +
          `👥 Total Users: *${totalUsers}*\n` +
          `💎 Active Paid Subs: *${paidSubs}*\n` +
          `🆓 Free Pass Users: *${freePassUsers}*\n` +
          `🚫 Blocked Users: *${blockedUsers}*\n` +
          `🎲 Total Bets Placed: *${totalBets}*\n` +
          `🏆 WON Bets: *${wonBets}*\n`,
          {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
              [Markup.button.callback('👥 Manage Users', 'cb:admin:users:0'), Markup.button.callback('🏆 Track Wins', 'cb:admin:wins:0')],
              [Markup.button.callback('📢 Broadcast', 'cb:admin:broadcast'), Markup.button.callback('🏠 Main Menu', 'cb:menu')]
            ])
          }
        ).catch(() => {});
      }

      if (data.startsWith('cb:admin:users:')) {
        const page = parseInt(data.split(':')[3] || '0', 10);
        const pageSize = 5;
        const users = await prisma.user.findMany({
          skip: page * pageSize,
          take: pageSize,
          orderBy: { createdAt: 'desc' },
          include: { wallets: true }
        });
        const total = await prisma.user.count();

        const buttons = users.map(u => [
          Markup.button.callback(
            `@${u.username || u.telegramId.substring(0, 6)} (${isAdminUser(u, u.telegramId) ? 'Admin' : u.isFreePass ? 'Free' : u.isBlocked ? 'Blocked' : 'User'})`,
            `cb:admin:user:${u.id}`
          )
        ]);

        const paginationRow = [];
        if (page > 0) paginationRow.push(Markup.button.callback('⬅️ Prev', `cb:admin:users:${page - 1}`));
        if ((page + 1) * pageSize < total) paginationRow.push(Markup.button.callback('Next ➡️', `cb:admin:users:${page + 1}`));
        if (paginationRow.length > 0) buttons.push(paginationRow);

        buttons.push([Markup.button.callback('🛡️ Admin Home', 'cb:admin:home')]);

        return ctx.editMessageText(
          `👥 *Manage Users (Page ${page + 1})*\nClick a user to inspect or modify entitlements:`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) }
        ).catch(() => {});
      }

      if (data.startsWith('cb:admin:user:')) {
        const targetUserId = data.split(':')[3];
        const target = await prisma.user.findUnique({
          where: { id: targetUserId },
          include: { wallets: true }
        });

        if (!target) return ctx.editMessageText('❌ User not found.');

        const now = new Date();
        const hasSub = target.subscriptionExpiresAt && new Date(target.subscriptionExpiresAt) > now;
        const targetIsAdmin = isAdminUser(target, target.telegramId);

        return ctx.editMessageText(
          `👤 *User Details*\n\n` +
          `Telegram ID: \`${target.telegramId}\`\n` +
          `Username: @${target.username || 'N/A'}\n` +
          `Role: *${targetIsAdmin ? 'ADMIN' : 'USER'}*\n` +
          `Balance: ₦${Number(target.balance).toFixed(2)}\n` +
          `Stake: ₦${Number(target.stake).toFixed(2)}\n` +
          `Free Pass: *${target.isFreePass ? 'YES' : 'NO'}*\n` +
          `Blocked: *${target.isBlocked ? 'YES' : 'NO'}*\n` +
          `Subscription Active: *${hasSub ? 'YES' : 'NO'}*\n` +
          `Total Bets: *${target.totalBetsPlaced}*`,
          {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
              [
                Markup.button.callback(target.isFreePass ? '🚫 Revoke Free Pass' : '🆓 Grant Free Pass', `cb:admin:action:free:${target.id}`),
                Markup.button.callback(target.isBlocked ? '✅ Unblock' : '🚫 Block', `cb:admin:action:block:${target.id}`)
              ],
              [Markup.button.callback('➕ Grant +30d Pass', `cb:admin:action:pass30:${target.id}`)],
              [Markup.button.callback('⬅️ Back to Users', 'cb:admin:users:0')]
            ])
          }
        ).catch(() => {});
      }

      if (data.startsWith('cb:admin:action:')) {
        const parts = data.split(':');
        const action = parts[3];
        const targetUserId = parts[4];
        const target = await prisma.user.findUnique({ where: { id: targetUserId } });

        if (target) {
          if (action === 'free') {
            await prisma.user.update({ where: { id: targetUserId }, data: { isFreePass: !target.isFreePass } });
          } else if (action === 'block') {
            await prisma.user.update({ where: { id: targetUserId }, data: { isBlocked: !target.isBlocked } });
          } else if (action === 'pass30') {
            const currentExpiry = target.subscriptionExpiresAt ? new Date(target.subscriptionExpiresAt).getTime() : Date.now();
            const baseTime = Math.max(Date.now(), currentExpiry);
            const newExpiry = new Date(baseTime + 30 * 24 * 60 * 60 * 1000);
            await prisma.user.update({
              where: { id: targetUserId },
              data: { subscriptionPlan: 'MONTHLY_1000', subscriptionExpiresAt: newExpiry }
            });
          }
        }

        return ctx.editMessageText('✅ User entitlement updated successfully.', Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back to Users', 'cb:admin:users:0')]])).catch(() => {});
      }

      if (data.startsWith('cb:admin:wins:')) {
        const page = parseInt(data.split(':')[3] || '0', 10);
        const pageSize = 5;
        const records = await prisma.betRecord.findMany({
          skip: page * pageSize,
          take: pageSize,
          orderBy: { createdAt: 'desc' },
          include: { user: true }
        });

        const buttons = records.map(r => [
          Markup.button.callback(
            `[${r.status}] Code ${r.bookingCode} (@${r.handle})`,
            `cb:admin:betdetail:${r.id}`
          )
        ]);
        buttons.push([Markup.button.callback('🛡️ Admin Home', 'cb:admin:home')]);

        return ctx.editMessageText(
          `🏆 *Track Wins & Bets (Page ${page + 1})*\nSelect a bet to mark WON / LOST:`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) }
        ).catch(() => {});
      }

      if (data.startsWith('cb:admin:betdetail:')) {
        const betId = data.split(':')[3];
        const bet = await prisma.betRecord.findUnique({ where: { id: betId }, include: { user: true } });
        if (!bet) return ctx.editMessageText('❌ Bet record not found.');

        return ctx.editMessageText(
          `📦 *Bet Record Details*\n\n` +
          `User: @${bet.user.username || bet.user.telegramId}\n` +
          `Booking Code: \`${bet.bookingCode}\`\n` +
          `Handle: @${bet.handle}\n` +
          `Stake: ₦${bet.stake}\n` +
          `Status: *${bet.status}*\n` +
          `SportyRef: \`${bet.sportyBetRef || 'N/A'}\``,
          {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
              [
                Markup.button.callback('✅ Mark WON', `cb:admin:betstatus:${bet.id}:WON`),
                Markup.button.callback('❌ Mark LOST', `cb:admin:betstatus:${bet.id}:LOST`)
              ],
              [Markup.button.callback('⬅️ Back to Wins', 'cb:admin:wins:0')]
            ])
          }
        ).catch(() => {});
      }

      if (data.startsWith('cb:admin:betstatus:')) {
        const parts = data.split(':');
        const betId = parts[3];
        const newStatus = parts[4];
        await prisma.betRecord.update({ where: { id: betId }, data: { status: newStatus } });

        return ctx.editMessageText(`✅ Bet marked as *${newStatus}*.`, Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back to Wins', 'cb:admin:wins:0')]])).catch(() => {});
      }

      if (data === 'cb:admin:broadcast') {
        await redis.set(`ui_state:${telegramId}`, 'waiting_broadcast_msg', 'EX', 300);
        return ctx.editMessageText(
          `📢 *Broadcast Announcement*\n\nPlease reply with the broadcast message text to send to all users:`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cb:admin:home')]]) }
        ).catch(() => {});
      }
    }

    // --- Standard User Callbacks ---
    if (data === 'cb:menu' || data === 'cb:refresh') {
      await redis.del(`ui_state:${telegramId}`);
      return renderDashboard(ctx, telegramId, true);
    }

    if (data === 'cb:help') {
      return ctx.editMessageText(
        `❓ *Road To Milli - Help & Guide*\n\n` +
        `Welcome to *Road To Milli*, the ultimate multi-user automated SportyBet betting engine!\n\n` +
        `1️⃣ *How It Works:*\n` +
        `The engine monitors followed X (Twitter) tipster handles in real-time for SportyBet booking codes and automatically places bets on your behalf.\n\n` +
        `2️⃣ *Two Separate Things (Important):*\n` +
        `• *Bot Subscription Pass:* Costs *₦1,000 / 30 days* (default) and unlocks automated betting access on the bot.\n` +
        `• *SportyBet Account & Stake:* Your actual bet stakes (set via *Default Stake* at *₦10–₦200* per bet) are placed using your own SportyBet NG account balance. Bet stakes are *never* deducted from your subscription pass.\n\n` +
        `3️⃣ *Getting Started Guide:*\n` +
        `• *Link Phone:* Connect your SportyBet registered phone number.\n` +
        `• *Update Session:* Provide your live \`SPORTY_SESSION_COOKIE\` from browser devtools to authenticate automated bets.\n` +
        `• *Follow Handles:* Add X tipster handles (e.g. \`39billion\`).\n` +
        `• *Set Stake:* Choose your preferred stake amount (₦10–₦200).\n` +
        `• *Subscribe / Renew:* Keep your 30-day pass active.\n\n` +
        `_Note: Current subscription pricing (₦1,000 / 30 days) is subject to change in the future._`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]])
        }
      ).catch(() => {});
    }

    if (data === 'cb:subscribe') {
      const amount = 1000;
      const reference = `SUB_${user.id}_${Date.now()}`;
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
            callback_url: 'https://sportyengine-production.up.railway.app/api/paystack/callback',
            metadata: { telegramId, plan: 'MONTHLY_1000', days: 30 }
          })
        });
        const resData = await response.json() as any;
        if (resData && resData.status && resData.data && resData.data.authorization_url) {
          paystackUrl = resData.data.authorization_url;
        }
      } catch (err) {}

      return ctx.editMessageText(
        `💎 *Monthly Pass Checkout (₦1,000 / 30 Days)*\n\n` +
        `Reference: \`${reference}\`\n\n` +
        `Click below to subscribe or renew your 30-day automated betting pass via Paystack:\n\n` +
        `_Note: Current subscription pricing (₦1,000 / 30 days) is subject to change in the future._`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.url('🌐 Pay ₦1,000 via Paystack', paystackUrl)],
            [Markup.button.callback('⬅️ Back to Menu', 'cb:menu')]
          ])
        }
      ).catch(() => {});
    }

    if (data === 'cb:toggleflex') {
      const updated = await prisma.user.update({
        where: { telegramId },
        data: { flexMode: !user.flexMode }
      });
      return renderDashboard(ctx, telegramId, true);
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

  bot.command('stats', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!isAdminUser(user, telegramId)) {
      return ctx.reply('❌ Unauthorized admin command.');
    }

    try {
      const totalUsers = await prisma.user.count();
      const activeLinkedUsers = await prisma.user.count({
        where: {
          OR: [
            { sportyPhone: { not: null } },
            { sportyPasswordEnc: { not: null } }
          ]
        }
      });
      const now = new Date();
      const activeSubs = await prisma.user.count({
        where: {
          OR: [
            { subscriptionExpiresAt: { gt: now } },
            { isFreePass: true }
          ]
        }
      });
      
      const uniqueHandlesCount = await prisma.subscription.findMany({
        select: { xHandle: true },
        distinct: ['xHandle']
      }).then(res => res.length);

      const totalBets = await prisma.betRecord.count();
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const betsLast24h = await prisma.betRecord.count({
        where: { createdAt: { gte: twentyFourHoursAgo } }
      });

      return ctx.reply(
        `📊 *Engine Statistics & Metrics*\n\n` +
        `👥 Total Users: *\`${totalUsers}\`*\n` +
        `📱 Active Linked Sporty Accounts: *\`${activeLinkedUsers}\`*\n` +
        `💎 Active Subscriptions / Passes: *\`${activeSubs}\`*\n` +
        `📡 Unique Tracked X Handles: *\`${uniqueHandlesCount}\`*\n` +
        `🎲 Total Bets Placed (All-Time): *\`${totalBets}\`*\n` +
        `⏱️ Total Bets Placed (Last 24h): *\`${betsLast24h}\`*`,
        { parse_mode: 'Markdown' }
      );
    } catch (err: any) {
      return ctx.reply(`❌ Error fetching stats: ${err.message}`);
    }
  });

  bot.command('help', async (ctx) => {
    return ctx.reply(
      `❓ *Road To Milli - Help & Guide*\n\n` +
      `Welcome to *Road To Milli*, the ultimate multi-user automated SportyBet betting engine!\n\n` +
      `1️⃣ *How It Works:*\n` +
      `The engine monitors followed X (Twitter) tipster handles in real-time for SportyBet booking codes and automatically places bets on your behalf.\n\n` +
      `2️⃣ *Two Separate Things (Important):*\n` +
      `• *Bot Subscription Pass:* Costs *₦1,000 / 30 days* (default) and unlocks automated betting access on the bot.\n` +
      `• *SportyBet Account & Stake:* Your actual bet stakes (set via *Default Stake* at *₦10–₦200* per bet) are placed using your own SportyBet NG account balance. Bet stakes are *never* deducted from your subscription pass.\n\n` +
      `3️⃣ *Getting Started Guide:*\n` +
      `• *Link Phone:* Connect your SportyBet registered phone number.\n` +
      `• *Update Session:* Provide your live \`SPORTY_SESSION_COOKIE\` from browser devtools to authenticate automated bets.\n` +
      `• *Follow Handles:* Add X tipster handles (e.g. \`39billion\`).\n` +
      `• *Set Stake:* Choose your preferred stake amount (₦10–₦200).\n` +
      `• *Subscribe / Renew:* Keep your 30-day pass active.\n\n` +
      `_Note: Current subscription pricing (₦1,000 / 30 days) is subject to change in the future._`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('subscribe', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    const amount = 1000;
    const reference = `SUB_${user.id}_${Date.now()}`;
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
          callback_url: 'https://sportyengine-production.up.railway.app/api/paystack/callback',
          metadata: { telegramId, plan: 'MONTHLY_1000', days: 30 }
        })
      });
      const data = await response.json() as any;
      if (data && data.status && data.data && data.data.authorization_url) {
        paystackUrl = data.data.authorization_url;
      }
    } catch (err) {}

    await ctx.reply(
      `💎 *Monthly Pass Subscription (₦1,000 / 30 Days)*\n\n` +
      `Reference: \`${reference}\`\n\n` +
      `Click below to subscribe or renew securely:\n\n` +
      `_Note: Current subscription pricing (₦1,000 / 30 days) is subject to change in the future._`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.url('🌐 Pay ₦1,000 via Paystack', paystackUrl)]])
      }
    );
  });

  bot.command('admin', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await prisma.user.findUnique({ where: { telegramId } });
    const userIsAdmin = isAdminUser(user, telegramId);

    if (!userIsAdmin) {
      return ctx.reply('❌ Unauthorized access.');
    }

    const totalUsers = await prisma.user.count();
    const freePassUsers = await prisma.user.count({ where: { isFreePass: true } });
    const blockedUsers = await prisma.user.count({ where: { isBlocked: true } });
    const now = new Date();
    const paidSubs = await prisma.user.count({ where: { subscriptionExpiresAt: { gt: now } } });
    const totalBets = await prisma.betRecord.count();
    const wonBets = await prisma.betRecord.count({ where: { status: 'WON' } });

    await ctx.reply(
      `🛡️ *Admin Control Panel*\n\n` +
      `👥 Total Users: *${totalUsers}*\n` +
      `💎 Active Paid Subs: *${paidSubs}*\n` +
      `🆓 Free Pass Users: *${freePassUsers}*\n` +
      `🚫 Blocked Users: *${blockedUsers}*\n` +
      `🎲 Total Bets Placed: *${totalBets}*\n` +
      `🏆 WON Bets: *${wonBets}*\n`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('👥 Manage Users', 'cb:admin:users:0'), Markup.button.callback('🏆 Track Wins', 'cb:admin:wins:0')],
          [Markup.button.callback('📢 Broadcast', 'cb:admin:broadcast'), Markup.button.callback('🏠 Main Menu', 'cb:menu')]
        ])
      }
    );
  });

  bot.command('deposit', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const args = ctx.message.text.split(' ').slice(1);
    const amount = parseFloat(args[0]) || 1000;

    const user = await prisma.user.findUnique({ where: { telegramId } });
    if (!user) return ctx.reply('❌ Please start the bot first with /start');

    const reference = `SUB_${user.id}_${Date.now()}`;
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
          callback_url: 'https://sportyengine-production.up.railway.app/api/paystack/callback',
          metadata: { telegramId, plan: 'MONTHLY_1000', days: 30 }
        })
      });
      const data = await response.json() as any;
      if (data && data.status && data.data && data.data.authorization_url) {
        paystackUrl = data.data.authorization_url;
      }
    } catch (err) {}

    await ctx.reply(
      `💎 *Monthly Pass Subscription (₦1,000 / 30 Days)*\n\n` +
      `Reference: \`${reference}\`\n\n` +
      `Click below to subscribe or renew securely:\n\n` +
      `_Note: Current subscription pricing (₦1,000 / 30 days) is subject to change in the future._`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.url('🌐 Pay ₦1,000 via Paystack', paystackUrl)]])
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
    const cookie = args.join(' ').replace(/^\/session\s+/i, '').replace(/^cookie:\s*/i, '').trim();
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
