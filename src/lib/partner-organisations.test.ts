// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { Database } from '@/db';
import {
  FundraiserAlreadyLinkedError,
  FundraiserOnOrganisationTeamError,
  FundraisingPermitNotFoundError,
  grantKindAuthorisation,
  InvalidPartnerOrganisationError,
  KindAuthorisationNotFoundError,
  OwnPartnerOrganisationError,
  PartnerOrganisationNotFoundError,
  recordFundraisingPermit,
  registerPartnerOrganisation,
  sponsorOptionsFor,
  toRegisterView,
  updateFundraisingPermit,
  updateKindAuthorisation,
  updatePartnerOrganisation,
} from './partner-organisations';
import { domainErrorToHttp } from './domain-errors';
import { readResponsiblePersonPhone, sealResponsiblePersonPhone } from './contact-fields';
import {
  fundraisingPermitRow,
  kindAuthorisationRow,
  partnerOrganisationRow,
} from '../../tests/support/in-memory-campaign-db';
import { setUpRegisterDb, TEST_DATABASE_URL, type RegisterSeed } from '../../tests/support/register-world';

/**
 * A Verifier registers a Partner Organisation after checking its legal
 * documents, linked to the one Fundraiser account that acts for it, and
 * records its Fundraising Permits (prd-compliance 10; CONTEXT.md, Partner
 * Organisation, Fundraising Permit). Every registration and change is
 * audited with who and when, before and after.
 */
const NOW = new Date('2026-09-26T10:00:00Z');
// Sealed as the database holds them (ADR 0012): the Verifier's typed address
// is matched against the lookup HMAC.
const USERS = [
  { id: 'yiem-account', name: 'YIEM', email: 'yiem@example.org' },
  { id: 'verifier-1', name: 'Verifier', email: 'verifier@example.org' },
];

