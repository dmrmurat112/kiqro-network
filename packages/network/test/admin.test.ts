import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { sign, totp } from '@kiqro/core';
import { getAccountId, getBalance, schema, type Db } from '@kiqro/db';
import { resetTestDb, setupTestDb } from '@kiqro/db/testing';
import { createDemoSetup, handleClick, handlePostback, listOffers } from '../src/index.ts';
import {
  AdminError,
  approveHeldConversion,
  confirmTotpEnrollment,
  createAdminUser,
  resetTotp,
  startTotpEnrollment,
  createAdvertiser,
  createCampaign,
  createPlacement,
  createProduct,
  createPublisher,
  dashboardStats,
  getCampaignForm,
  listPublisherPostbacks,
  listRawPostbacks,
  getSessionUser,
  listCampaigns,
  listConversions,
  listOrganizations,
  login,
  logout,
  recordTopUp,
  rejectHeldConversion,
  placementUserShare,
  setCampaignStatus,
  setCampaignUserShare,
  updateCampaign,
  updatePlacement,
  type AdminUser,
  type CampaignInput,
} from '../src/admin/index.ts';

const { adminUsers, auditLog, conversions, placements, publisherPostbacks } = schema;

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await setupTestDb()));
afterAll(async () => close());
beforeEach(async () => resetTestDb(db));

const PASSWORD = 'correct horse battery';
const LINKS = { advertiseBaseUrl: 'https://advertise.test' };

async function admin(role: AdminUser['role'] = 'admin'): Promise<AdminUser> {
  const id = await createAdminUser(db, { email: `${role}-${Math.random()}@kiqro.test`, name: role, role, password: PASSWORD });
  return (await db.query.adminUsers.findFirst({ where: eq(adminUsers.id, id) }))!;
}

const advertiserForm = { name: 'Nordic Games', country: 'FI', billingEntity: 'kiqro_inc', invoiceCurrency: 'EUR', reversalWindowDays: 30, requireSignedPostbacks: 'on' } as const;

function campaignForm(productId: string, overrides: Partial<CampaignInput> = {}): CampaignInput {
  return {
    productId,
    name: 'Launch',
    trackingUrl: 'https://app.adjust.com/abc?click_id={click_id}',
    countries: ['FI', 'DE'],
    totalBudgetUsd: '1000',
    dailyBudgetUsd: '',
    startAt: '',
    endAt: '',
    attributionWindowDays: 7,
    ctitMinSeconds: 10,
    titleEn: 'Nordic Quest',
    titleTr: '',
    descriptionEn: '',
    descriptionTr: '',
    tasks: [
      { event: 'install', timeLimitDays: 1, nameEn: 'Install', nameTr: 'Yükle', prices: [{ country: '*', priceUsd: '0.50' }] },
      { event: 'level_10', timeLimitDays: 7, nameEn: 'Level 10', nameTr: '', prices: [{ country: 'FI', priceUsd: '3' }, { country: 'DE', priceUsd: '2.5' }] },
    ],
    ...overrides,
  };
}

