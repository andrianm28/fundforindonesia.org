import { describe, it, expect, vi, afterEach } from 'vitest';
import { dbDouble, rendered, statements } from '../../tests/support/db-double';
import { notifyDonorsOfCampaignUpdate } from './campaign-update-notify';
import { sealDonationGuestEmail, sealUserEmail } from './contact-fields';
import { MockMailer, type Mailer } from './mail';

afterEach(() => {
  vi.restoreAllMocks();
});

const UPDATE = {
  id: 'upd-1',
  title: 'Sumur sudah jadi',
  content: 'Dana sudah disalurkan ke lokasi.',
  campaignId: 'c-1',
  createdAt: new Date('2026-10-30T10:00:00Z'),
  campaign: { title: 'Sumur Desa', slug: 'sumur-desa', lifecycleStatus: 'ACTIVE' },
};

function registered(id: string, email: string, over: Record<string, unknown> = {}) {
  const sealed = sealUserEmail(email);
  return {
    id,
    isAnonymous: false,
    guestName: null,
    guestEmailHmac: null,
    guestEmailCiphertext: null,
    guestEmailKeyId: null,
    donor: {
      name: 'Siti',
      emailHmac: sealed.emailHmac,
      emailCiphertext: sealed.emailCiphertext,
      emailKeyId: sealed.emailKeyId,
    },
    ...over,
  };
}

function guest(id: string, email: string, over: Record<string, unknown> = {}) {
  const sealed = sealDonationGuestEmail(email);
  return {
    id,
    isAnonymous: false,
    guestName: 'Budi',
    guestEmailHmac: sealed.guestEmailHmac,
    guestEmailCiphertext: sealed.guestEmailCiphertext,
    guestEmailKeyId: sealed.guestEmailKeyId,
    donor: null,
    ...over,
  };
}

/**
 * A `db` answering the notifier's four reads. Which Donations the recipient
 * query takes is proven on a real Postgres: ./campaign-update-notify.real-db.test.ts.
 */
function dbWith(donations: unknown[], update: unknown = UPDATE, recentUpdates = 0) {
  const findMany = vi.fn().mockResolvedValueOnce(donations).mockResolvedValue([]);
  const count = vi.fn().mockResolvedValue(recentUpdates);
  const campaignFind = vi.fn().mockResolvedValue({ lifecycleStatus: 'ACTIVE' });
  statements.select.mockReset().mockImplementation(async (statement) => {
    if (statement.table === 'Donation') return findMany(statement);
    if (statement.table === 'Campaign') return [await campaignFind()];
    if ('earlier' in statement.fields!) return [{ earlier: await count(statement) }];
    return update ? [update] : [];
  });
  return { db: dbDouble as never, findMany, count, campaignFind };
}