const holder = { db: null as unknown as Database };
const register = setUpRegisterDb('lib', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

// The address and the person responsible a Verifier records at registration
// (PKS pasal 3.2). The telephone is typed in a Verifier's usual way.
const PROFILE = {
  address: 'Jl. Merdeka No. 17, Garut, Jawa Barat',
  responsiblePersonName: 'Siti Rahma',
  responsiblePersonTitle: 'Ketua Pengurus',
  responsiblePersonPhone: '0812-3456-7890',
};

async function seeded(seed: RegisterSeed = {}) {
  await register.seed({ users: USERS, ...seed });
  return holder.db;
}

describeDb('registerPartnerOrganisation', () => {
  it('registers the organisation linked to the account with that email, and audits it', async () => {
    await seeded();

    const organisation = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: '  Yayasan Indonesia Emas Merdeka ',
      fundraiserEmail: ' yiem@example.org ',
      acceptsIndividualCampaigns: true,
      now: NOW,
    });

    expect((await register.organisations())).toEqual([
      {
        id: organisation.id,
        name: 'Yayasan Indonesia Emas Merdeka',
        fundraiserId: 'yiem-account',
        acceptsIndividualCampaigns: true,
        registeredById: 'verifier-1',
        registeredAt: NOW,
        address: 'Jl. Merdeka No. 17, Garut, Jawa Barat',
        responsiblePersonName: 'Siti Rahma',
        responsiblePersonTitle: 'Ketua Pengurus',
        responsiblePersonPhoneCiphertext: expect.any(String),
        responsiblePersonPhoneKeyId: expect.any(String),
      },
    ]);
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        partnerOrganisationId: organisation.id,
        permitId: null,
        action: 'REGISTERED',
        before: null,
        after: {
          name: 'Yayasan Indonesia Emas Merdeka',
          fundraiserId: 'yiem-account',
          acceptsIndividualCampaigns: true,
          address: 'Jl. Merdeka No. 17, Garut, Jawa Barat',
          responsiblePersonName: 'Siti Rahma',
          responsiblePersonTitle: 'Ketua Pengurus',
        },
        actedById: 'verifier-1',
        actedAt: NOW,
      }),
    ]);
  });

  it('seals the responsible person\'s phone and keeps it out of the audit entry (ADR 0012)', async () => {
    await seeded();

    await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'YIEM',
      fundraiserEmail: 'yiem@example.org',
      acceptsIndividualCampaigns: true,
      now: NOW,
    });

    const row = (await register.organisations())[0];
    expect(JSON.stringify(row)).not.toContain('081234567890');
    expect(JSON.stringify(row)).not.toContain('0812-3456-7890');
    expect(readResponsiblePersonPhone(row as never)).toBe('081234567890');
    expect(JSON.stringify((await register.audits()))).not.toMatch(/0812|ciphertext/i);
  });

  it.each([
    ['a blank address', { address: ' ' }],
    ['a blank responsible person', { responsiblePersonName: '' }],
    ['a missing position', { responsiblePersonTitle: undefined }],
    ['a missing phone', { responsiblePersonPhone: undefined }],
    ['a phone that is not an Indonesian number', { responsiblePersonPhone: '12345' }],
    ['a phone with letters', { responsiblePersonPhone: '0812abc7890' }],
  ])('refuses %s with 400, writing nothing', async (_what, override) => {
    await seeded();

    const error = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'YIEM',
      fundraiserEmail: 'yiem@example.org',
      acceptsIndividualCampaigns: false,
      now: NOW,
      ...override,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
    expect(domainErrorToHttp(error)?.status).toBe(400);
    expect((await register.organisations())).toEqual([]);
  });

  it.each([
    ['a blank name', { name: ' ' }],
    ['an email no account has', { fundraiserEmail: 'nobody@example.org' }],
    ['a non-boolean acceptsIndividualCampaigns', { acceptsIndividualCampaigns: 'ya' }],
  ])('refuses %s with 400, writing nothing', async (_what, override) => {
    await seeded();

    const error = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'YIEM',
      fundraiserEmail: 'yiem@example.org',
      acceptsIndividualCampaigns: false,
      now: NOW,
      ...override,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
    expect(domainErrorToHttp(error)?.status).toBe(400);
    expect((await register.organisations())).toEqual([]);
    expect((await register.audits())).toEqual([]);
  });

  it('refuses an account that already acts for another organisation with 409', async () => {
    await seeded({ organisations: [partnerOrganisationRow({ fundraiserId: 'yiem-account' })] });

    const error = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'Yayasan Kedua',
      fundraiserEmail: 'yiem@example.org',
      acceptsIndividualCampaigns: false,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FundraiserAlreadyLinkedError);
    expect(domainErrorToHttp(error)?.status).toBe(409);
    expect((await register.organisations())).toHaveLength(1);
  });

  it('answers the same 409 when another registration of the account commits first (the unique fundraiserId)', async () => {
    const database = await seeded();
    // Uncommitted, so the command's own check does not see it: only the unique
    // index can refuse (Postgres 23505).
    const writer = await register.pool().connect();
    let pending: Promise<unknown>;
    try {
      await writer.query('BEGIN');
      await writer.query(
        'INSERT INTO "PartnerOrganisation" (id, name, "fundraiserId", "registeredById") VALUES ($1, $2, $3, $4)',
        ['rival', 'Yayasan Lain', 'yiem-account', 'verifier-1'],
      );
      pending = registerPartnerOrganisation(database, {
        ...PROFILE,
        actorId: 'verifier-1',
        name: 'YIEM',
        fundraiserEmail: 'yiem@example.org',
        acceptsIndividualCampaigns: true,
        now: NOW,
      }).catch((e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }

    expect(await pending).toBeInstanceOf(FundraiserAlreadyLinkedError);
    expect(await register.audits()).toEqual([]);
  });

  it('holds the organisation row while a change reads and writes it', async () => {
    const database = await seeded({ organisations: [partnerOrganisationRow()] });
    const writer = await register.pool().connect();
    let settled = false;
    let pending: Promise<unknown>;
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE "PartnerOrganisation" SET name = $1 WHERE id = $2', ['Nama Baru', 'partner-1']);
      pending = updatePartnerOrganisation(database, {
        actorId: 'verifier-2',
        organisationId: 'partner-1',
        changes: { acceptsIndividualCampaigns: false },
        now: NOW,
      }).finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(settled).toBe(false);
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }
    await pending;

    // `before` is the state the change replaced, not the one read before the wait.
    expect((await register.audits())[0]!.before).toMatchObject({ name: 'Nama Baru', acceptsIndividualCampaigns: true });
  });

  it('refuses an account on another organisation\'s team with 409: the primary account holds money access a team member never has (ticket E4)', async () => {
    await seeded({ members: ['yiem-account'] });

    const error = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'Yayasan Kedua',
      fundraiserEmail: 'yiem@example.org',
      acceptsIndividualCampaigns: false,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FundraiserOnOrganisationTeamError);
    expect(domainErrorToHttp(error)?.status).toBe(409);
    expect((await register.organisations())).toEqual([]);
  });

  it('refuses a Verifier linking their own account with 403', async () => {
    await seeded();

    const error = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'Yayasan Sendiri',
      fundraiserEmail: 'verifier@example.org',
      acceptsIndividualCampaigns: false,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OwnPartnerOrganisationError);
    expect(domainErrorToHttp(error)?.status).toBe(403);
    expect((await register.organisations())).toEqual([]);
  });
});