describe('admin auth', () => {
  const tokenOf = (r: Awaited<ReturnType<typeof login>>) => (r.status === 'ok' ? r.token : null);

  it('logs in with the right password, resolves the session and logs out', async () => {
    const user = await admin();
    expect(await login(db, { email: user.email, password: 'wrong password!!', ip: null })).toEqual({ status: 'invalid' });
    const result = await login(db, { email: user.email.toUpperCase(), password: PASSWORD, ip: '127.0.0.1' });
    expect(result).toMatchObject({ status: 'ok', needsTotpSetup: true });
    const token = tokenOf(result)!;
    expect((await getSessionUser(db, token))?.id).toBe(user.id);
    expect(await getSessionUser(db, token, new Date(Date.now() + 13 * 3_600_000))).toBeNull();
    await logout(db, token);
    expect(await getSessionUser(db, token)).toBeNull();
  });

  it('rejects disabled users and short passwords', async () => {
    const user = await admin();
    await db.update(adminUsers).set({ disabledAt: new Date() }).where(eq(adminUsers.id, user.id));
    expect((await login(db, { email: user.email, password: PASSWORD, ip: null })).status).toBe('invalid');
    await expect(createAdminUser(db, { email: 'x@kiqro.test', name: 'x', role: 'viewer', password: 'short' })).rejects.toThrow();
  });

  it('locks an e-mail after repeated failures, even for the right password', async () => {
    const user = await admin();
    const now = new Date('2026-11-03T12:00:00Z');
    for (let i = 0; i < 5; i++) await login(db, { email: user.email, password: 'nope nope nope', ip: '192.0.2.1' }, now);
    expect(await login(db, { email: user.email, password: PASSWORD, ip: '192.0.2.2' }, now)).toEqual({ status: 'locked' });
    expect((await login(db, { email: user.email, password: PASSWORD, ip: '192.0.2.2' }, new Date(now.getTime() + 16 * 60_000))).status).toBe('ok');
  });

  it('enrolls in 2FA and then requires a valid code', async () => {
    const user = await admin();
    const now = new Date('2026-11-03T12:00:00Z');
    const secret = await startTotpEnrollment(db, user);
    await expect(confirmTotpEnrollment(db, user, '000000', now)).rejects.toThrow('Kod hatalı');
    await confirmTotpEnrollment(db, user, totp(secret, now), now);

    expect(await login(db, { email: user.email, password: PASSWORD, ip: null }, now)).toEqual({ status: 'totp_required' });
    expect(await login(db, { email: user.email, password: PASSWORD, totpCode: '123456', ip: null }, now)).toEqual({ status: 'invalid' });
    expect(await login(db, { email: user.email, password: PASSWORD, totpCode: totp(secret, now), ip: null }, now)).toMatchObject({ status: 'ok', needsTotpSetup: false });

    const enrolled = (await db.query.adminUsers.findFirst({ where: eq(adminUsers.id, user.id) }))!;
    await expect(startTotpEnrollment(db, enrolled)).rejects.toThrow('zaten etkin');
    await expect(resetTotp(db, await admin('operator'), user.id)).rejects.toThrow('yetkiniz');
    await resetTotp(db, await admin('admin'), user.id);
    expect((await login(db, { email: user.email, password: PASSWORD, ip: null }, new Date(now.getTime() + 60_000))).status).toBe('ok');
  });
});

describe('advertisers and top-ups', () => {
  it('creates an advertiser with postback credentials and records top-ups with an audit trail', async () => {
    const actor = await admin();
    const id = await createAdvertiser(db, actor, advertiserForm);
    const org = (await db.query.organizations.findFirst({ where: eq(schema.organizations.id, id) }))!;
    expect(org.postbackKey).toMatch(/^adv_/);
    expect(org.postbackSecret).toBeTruthy();

    await recordTopUp(db, actor, id, { amountUsd: '250.75', memo: 'Stripe pi_123' }, LINKS);
    expect(await getBalance(db, await getAccountId(db, 'advertiser_balance', id))).toBe(250_750_000n);
    const actions = (await db.select().from(auditLog)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['advertiser.create', 'advertiser.topup']));

    const other = await createAdvertiser(db, actor, { ...advertiserForm, name: 'Empty Co' });
    const listed = await listOrganizations(db, 'advertiser');
    expect(listed.find((o) => o.id === id)!.balance).toBe(250_750_000n);
    expect(listed.find((o) => o.id === other)!.balance).toBe(0n);
  });

  it('enforces roles: operators cannot move money, finance cannot create campaigns', async () => {
    const owner = await admin();
    const id = await createAdvertiser(db, owner, advertiserForm);
    await expect(recordTopUp(db, await admin('operator'), id, { amountUsd: '10', memo: 'x123' }, LINKS)).rejects.toBeInstanceOf(AdminError);
    await expect(createAdvertiser(db, await admin('finance'), advertiserForm)).rejects.toBeInstanceOf(AdminError);
    await expect(createAdvertiser(db, await admin('viewer'), advertiserForm)).rejects.toBeInstanceOf(AdminError);
  });

  it('validates input with readable messages', async () => {
    const actor = await admin();
    await expect(createAdvertiser(db, actor, { ...advertiserForm, country: 'Finland' })).rejects.toThrow('iki harfli ülke kodu');
    const id = await createAdvertiser(db, actor, advertiserForm);
    await expect(recordTopUp(db, actor, id, { amountUsd: '-5', memo: 'refund' }, LINKS)).rejects.toThrow('geçerli bir tutar');
  });
});

