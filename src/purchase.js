import { CliError } from './io.js';
import { isCI } from './auth.js';
import { readPendingCheckout, savePendingCheckout, clearPendingCheckout } from './config.js';
import { findSkill } from './client.js';
import { t, command, skillLabel, planLabel, priceLabel } from './i18n.js';

const entitlement = (account, name) => account?.subscriptions.find((s) =>
  s.skill === name && ['active', 'canceling', 'past_due', 'lifetime', 'trialing'].includes(s.status));
const retryable = (error) => error instanceof CliError && (error.error === 'network' || error.details.http_status >= 500);

function purchaseDetails(product, name, plan, checkout) {
  const price = Number.isFinite(checkout?.amount) && typeof checkout.currency === 'string' && checkout.currency
    ? checkout : product.prices[plan];
  return { product_name: skillLabel(name), plan, amount: price?.amount ?? price?.unit_amount ?? null,
    currency: price?.currency ?? null, purchase_type: plan === 'lifetime' ? 'one_time' : 'subscription',
    purchase_description: planLabel(plan), price_label: priceLabel(price) };
}

export async function requirePurchase(ctx, requestedName, { plan, force = false } = {}) {
  const { product, entitlementSkill } = findSkill(ctx.catalog, requestedName);
  const name = entitlementSkill;
  const unlocked = ctx.unlockedSkills ??= new Set();
  if (!force && unlocked.has(name)) return;
  const selectedPlan = plan || product.offer?.[0] || Object.keys(product.prices)[0] || 'lifetime';
  let details = purchaseDetails(product, name, selectedPlan);
  let checkout = await readPendingCheckout(name, ctx.token, ctx.client.base);
  let state;
  // 恢复时先查原会话；未付或状态未知时，再由商店核对本次语言和币种。
  if (checkout) {
    try { state = await ctx.client.checkoutStatus(checkout.id, ctx.token); }
    catch (error) { if (!retryable(error)) throw error; }
  }
  if (!force) {
    let account;
    try { account = await ctx.client.me(ctx.token); }
    catch (error) { if (!state?.entitled) throw error; }
    if (state?.entitled || entitlement(account, name)) {
      unlocked.add(name);
      if (checkout) await clearPendingCheckout(checkout.id, ctx.client.base);
      return;
    }
  }
  if (state?.entitled) {
    unlocked.add(name);
    await clearPendingCheckout(checkout.id, ctx.client.base);
    return;
  }
  // 仅 Oil Video：服务端显式返回 order_status='refunded' 时判定为已退款。Oil UI 的待确认逻辑不变。
  if (ctx.video && checkout && state?.order_status === 'refunded' && !state.entitled) {
    await clearPendingCheckout(checkout.id, ctx.client.base);
    throw new CliError(t('refundedCheckout'), 3, 'payment_refunded', {
      skill: name, id: checkout.id, next_command: ctx.nextCommand, ...purchaseDetails(product, name, checkout.plan || selectedPlan, checkout),
    });
  }
  if (checkout && state && !state.paid && (state.status === 'expired' || (state.status === 'open' && checkout.plan !== selectedPlan))) {
    await clearPendingCheckout(checkout.id, ctx.client.base);
    checkout = null;
  }
  if (checkout) details = purchaseDetails(product, name, checkout.plan, checkout);
  const pending = (url, extra = {}) => new CliError(
    t(state?.paid || state?.status === 'complete' ? 'paymentProcessing' : 'pendingPayment', { url }),
    3, 'payment_pending', { skill: name, url, purchase_url: url, next_command: ctx.nextCommand, ...details,
      ...(checkout ? { id: checkout.id } : {}), ...extra });
  if (isCI()) {
    const query = new URLSearchParams({ skill: name, ...(plan ? { plan } : {}), ...(ctx.client.explicitLanguage ? { lang: ctx.client.lang } : {}) });
    // CI 不创建会话，给本次语言的网页入口；本地记录留待下次恢复。
    checkout = null;
    details = purchaseDetails(product, name, selectedPlan);
    throw pending(ctx.client.url(`/api/store/checkout?${query}`), { ci: true, opened: false });
  }

  const waitMs = ctx.terminal ? 900_000 : 60_000;
  const deadline = ctx.now() + waitMs;
  const complete = async (subscription, extra = {}) => {
    unlocked.add(name);
    if (checkout) await clearPendingCheckout(checkout.id, ctx.client.base);
    ctx.output.write({ event: 'subscribed', skill: name, ...(subscription ? { subscription } : {}), ...extra }, [t('purchased', { name: skillLabel(name) })]);
  };
  const previousId = checkout?.id;
  let notice = null;
  if (!checkout || !state || (state.status === 'open' && !state.paid)) {
    try {
      checkout = await ctx.client.request('/api/store/checkout', { method: 'POST', token: ctx.token,
        body: { skill: name, ...(plan ? { plan } : {}), ...(ctx.client.explicitLanguage ? { lang: ctx.client.lang } : {}) }, timeoutMs: Math.min(30_000, waitMs) });
    } catch (error) {
      // 与服务端保持一致：409 已代表履约完成。
      if (error instanceof CliError && error.error === 'already_active' && error.details.http_status === 409) {
        await complete(null, { already_active: true });
        return;
      }
      throw error;
    }
    try {
      const url = new URL(checkout?.url);
      if (typeof checkout.id !== 'string' || !checkout.id || typeof checkout.reused !== 'boolean'
        || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    } catch { throw new CliError(t('invalidCheckout'), 1, 'invalid_response'); }
    // 商店给的购买前提醒：让 Agent 在用户付款前转告，并附上免费开源版的安装命令
    if (typeof checkout.notice === 'string' && checkout.notice.trim()) {
      notice = t('purchaseNotice', { notice: checkout.notice.trim() + (product.free ? t('freeInstall', { next: command('install', product.free.skill) }) : '') });
    }
    // 先落盘，再打开浏览器；中断和超时后都能恢复。
    await savePendingCheckout({ id: checkout.id, url: checkout.url, skill: name, plan: selectedPlan, ...(Number.isFinite(checkout.amount) && checkout.currency ? { amount: checkout.amount, currency: checkout.currency } : {}) }, ctx.token, ctx.client.base);
  }
  const resumed = previousId === checkout.id;
  details = purchaseDetails(product, name, checkout.plan || selectedPlan, checkout);
  const processing = state?.paid || state?.status === 'complete';
  const browserBudget = Math.min(5000, deadline - ctx.now());
  const opened = !processing && browserBudget > 0 && await ctx.openBrowser(checkout.url, browserBudget);
  const warnings = opened || processing ? [] : [t('browserWarning')];
  const message = t('checkoutSummary', { name: details.product_name, price: t('pricePlan', { price: details.price_label, plan: details.purchase_description }) });
  ctx.output.write({ event: 'checkout', skill: name, id: checkout.id, url: checkout.url, reused: resumed || checkout.reused, resumed, opened, warnings, ...details, message,
    ...(notice ? { notice } : {}), max_wait_seconds: waitMs / 1000, next_command: ctx.nextCommand },
    [message, notice, processing ? t('paymentProcessing') : t('paymentPage', { url: checkout.url }), ...warnings,
      t('paymentWait', { duration: t(ctx.terminal ? 'fifteenMinutes' : 'sixtySeconds') })]);
  while (ctx.now() < deadline) {
    await ctx.sleep(Math.min(3000, deadline - ctx.now()), undefined, { signal: ctx.signal });
    if (ctx.now() >= deadline) break;
    try { state = await ctx.client.checkoutStatus(checkout.id, ctx.token, { timeoutMs: Math.min(30_000, deadline - ctx.now()) }); }
    catch (error) { if (!retryable(error)) throw error; }
    if (ctx.now() >= deadline) break;
    let account;
    try { account = await ctx.client.me(ctx.token, { timeoutMs: Math.min(30_000, deadline - ctx.now()) }); }
    catch (error) { if (!retryable(error) && !state?.entitled) throw error; }
    const subscription = entitlement(account, name);
    if (ctx.now() < deadline && (state?.entitled || subscription)) { await complete(subscription); return; }
    if (ctx.video && state?.order_status === 'refunded' && !state.entitled) {
      await clearPendingCheckout(checkout.id, ctx.client.base);
      throw new CliError(t('refundedCheckout'), 3, 'payment_refunded', { skill: name, id: checkout.id, next_command: ctx.nextCommand, ...details });
    }
    if (state?.status === 'expired' && !state.paid) {
      await clearPendingCheckout(checkout.id, ctx.client.base);
      throw new CliError(t('expiredCheckout'), 3, 'payment_pending', { skill: name, id: checkout.id, url: checkout.url, purchase_url: checkout.url, next_command: ctx.nextCommand, ...details });
    }
  }
  throw pending(checkout.url, { opened, max_wait_seconds: waitMs / 1000, ...(notice ? { notice } : {}) });
}