describeDb('toRegisterView', () => {
  it('drops the sealed phone columns and shows the Verifier the number, null when none was recorded', async () => {
    await seeded();
    const organisation = await registerPartnerOrganisation(holder.db, {
      ...PROFILE,
      actorId: 'verifier-1',
      name: 'YIEM',
      fundraiserEmail: 'yiem@example.org',
      acceptsIndividualCampaigns: true,
      now: NOW,
    });

    const view = toRegisterView(organisation as never);

    expect(view).toMatchObject({ address: PROFILE.address, responsiblePersonPhone: '081234567890' });
    expect(Object.keys(view).some((key) => /Ciphertext|KeyId/.test(key))).toBe(false);
    expect(
      toRegisterView({ responsiblePersonPhoneCiphertext: null, responsiblePersonPhoneKeyId: null }).responsiblePersonPhone,
    ).toBeNull();
  });
});

describeDb('updatePartnerOrganisation', () => {
  // An organisation registered before PKS 3.2 has no address or responsible person.
  const ORGANISATION_STATE = {
    name: 'Yayasan Contoh Peduli',
    fundraiserId: 'partner-fundraiser-1',
    acceptsIndividualCampaigns: true,
    address: null,
    responsiblePersonName: null,
    responsiblePersonTitle: null,
  };

  it('fills in the address and the person responsible of an older organisation, auditing it without the phone', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: {
        address: PROFILE.address,
        responsiblePersonName: PROFILE.responsiblePersonName,
        responsiblePersonTitle: PROFILE.responsiblePersonTitle,
        responsiblePersonPhone: PROFILE.responsiblePersonPhone,
      },
      now: NOW,
    });

    const row = (await register.organisations())[0];
    expect(row).toMatchObject({ address: PROFILE.address, responsiblePersonName: 'Siti Rahma', responsiblePersonTitle: 'Ketua Pengurus' });
    expect(readResponsiblePersonPhone(row as never)).toBe('081234567890');
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        action: 'UPDATED',
        before: ORGANISATION_STATE,
        after: {
          ...ORGANISATION_STATE,
          address: PROFILE.address,
          responsiblePersonName: 'Siti Rahma',
          responsiblePersonTitle: 'Ketua Pengurus',
          responsiblePersonPhoneChanged: true,
        },
      }),
    ]);
    expect(JSON.stringify((await register.audits()))).not.toMatch(/0812|ciphertext/i);
  });

  it('does not count the same phone, typed another way, as a change: no audit entry, no re-seal', async () => {
    await seeded({
      organisations: [
        partnerOrganisationRow({ address: 'Jl. Merdeka 1', ...sealResponsiblePersonPhone('081234567890') }),
      ],
    });
    const sealedBefore = { ...(await register.organisations())[0] };

    await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { address: 'Jl. Merdeka 1', responsiblePersonPhone: '0812 3456 7890' },
      now: NOW,
    });

    expect((await register.audits())).toEqual([]);
    expect((await register.organisations())[0]).toEqual(sealedBefore);
  });

  it('audits a changed phone, and only that, when the address is saved unchanged beside it', async () => {
    await seeded({
      organisations: [
        partnerOrganisationRow({ address: 'Jl. Merdeka 1', ...sealResponsiblePersonPhone('081234567890') }),
      ],
    });

    await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { address: 'Jl. Merdeka 1', responsiblePersonPhone: '081999999999' },
      now: NOW,
    });

    expect(readResponsiblePersonPhone((await register.organisations())[0] as never)).toBe('081999999999');
    expect((await register.audits())).toEqual([
      expect.objectContaining({ after: expect.objectContaining({ responsiblePersonPhoneChanged: true }) }),
    ]);
  });

  it('refuses a phone typed longer than the text limit before reading any of it as a number', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const error = await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { responsiblePersonPhone: `0812${' '.repeat(400)}34567890` },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
    expect((await register.audits())).toEqual([]);
  });

  it('refuses a phone that is not an Indonesian number, changing nothing', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const error = await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { responsiblePersonPhone: 'abc' },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
    expect((await register.audits())).toEqual([]);
  });

  it('changes whether it accepts individual Campaigns, auditing before and after', async () => {
    await seeded({ organisations: [partnerOrganisationRow({ acceptsIndividualCampaigns: true })] });

    await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { acceptsIndividualCampaigns: false },
      now: NOW,
    });

    expect((await register.organisations())[0].acceptsIndividualCampaigns).toBe(false);
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        action: 'UPDATED',
        before: { ...ORGANISATION_STATE, acceptsIndividualCampaigns: true },
        after: { ...ORGANISATION_STATE, acceptsIndividualCampaigns: false },
        actedById: 'verifier-2',
        actedAt: NOW,
      }),
    ]);
  });

  it('writes no audit entry for a change that leaves it as it was', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { name: 'Yayasan Contoh Peduli' },
      now: NOW,
    });

    expect((await register.audits())).toEqual([]);
  });

  it('answers 404 for an unknown organisation', async () => {
    const error = await updatePartnerOrganisation(await seeded(), {
      actorId: 'verifier-2',
      organisationId: 'missing',
      changes: { name: 'X' },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PartnerOrganisationNotFoundError);
    expect(domainErrorToHttp(error)?.status).toBe(404);
  });

  it('refuses the organisation\'s own linked account acting as Verifier on it', async () => {
    await seeded({ organisations: [partnerOrganisationRow({ fundraiserId: 'verifier-2' })] });

    const error = await updatePartnerOrganisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      changes: { acceptsIndividualCampaigns: false },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OwnPartnerOrganisationError);
  });
});