describe('campaigns', () => {
  async function product(actor: AdminUser) {
    const orgId = await createAdvertiser(db, actor, advertiserForm);
    return createProduct(db, actor, orgId, { platform: 'android', storeId: 'fi.nordic.quest', name: 'Nordic Quest', iconUrl: '', mmp: 'adjust' });
  }

  it('creates a draft campaign with tasks and prices and round-trips it through the form', async () => {
    const actor = await admin();
    const productId = await product(actor);
    const id = await createCampaign(db, actor, campaignForm(productId));
    const loaded = (await getCampaignForm(db, id))!;
    expect(loaded.campaign.status).toBe('draft');
    expect(loaded.form.tasks).toHaveLength(2);
    expect(loaded.form.tasks[1]!.prices).toEqual([
      { country: 'DE', priceUsd: '2.50' },
      { country: 'FI', priceUsd: '3.00' },
    ]);
    // Saving the loaded form unchanged must not count as a task change.
    await updateCampaign(db, actor, id, loaded.form);
  });

  it('rejects tracking links without {click_id}, duplicate events and uncovered countries', async () => {
    const actor = await admin();
    const productId = await product(actor);
    await expect(createCampaign(db, actor, campaignForm(productId, { trackingUrl: 'https://app.adjust.com/abc' }))).rejects.toThrow('{click_id}');
    const tasks = campaignForm(productId).tasks;
    await expect(createCampaign(db, actor, campaignForm(productId, { tasks: [tasks[0]!, tasks[0]!] }))).rejects.toThrow('aynı MMP olayı');
    await expect(createCampaign(db, actor, campaignForm(productId, { countries: ['FI', 'DE', 'SE'], tasks: [tasks[1]!] }))).rejects.toThrow('SE');
  });

  it('allows only valid status transitions', async () => {
    const actor = await admin();
    const id = await createCampaign(db, actor, campaignForm(await product(actor)));
    await expect(setCampaignStatus(db, actor, id, 'paused')).rejects.toThrow('geçirilemez');
    await setCampaignStatus(db, actor, id, 'active');
    await setCampaignStatus(db, actor, id, 'paused');
  });

  it('locks tasks and prices once the campaign has clicks', async () => {
    const actor = await admin();
    const s = await createDemoSetup(db);
    await handleClick(db, {
      campaignId: s.campaignId, appKey: s.appKey, publisherUserId: 'u1', signature: sign(s.placementSecret, [s.campaignId, 'u1']),
      country: 'TR', ip: null, userAgent: null, query: {},
    });
    const loaded = (await getCampaignForm(db, s.campaignId))!;
    expect(loaded.hasClicks).toBe(true);
    await updateCampaign(db, actor, s.campaignId, { ...loaded.form, totalBudgetUsd: '9000' }); // budget changes are fine
    const repriced = { ...loaded.form, tasks: loaded.form.tasks.map((t) => ({ ...t, prices: [{ country: '*', priceUsd: '0.01' }] })) };
    await expect(updateCampaign(db, actor, s.campaignId, repriced)).rejects.toThrow('tıklama olduğu için');
  });

  it('corrects event names after clicks, except install, and keeps the task ids', async () => {
    const actor = await admin();
    const s = await createDemoSetup(db);
    const T0 = new Date('2026-01-05T10:00:00Z');
    const c = await handleClick(db, {
      campaignId: s.campaignId, appKey: s.appKey, publisherUserId: 'u1', signature: sign(s.placementSecret, [s.campaignId, 'u1']),
      country: 'TR', ip: null, userAgent: null, query: {}, now: T0,
    });
    if (!c.ok) throw new Error(c.reason);
    const event = (name: string, seconds: number) => {
      const now = new Date(T0.getTime() + seconds * 1000);
      return handlePostback(db, { advertiserKey: s.postbackKey, url: '/test', ip: null, query: { click_id: c.clickId, event: name }, now });
    };
    expect((await event('install', 60)).outcome).toBe('approved');
    const tasksOf = () => db.select().from(schema.campaignTasks).where(eq(schema.campaignTasks.campaignId, s.campaignId)).orderBy(schema.campaignTasks.seq);
    const before = await tasksOf();
    const { form } = (await getCampaignForm(db, s.campaignId))!;
    const rename = (names: string[]) => updateCampaign(db, actor, s.campaignId, { ...form, tasks: form.tasks.map((t, i) => ({ ...t, event: names[i]! })) });

    await expect(rename(['installed', 'af_level_achieved_10', 'af_purchase'])).rejects.toThrow('install');
    await expect(rename(['install', 'same', 'same'])).rejects.toThrow('aynı MMP olayı');
    await rename(['install', 'af_purchase', 'af_level_achieved_10']); // swapped names must not collide
    await rename(['install', 'first_calculation', 'af_purchase']);
    const after = await tasksOf();
    expect(after.map((t) => t.id)).toEqual(before.map((t) => t.id));
    expect(after.map((t) => t.mmpEventName)).toEqual(['install', 'first_calculation', 'af_purchase']);
    expect((await event('First_calculation', 120)).outcome).toBe('unknown_event');
    expect((await event('first_calculation', 180)).outcome).toBe('approved');
  });

  it('passes a campaign-specific share of the payout on to users, for new clicks only', async () => {
    const actor = await admin();
    const s = await createDemoSetup(db, { revshareBps: 10_000, pointsPerUsd: '400' });
    const placement = (await db.query.placements.findFirst({ where: eq(placements.appKey, s.appKey) }))!;
    const T0 = new Date('2026-01-05T10:00:00Z');
    const click = async (user: string) => {
      const c = await handleClick(db, {
        campaignId: s.campaignId, appKey: s.appKey, publisherUserId: user, signature: sign(s.placementSecret, [s.campaignId, user]),
        country: 'TR', ip: null, userAgent: null, query: {}, now: T0,
      });
      if (!c.ok) throw new Error(c.reason);
      return c.clickId;
    };
    const installPoints = async (clickId: string) => {
      await handlePostback(db, { advertiserKey: s.postbackKey, url: '/test', ip: null, query: { click_id: clickId, event: 'install' }, now: new Date(T0.getTime() + 60_000) });
      return (await db.query.conversions.findFirst({ where: eq(conversions.clickId, clickId) }))!;
    };
    const shown = async (user: string) => {
      const list = await listOffers(db, { appKey: s.appKey, publisherUserId: user, signature: sign(s.placementSecret, [s.appKey, user]), country: 'TR', lang: 'tr', trackingBaseUrl: 'https://track.test', now: T0 });
      if (!list.ok) throw new Error(list.reason);
      multiplier = list.offers[0]!.rewardMultiplier;
      return list.offers[0]!.tasks[0]!.rewardPoints;
    };
    let multiplier = 0;
    const sentMultiplier = async (conversionId: string) => {
      const row = (await db.query.publisherPostbacks.findFirst({ where: eq(publisherPostbacks.conversionId, conversionId) }))!;
      return new URL(row.url).searchParams.get('m');
    };

    await setCampaignUserShare(db, actor, s.campaignId, '100');
    expect(await shown('u0')).toBe('160'); // the placement's full value is not known yet: normal rate
    expect(multiplier).toBe(1);

    const early = await click('early'); // promised 100%, but still no effect without the full value
    await setCampaignUserShare(db, actor, s.campaignId, '');
    const normal = await click('normal');
    await updatePlacement(db, actor, placement.id, { name: placement.name, currencyName: placement.currencyName, pointsPerUsd: '400', revsharePercent: '100', userSharePercent: '40', postbackUrl: 'https://api.kiqro.test/cb?m={reward_multiplier}', status: 'active' });
    expect(placementUserShare((await db.query.placements.findFirst({ where: eq(placements.id, placement.id) }))!)).toBe(40);
    expect(await shown('u0')).toBe('160'); // $0.40 × 400: other campaigns are unchanged

    await setCampaignUserShare(db, actor, s.campaignId, '100');
    expect(await shown('u0')).toBe('400'); // $0.40 × 1000
    expect(multiplier).toBe(2.5);
    expect(await shown('normal')).toBe('160'); // clicked before the change: reward as promised
    expect(multiplier).toBe(1);
    const kept = await installPoints(normal);
    expect(kept.userRewardPoints).toBe(160n);
    const full = await installPoints(await click('full'));
    expect(full.userRewardPoints).toBe(400n);
    expect([await sentMultiplier(kept.id), await sentMultiplier(full.id)]).toEqual(['1', '2.5']);
    expect(full.publisherPayout).toBe(kept.publisherPayout); // money between advertiser, Kiqro and publisher is the same
    expect((await installPoints(early)).userRewardPoints).toBe(400n);

    // A publisher that computes payout × its own rate gets the share inside the payout; its real earnings stay the same.
    await updatePlacement(db, actor, placement.id, { name: placement.name, currencyName: placement.currencyName, pointsPerUsd: '400', revsharePercent: '100', userSharePercent: '40', rewardInPayout: 'yes', postbackUrl: 'https://api.kiqro.test/cb?m={reward_multiplier}&p={payout_usd}', status: 'active' });
    const payoutShown = async (user: string) => {
      const list = await listOffers(db, { appKey: s.appKey, publisherUserId: user, signature: sign(s.placementSecret, [s.appKey, user]), country: 'TR', lang: 'tr', trackingBaseUrl: 'https://track.test', now: T0 });
      if (!list.ok) throw new Error(list.reason);
      return [list.offers[0]!.tasks[0]!.payoutUsd, list.offers[0]!.rewardMultiplier];
    };
    expect(await payoutShown('u0')).toEqual(['1.00', 1]); // $0.40 × 2.5
    expect(await payoutShown('normal')).toEqual(['0.40', 1]);
    const scaled = await installPoints(await click('scaled'));
    const sent = (await db.query.publisherPostbacks.findFirst({ where: eq(publisherPostbacks.conversionId, scaled.id) }))!;
    expect([new URL(sent.url).searchParams.get('p'), new URL(sent.url).searchParams.get('m')]).toEqual(['1.00', '1']);
    expect(scaled.publisherPayout).toBe(kept.publisherPayout);
    await setCampaignUserShare(db, actor, s.campaignId, '');
    expect(await payoutShown('u-new')).toEqual(['0.40', 1]); // other campaigns are untouched

    for (const bad of ['0', '101', '-5', 'abc']) await expect(setCampaignUserShare(db, actor, s.campaignId, bad)).rejects.toThrow('Kullanıcı payı');
    await expect(setCampaignUserShare(db, await admin('viewer'), s.campaignId, '50')).rejects.toThrow();
  });
});