describe('notifyDonorsOfCampaignUpdate', () => {
  it('emails registered Donors, each their own message linking the Campaign', async () => {
    const mailer = new MockMailer();
    const { db } = dbWith([registered('d1', 'siti@example.test'), registered('d2', 'ani@example.test')]);

    const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);

    expect(result).toEqual({ recipients: 2, sent: 2 });
    expect(mailer.sent.map((m) => m.to).sort()).toEqual(['ani@example.test', 'siti@example.test']);
    for (const mail of mailer.sent) {
      expect(mail.subject).toContain('Sumur Desa');
      expect(mail.text).toContain('/campaign/sumur-desa');
      expect(mail.text).toContain('Sumur sudah jadi');
    }
  });

  it('does not email Guest Donors (no opt-out yet), even if one slips through the query', async () => {
    const mailer = new MockMailer();
    const { db, findMany } = dbWith([guest('d1', 'budi@example.test'), registered('d2', 'siti@example.test')]);

    const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);

    expect(findMany).toHaveBeenCalled();
    expect(result).toEqual({ recipients: 1, sent: 1 });
    expect(mailer.sent.map((m) => m.to)).toEqual(['siti@example.test']);
  });

  it('sends one email per address however many Donations carry it', async () => {
    const mailer = new MockMailer();
    const { db } = dbWith([
      registered('d1', 'siti@example.test'),
      registered('d2', 'siti@example.test'),
      registered('d3', 'budi@example.test'),
      registered('d4', 'Budi@Example.test'),
    ]);

    const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);

    expect(result.recipients).toBe(2);
    expect(mailer.sent).toHaveLength(2);
  });

  it('still reaches an anonymous Donor, greeted without a name, and never names another Donor', async () => {
    const mailer = new MockMailer();
    const { db } = dbWith([
      registered('d1', 'siti@example.test', { isAnonymous: true }),
      registered('d2', 'budi@example.test', { donor: { ...registered('x', 'budi@example.test').donor, name: 'Budi' } }),
    ]);

    await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);

    const toSiti = mailer.sent.find((m) => m.to === 'siti@example.test')!;
    expect(toSiti.text.startsWith('Halo,')).toBe(true);
    expect(toSiti.text).not.toContain('Siti');
    const toBudi = mailer.sent.find((m) => m.to === 'budi@example.test')!;
    expect(toBudi.text.startsWith('Halo Budi,')).toBe(true);
    for (const mail of mailer.sent) {
      expect(mail.text).not.toContain('example.test');
      expect(mail.html).not.toContain('example.test');
    }
  });

  it('skips a Donor whose address is gone, without stopping the rest', async () => {
    const mailer = new MockMailer();
    const { db } = dbWith([
      registered('d1', 'x@example.test', {
        donor: { name: 'X', emailHmac: null, emailCiphertext: null, emailKeyId: null },
      }),
      registered('d2', 'budi@example.test'),
    ]);

    const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);

    expect(result).toEqual({ recipients: 1, sent: 1 });
  });

  it('keeps going and never throws when one send fails, logging ids and not addresses', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing: Mailer = {
      name: 'failing',
      send: async () => {
        throw new Error('relay down');
      },
    };
    const { db } = dbWith([registered('d1', 'siti@example.test'), registered('d2', 'ani@example.test')]);

    const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, failing);

    expect(result).toEqual({ recipients: 2, sent: 0 });
    const lines = spy.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => JSON.parse(l).event === 'mail_send_failed' && !l.includes('example.test'))).toBe(true);
  });

  it('logs and returns when the update is missing or the query fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mailer = new MockMailer();

    await notifyDonorsOfCampaignUpdate(dbWith([], null).db, { updateId: 'gone' }, mailer);
    dbWith([]);
    statements.select.mockRejectedValue(new Error('db down'));
    await expect(notifyDonorsOfCampaignUpdate(dbDouble, { updateId: 'upd-1' }, mailer)).resolves.toEqual({
      recipients: 0,
      sent: 0,
    });

    expect(mailer.sent).toHaveLength(0);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not log an address that a failure message carries', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    statements.select.mockReset().mockRejectedValue(new Error('boom for siti@example.test'));
    await notifyDonorsOfCampaignUpdate(dbDouble, { updateId: 'upd-1' }, new MockMailer());
    expect(String(spy.mock.calls[0][0])).not.toContain('example.test');
  });

  it('names the reason for the email: the Donor supports this Campaign', async () => {
    const mailer = new MockMailer();
    const { db } = dbWith([registered('d1', 'siti@example.test')]);
    await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);
    expect(mailer.sent[0].text).toContain('karena Anda mendukung Campaign ini');
  });

  it('a Donor with an anonymous and a named Donation is greeted without a name, whichever comes first', async () => {
    for (const order of [[true, false], [false, true]]) {
      const mailer = new MockMailer();
      const { db } = dbWith(order.map((anon, i) => registered(`d${i}`, 'siti@example.test', { isAnonymous: anon })));
      await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);
      expect(mailer.sent).toHaveLength(1);
      expect(mailer.sent[0].text.startsWith('Halo,')).toBe(true);
    }
  });

  describe('frequency limit (one emailed update per Campaign per WIB calendar day)', () => {
    it('counts the Campaign\'s earlier updates since the start of this update\'s WIB day', async () => {
      const { db, count } = dbWith([]);
      await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, new MockMailer());
      // 10:00Z on 30 Oct = 17:00 WIB on 30 Oct; the WIB day began 29 Oct 17:00Z.
      const earlier = rendered(count.mock.calls[0][0].where);
      expect(earlier.sql).toBe(
        '("CampaignUpdate"."campaignId" = $1 and "CampaignUpdate"."id" <> $2 and ' +
          '"CampaignUpdate"."createdAt" >= $3 and "CampaignUpdate"."createdAt" < $4)',
      );
      expect(earlier.params).toEqual([
        'c-1',
        'upd-1',
        '2026-10-29T17:00:00.000Z',
        UPDATE.createdAt.toISOString(),
      ]);
    });

    it('moves the day boundary at 17:00Z (midnight WIB)', async () => {
      for (const [at, from] of [
        ['2026-10-30T16:59:00Z', '2026-10-29T17:00:00Z'],
        ['2026-10-30T17:00:00Z', '2026-10-30T17:00:00Z'],
      ]) {
        const { db, count } = dbWith([], { ...UPDATE, createdAt: new Date(at) });
        await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, new MockMailer());
        expect(rendered(count.mock.calls[0][0].where).params[2]).toBe(new Date(from).toISOString());
      }
    });

    it('sends nothing when an earlier update exists on the same WIB day', async () => {
      const mailer = new MockMailer();
      const { db, findMany } = dbWith([registered('d1', 'siti@example.test')], UPDATE, 1);
      const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);
      expect(result).toEqual({ recipients: 0, sent: 0 });
      expect(mailer.sent).toHaveLength(0);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('still emails an update 23 hours after the previous one when that falls on another WIB day', async () => {
      // previous update 30 Oct 16:30Z (23:30 WIB, the 30th); this one is 1 hour later, 00:30 WIB on the 31st.
      const mailer = new MockMailer();
      const update = { ...UPDATE, createdAt: new Date('2026-10-30T17:30:00Z') }; // 00:30 WIB on the 31st
      const { db, count } = dbWith([registered('d1', 'siti@example.test')], update, 0);
      const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);
      expect(rendered(count.mock.calls[0][0].where).params[2]).toBe('2026-10-30T17:00:00.000Z');
      expect(result.sent).toBe(1);
    });
  });

  describe('circuit breaker', () => {
    it('stops after 5 consecutive failures and logs one line without addresses', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const send = vi.fn().mockRejectedValue(new Error('relay down'));
      const failing: Mailer = { name: 'failing', send };
      const donations = Array.from({ length: 9 }, (_, i) => registered(`d${i}`, `donor${i}@example.test`));
      const { db } = dbWith(donations);

      const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, failing);

      expect(send).toHaveBeenCalledTimes(5);
      expect(result.sent).toBe(0);
      const aborted = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('campaign_update_notify_aborted'));
      expect(aborted).toHaveLength(1);
      expect(aborted[0]).not.toContain('example.test');
      expect(JSON.parse(aborted[0])).toMatchObject({ updateId: 'upd-1', consecutiveFailures: 5 });
    });

    it('a success resets the count', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      let n = 0;
      const send = vi.fn().mockImplementation(async () => {
        n += 1;
        if (n % 5 !== 0) throw new Error('flaky');
      });
      const donations = Array.from({ length: 12 }, (_, i) => registered(`d${i}`, `donor${i}@example.test`));
      const { db } = dbWith(donations);

      await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, { name: 'flaky', send });

      expect(send).toHaveBeenCalledTimes(12);
    });
  });

  describe('state at send time', () => {
    it.each(['DRAFT', 'SUBMITTED', 'REJECTED', 'SUSPENDED', 'CANCELLED'])('sends nothing for a %s Campaign', async (status) => {
      const mailer = new MockMailer();
      const update = { ...UPDATE, campaign: { ...UPDATE.campaign, lifecycleStatus: status } };
      const { db, findMany } = dbWith([registered('d1', 'siti@example.test')], update);
      const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);
      expect(result).toEqual({ recipients: 0, sent: 0 });
      expect(mailer.sent).toHaveLength(0);
      expect(findMany).not.toHaveBeenCalled();
    });

    it.each(['ACTIVE', 'COMPLETED', 'EXPIRED'])('sends for a %s Campaign', async (status) => {
      const mailer = new MockMailer();
      const update = { ...UPDATE, campaign: { ...UPDATE.campaign, lifecycleStatus: status } };
      const { db } = dbWith([registered('d1', 'siti@example.test')], update);
      expect((await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer)).sent).toBe(1);
    });

    it('re-reads the status every 50 recipients and stops when the Campaign is suspended meanwhile', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mailer = new MockMailer();
      const donations = Array.from({ length: 120 }, (_, i) => registered(`d${i}`, `donor${i}@example.test`));
      const { db, campaignFind } = dbWith(donations);
      campaignFind.mockResolvedValue({ lifecycleStatus: 'SUSPENDED' });

      const result = await notifyDonorsOfCampaignUpdate(db, { updateId: 'upd-1' }, mailer);

      expect(result.sent).toBe(50);
      expect(result.recipients).toBe(120);
      const stopped = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('campaign_update_notify_stopped'));
      expect(stopped).toHaveLength(1);
      expect(JSON.parse(stopped[0])).toMatchObject({ campaignId: 'c-1', status: 'SUSPENDED', sent: 50 });
      expect(stopped[0]).not.toContain('example.test');
    });
  });
});