describeDb('recordFundraisingPermit', () => {
  const PERMIT = {
    number: ' 123/PUB/2026 ',
    issuer: 'Kementerian Sosial',
    kinds: ['DONATION', 'WAKAF'],
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2026-12-31T16:59:59.999Z',
  };

  it('records a dated permit for the Kinds it covers, and audits it', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const permit = await recordFundraisingPermit(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      ...PERMIT,
      now: NOW,
    });

    expect((await register.permits())).toEqual([
      {
        id: permit.id,
        partnerOrganisationId: 'partner-1',
        number: '123/PUB/2026',
        issuer: 'Kementerian Sosial',
        kinds: ['DONATION', 'WAKAF'],
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
        validTo: new Date('2026-12-31T16:59:59.999Z'),
        recordedById: 'verifier-2',
        recordedAt: NOW,
      },
    ]);
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        partnerOrganisationId: 'partner-1',
        permitId: permit.id,
        action: 'PERMIT_RECORDED',
        before: null,
        after: {
          number: '123/PUB/2026',
          issuer: 'Kementerian Sosial',
          kinds: ['DONATION', 'WAKAF'],
          validFrom: '2026-01-01T00:00:00.000Z',
          validTo: '2026-12-31T16:59:59.999Z',
        },
        actedById: 'verifier-2',
        actedAt: NOW,
      }),
    ]);
  });

  it.each([
    ['a blank number', { number: '' }],
    ['a blank issuer', { issuer: '  ' }],
    ['no Kind', { kinds: [] }],
    ['an unknown Kind', { kinds: ['SEDEKAH'] }],
    ['an invalid date', { validFrom: 'besok' }],
    ['an end before its start', { validFrom: '2027-01-01T00:00:00.000Z' }],
  ])('refuses %s with 400, writing nothing', async (_what, override) => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const error = await recordFundraisingPermit(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      ...PERMIT,
      ...override,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
    expect((await register.permits())).toEqual([]);
    expect((await register.audits())).toEqual([]);
  });
});