describe('publishers and placements', () => {
  it('creates placements with keys and logs revenue share changes', async () => {
    const actor = await admin();
    const publisherId = await createPublisher(db, actor, { name: 'Kiqro App', country: 'TR' });
    const form = { name: 'Kiqro Direct', currencyName: 'Puan', pointsPerUsd: '1000', revsharePercent: '70', postbackUrl: 'https://api.kiqro.com/cb?u={user_id}', status: 'active' } as const;
    const id = await createPlacement(db, actor, publisherId, form);
    const placement = (await db.query.placements.findFirst({ where: eq(placements.id, id) }))!;
    expect(placement.revshareBps).toBe(7000);
    expect(placement.appKey).toMatch(/^app_/);

    await updatePlacement(db, actor, id, { ...form, revsharePercent: '72.5' });
    expect((await db.query.placements.findFirst({ where: eq(placements.id, id) }))!.revshareBps).toBe(7250);
    const log = (await db.select().from(auditLog)).find((a) => a.action === 'placement.update')!;
    expect(log.details).toMatchObject({ before: { revshareBps: 7000 }, after: { revshareBps: 7250 } });

    await expect(updatePlacement(db, actor, id, { ...form, revsharePercent: '150' })).rejects.toThrow('%0 ile %100');
    await expect(updatePlacement(db, actor, id, { ...form, postbackUrl: 'http://evil.example' })).rejects.toThrow('https://');
  });
});