describeDb('updateFundraisingPermit', () => {
  it('extends a permit on renewal, auditing before and after', async () => {
    await seeded({
      organisations: [partnerOrganisationRow()],
      permits: [fundraisingPermitRow({ validTo: new Date('2026-12-31T00:00:00.000Z') })],
    });

    await updateFundraisingPermit(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      permitId: 'permit-1',
      changes: { validTo: '2027-12-31T00:00:00.000Z' },
      now: NOW,
    });

    expect((await register.permits())[0].validTo).toEqual(new Date('2027-12-31T00:00:00.000Z'));
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        permitId: 'permit-1',
        action: 'PERMIT_UPDATED',
        before: expect.objectContaining({ validTo: '2026-12-31T00:00:00.000Z' }),
        after: expect.objectContaining({ validTo: '2027-12-31T00:00:00.000Z' }),
        actedById: 'verifier-2',
      }),
    ]);
  });

  it('answers 404 for a permit of another organisation', async () => {
    await seeded({
      organisations: [partnerOrganisationRow(), partnerOrganisationRow({ id: 'partner-2', fundraiserId: 'x' })],
      permits: [fundraisingPermitRow()],
    });

    const error = await updateFundraisingPermit(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-2',
      permitId: 'permit-1',
      changes: { issuer: 'Dinas Sosial' },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FundraisingPermitNotFoundError);
    expect(domainErrorToHttp(error)?.status).toBe(404);
  });

  it('refuses a change that would end the permit before it starts', async () => {
    await seeded({ organisations: [partnerOrganisationRow()], permits: [fundraisingPermitRow()] });

    const error = await updateFundraisingPermit(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      permitId: 'permit-1',
      changes: { validTo: '2019-01-01T00:00:00.000Z' },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
  });
});

describeDb('grantKindAuthorisation', () => {
  const AUTHORISATION_PARAMS = {
    kind: 'WAKAF',
    documentReference: ' SK Pengukuhan Nazhir 001/2026 ',
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2026-12-31T16:59:59.999Z',
  };

  it('grants a dated Kind Authorisation for one non-donation Kind, and audits it', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const authorisation = await grantKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      ...AUTHORISATION_PARAMS,
      now: NOW,
    });

    expect((await register.kindAuthorisations())).toEqual([
      {
        id: authorisation.id,
        partnerOrganisationId: 'partner-1',
        kind: 'WAKAF',
        documentReference: 'SK Pengukuhan Nazhir 001/2026',
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
        validTo: new Date('2026-12-31T16:59:59.999Z'),
        grantedById: 'verifier-2',
        grantedAt: NOW,
        expiryWarningSentAt: null,
      },
    ]);
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        partnerOrganisationId: 'partner-1',
        kindAuthorisationId: authorisation.id,
        permitId: null,
        action: 'KIND_AUTHORISATION_GRANTED',
        before: null,
        after: {
          kind: 'WAKAF',
          documentReference: 'SK Pengukuhan Nazhir 001/2026',
          validFrom: '2026-01-01T00:00:00.000Z',
          validTo: '2026-12-31T16:59:59.999Z',
        },
        actedById: 'verifier-2',
        actedAt: NOW,
      }),
    ]);
  });

  it('records a Kind Authorisation for zakat: recording a licence is not collecting (ADR 0028)', async () => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const authorisation = await grantKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      ...AUTHORISATION_PARAMS,
      kind: 'ZAKAT',
      documentReference: 'SK Pengukuhan Amil 001/2026',
      now: NOW,
    });

    expect(authorisation.kind).toBe('ZAKAT');
    expect((await register.kindAuthorisations())).toHaveLength(1);
  });

  it.each([
    ['a blank document reference', { documentReference: ' ' }],
    ['an unknown Kind', { kind: 'SEDEKAH' }],
    ['donation, which needs no Kind Authorisation', { kind: 'DONATION' }],
    ['an invalid date', { validFrom: 'besok' }],
    ['an end before its start', { validFrom: '2027-01-01T00:00:00.000Z' }],
  ])('refuses %s with 400, writing nothing', async (_what, override) => {
    await seeded({ organisations: [partnerOrganisationRow()] });

    const error = await grantKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      ...AUTHORISATION_PARAMS,
      ...override,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
    expect((await register.kindAuthorisations())).toEqual([]);
    expect((await register.audits())).toEqual([]);
  });

  it('refuses the organisation\'s own linked account acting as Verifier on it', async () => {
    await seeded({ organisations: [partnerOrganisationRow({ fundraiserId: 'verifier-2' })] });

    const error = await grantKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      ...AUTHORISATION_PARAMS,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OwnPartnerOrganisationError);
  });
});