describe('held conversion review', () => {
  async function heldConversion() {
    const s = await createDemoSetup(db, { topUpUsd: '0.10' });
    const now = new Date();
    const click = await handleClick(db, {
      campaignId: s.campaignId, appKey: s.appKey, publisherUserId: 'u1', signature: sign(s.placementSecret, [s.campaignId, 'u1']),
      country: 'TR', ip: null, userAgent: null, query: {}, now,
    });
    if (!click.ok) throw new Error(click.reason);
    const result = await handlePostback(db, { advertiserKey: s.postbackKey, query: { click_id: click.clickId, event: 'install' }, url: '/', ip: null, now: new Date(now.getTime() + 60_000) });
    expect(result.outcome).toBe('held');
    return { s, conversionId: result.conversionId! };
  }

  it('approves a held conversion only once the balance covers it, then credits and queues the postback', async () => {
    const actor = await admin();
    const { s, conversionId } = await heldConversion();
    await expect(approveHeldConversion(db, actor, conversionId, 'checked with advertiser')).rejects.toThrow('bakiyesi');

    await recordTopUp(db, actor, s.advertiserId, { amountUsd: '10', memo: 'wire 42' }, LINKS);
    await approveHeldConversion(db, actor, conversionId, 'checked with advertiser');
    const conversion = (await db.query.conversions.findFirst({ where: eq(conversions.id, conversionId) }))!;
    expect(conversion.status).toBe('approved');
    expect(await getBalance(db, await getAccountId(db, 'publisher_payable', s.publisherId))).toBe(280_000n);
    expect(await db.select().from(publisherPostbacks)).toHaveLength(1);
    await expect(approveHeldConversion(db, actor, conversionId, 'again please')).rejects.toThrow('Yalnızca bekleyen');

    // Read models used by the panel pages.
    expect(await listConversions(db, { status: 'approved' })).toHaveLength(1);
    expect(await listConversions(db, { status: 'held' })).toHaveLength(0);
    const [listed] = await listCampaigns(db, { orgId: s.advertiserId });
    expect(listed!.spend).toBe(400_000n);
    const stats = await dashboardStats(db, 1);
    expect(stats).toMatchObject({ approved: 1, holdQueue: 0, spend: 400_000n, revenue: 120_000n, activeCampaigns: 1 });
    expect((await listRawPostbacks(db)).length).toBeGreaterThan(0);
    expect(await listPublisherPostbacks(db, 'pending')).toHaveLength(1);
  });

  it('rejects a held conversion without touching the ledger', async () => {
    const actor = await admin('operator');
    const { s, conversionId } = await heldConversion();
    await rejectHeldConversion(db, actor, conversionId, 'country looked spoofed');
    const conversion = (await db.query.conversions.findFirst({ where: eq(conversions.id, conversionId) }))!;
    expect(conversion).toMatchObject({ status: 'rejected' });
    expect(conversion.reasons).toContain('manual_review');
    expect(await getBalance(db, await getAccountId(db, 'advertiser_balance', s.advertiserId))).toBe(100_000n);
    await expect(rejectHeldConversion(db, await admin('finance'), conversionId, 'x'.repeat(5))).rejects.toThrow('yetkiniz');
  });
});