describeDb('updateKindAuthorisation', () => {
  it('extends a Kind Authorisation on renewal, auditing before and after', async () => {
    await seeded({
      organisations: [partnerOrganisationRow()],
      kindAuthorisations: [kindAuthorisationRow({ validTo: new Date('2026-12-31T00:00:00.000Z') })],
    });

    await updateKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      kindAuthorisationId: 'kind-authorisation-1',
      changes: { validTo: '2027-12-31T00:00:00.000Z' },
      now: NOW,
    });

    expect((await register.kindAuthorisations())[0].validTo).toEqual(new Date('2027-12-31T00:00:00.000Z'));
    expect((await register.audits())).toEqual([
      expect.objectContaining({
        kindAuthorisationId: 'kind-authorisation-1',
        action: 'KIND_AUTHORISATION_UPDATED',
        before: expect.objectContaining({ validTo: '2026-12-31T00:00:00.000Z' }),
        after: expect.objectContaining({ validTo: '2027-12-31T00:00:00.000Z' }),
        actedById: 'verifier-2',
      }),
    ]);
  });

  it('answers 404 for a Kind Authorisation of another organisation', async () => {
    await seeded({
      organisations: [partnerOrganisationRow(), partnerOrganisationRow({ id: 'partner-2', fundraiserId: 'x' })],
      kindAuthorisations: [kindAuthorisationRow()],
    });

    const error = await updateKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-2',
      kindAuthorisationId: 'kind-authorisation-1',
      changes: { documentReference: 'SK Baru' },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KindAuthorisationNotFoundError);
    expect(domainErrorToHttp(error)?.status).toBe(404);
  });

  it('refuses a change that would end it before it starts', async () => {
    await seeded({
      organisations: [partnerOrganisationRow()],
      kindAuthorisations: [kindAuthorisationRow()],
    });

    const error = await updateKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      kindAuthorisationId: 'kind-authorisation-1',
      changes: { validTo: '2019-01-01T00:00:00.000Z' },
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidPartnerOrganisationError);
  });

  it('writes no audit entry for a change that leaves it as it was', async () => {
    await seeded({
      organisations: [partnerOrganisationRow()],
      kindAuthorisations: [kindAuthorisationRow()],
    });

    await updateKindAuthorisation(holder.db, {
      actorId: 'verifier-2',
      organisationId: 'partner-1',
      kindAuthorisationId: 'kind-authorisation-1',
      changes: { kind: 'WAKAF' },
      now: NOW,
    });

    expect((await register.audits())).toEqual([]);
  });
});

describeDb('sponsorOptionsFor', () => {
  it('gives an organisation\'s linked account its own organisation and nothing to choose', async () => {
    await seeded({ organisations: [partnerOrganisationRow({ fundraiserId: 'yiem-account' })] });

    expect(await sponsorOptionsFor(holder.db, 'yiem-account')).toEqual({
      own: { id: 'partner-1', name: 'Yayasan Contoh Peduli' },
      sponsors: [],
    });
  });

  it('offers an individual Fundraiser only the organisations accepting individual Campaigns, by name', async () => {
    await seeded({
      organisations: [
        partnerOrganisationRow({ id: 'p-b', name: 'Yayasan B', fundraiserId: 'b' }),
        partnerOrganisationRow({ id: 'p-closed', name: 'Yayasan Tertutup', fundraiserId: 'c', acceptsIndividualCampaigns: false }),
        partnerOrganisationRow({ id: 'p-a', name: 'Yayasan A', fundraiserId: 'a' }),
      ],
    });

    expect(await sponsorOptionsFor(holder.db, 'someone')).toEqual({
      own: null,
      sponsors: [
        { id: 'p-a', name: 'Yayasan A' },
        { id: 'p-b', name: 'Yayasan B' },
      ],
    });
  });
});
