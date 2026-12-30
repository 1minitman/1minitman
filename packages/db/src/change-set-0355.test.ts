import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0355_delete_safe_offer_and_group_keys.sql (P-1318, TRX-1092, GAP-MOD00-100):
// an offer campaign's approval cannot be deleted; a group with group-member DM requests is refused
// (23503) unless its requests go first in the same transaction, as the group purge does; an offer
// claim with a code cannot be deleted, and a campaign with any claim cannot be deleted either, so no
// redemption record is lost. Each has a positive control. Every case runs as the owner in a
// transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const rolledBack = async (fn: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

const sqlState = async (run: () => PromiseLike<unknown>) => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

/** Runs `query` in a savepoint, so a refusal leaves the transaction usable. */
const attempt = (tx: postgres.TransactionSql, query: (sp: postgres.TransactionSql) => unknown) =>
  sqlState(() => tx.savepoint((sp) => query(sp) as Promise<unknown>));

const short = () => crypto.randomUUID().slice(0, 8);

const admin = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0355-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

const approval = async (tx: postgres.TransactionSql) => {
  const [requester, decider] = [await admin(tx), await admin(tx)];
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by, status,
                                 decided_by, decided_at)
    VALUES ('offers.publish', 'publish', 'offer_campaigns', 'Synthetic 0355 approval',
            ${requester}::uuid, 'approved', ${decider}::uuid, now())
    RETURNING id::text`;
  return row!.id;
};

/** A campaign: a draft by default, or ended with its approval and terms. */
const campaign = async (tx: postgres.TransactionSql, approvalId: string | null = null) => {
  let terms: string | null = null;
  if (approvalId) {
    const [doc] = await tx<{ id: string }[]>`
      INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md)
      VALUES ('cookies', ${`8.${Number.parseInt(short(), 16)}`}, 'en', 'Synthetic 0355', 'Short',
              'Body')
      RETURNING id::text`;
    terms = doc!.id;
  }
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO offer_campaigns ${tx({
      slug: `c0355-${short()}`,
      name: tx.json({ en: 'Synthetic' }),
      type: 'store_trial_code',
      starts_at: new Date(Date.now() - 14 * 86_400_000).toISOString(),
      ends_at: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      ...(approvalId
        ? {
            status: 'ended',
            ended_at: new Date().toISOString(),
            eligible_countries: tx.array(['NG']),
            terms_document_id: terms,
            approval_id: approvalId,
          }
        : {}),
    })}
    RETURNING id::text`;
  return row!.id;
};

/** A draft campaign with one claim and, unless `withCode` is false, its issued code. */
const claimWithCode = async (tx: postgres.TransactionSql, withCode = true) => {
  const campaignId = await campaign(tx);
  const [pool] = await tx<{ id: string }[]>`
    INSERT INTO offer_code_pools (campaign_id, platform, store_offer_ref)
    VALUES (${campaignId}::uuid, 'ios', ${`ref-${short()}`})
    RETURNING id::text`;
  // A rejected claim is stored as written (offer_claim_guard), so no live campaign is needed.
  const [claim] = await tx<{ id: string }[]>`
    INSERT INTO offer_claims (campaign_id, channel, identifier_hash, country, status, rejection_code)
    VALUES (${campaignId}::uuid, 'email', ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))},
            'NG', 'rejected', 'offer_not_live')
    RETURNING id::text`;
  if (withCode) {
    await tx`
      INSERT INTO offer_codes (pool_id, code_hash, status, claim_id, issued_at)
      VALUES (${pool!.id}::uuid, ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))},
              'issued', ${claim!.id}::uuid, now())`;
  }
  return { campaignId, claimId: claim!.id };
};

const member = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, last_name, status, onboarding_step)
    VALUES (${`m0355.${crypto.randomUUID()}@example.test`}, 'Synthetic', 'Member', 'active', 10)
    RETURNING id::text`;
  return row!.id;
};

/** A group and one pending group-member DM request in it, with the chat it opened. */
const groupWithRequest = async (tx: postgres.TransactionSql) => {
  const [sender, recipient] = [await member(tx), await member(tx)];
  // A fixed name: a random hex suffix sometimes held five digits in a row, which the name's
  // contact rule (ck_groups_name_contact) refuses, and the test failed about one run in five.
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${sender}::uuid, 'Synthetic group', 'active', now())
    RETURNING id::text`;
  const [a, b] = sender < recipient ? [sender, recipient] : [recipient, sender];
  const [conversation] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('group_dm', ${a}::uuid, ${b}::uuid, 'request')
    RETURNING id::text`;
  const [request] = await tx<{ id: string }[]>`
    INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, group_id)
    VALUES (${conversation!.id}::uuid, ${sender}::uuid, ${recipient}::uuid, 'group_member',
            'Hi from the group', ${group!.id}::uuid)
    RETURNING id::text`;
  return { groupId: group!.id, requestId: request!.id };
};

describe.skipIf(!ready)('migration 0355: delete-safe offer and group keys', () => {
  test('the four keys have the ruled actions, and are validated', async () => {
    const rows = (
      await owner<{ name: string; action: string; valid: boolean }[]>`
      SELECT conname AS name, confdeltype::text AS action, convalidated AS valid
        FROM pg_constraint
       WHERE conname IN ('offer_campaigns_approval_id_fkey', 'dm_requests_group_id_fkey',
                         'offer_codes_claim_id_fkey', 'offer_claims_campaign_id_fkey')
       ORDER BY conname`
    ).map((row) => ({ ...row }));
    // r = RESTRICT, a = NO ACTION.
    expect(rows).toEqual([
      { name: 'dm_requests_group_id_fkey', action: 'a', valid: true },
      { name: 'offer_campaigns_approval_id_fkey', action: 'r', valid: true },
      { name: 'offer_claims_campaign_id_fkey', action: 'r', valid: true },
      { name: 'offer_codes_claim_id_fkey', action: 'r', valid: true },
    ]);
  });

  test("an ended campaign's approval cannot be deleted; an unused approval can", async () => {
    await rolledBack(async (tx) => {
      const used = await approval(tx);
      const id = await campaign(tx, used);
      expect(await attempt(tx, (sp) => sp`DELETE FROM admin_approvals WHERE id = ${used}`)).toBe(
        '23503',
      );
      const [row] = await tx<{ approval_id: string }[]>`
        SELECT approval_id::text FROM offer_campaigns WHERE id = ${id}`;
      expect(row?.approval_id).toBe(used);
      const unused = await approval(tx);
      expect(await attempt(tx, (sp) => sp`DELETE FROM admin_approvals WHERE id = ${unused}`)).toBe(
        'ok',
      );
    });
  });

  test('a group with a group-member request is refused; deleting its requests first, as the purge does, succeeds', async () => {
    await rolledBack(async (tx) => {
      const { groupId, requestId } = await groupWithRequest(tx);
      expect(await attempt(tx, (sp) => sp`DELETE FROM groups WHERE id = ${groupId}`)).toBe('23503');
      const [kept] = await tx<{ group_id: string }[]>`
        SELECT group_id::text FROM dm_requests WHERE id = ${requestId}`;
      expect(kept?.group_id).toBe(groupId);
      const purged = await attempt(tx, async (sp) => {
        await sp`DELETE FROM dm_requests WHERE kind = 'group_member' AND group_id = ${groupId}`;
        await sp`DELETE FROM groups WHERE id = ${groupId}`;
      });
      expect(purged).toBe('ok');
    });
  });

  test('a claim with an issued code cannot be deleted, nor its campaign: the redemption record stays', async () => {
    await rolledBack(async (tx) => {
      const { campaignId, claimId } = await claimWithCode(tx);
      expect(await attempt(tx, (sp) => sp`DELETE FROM offer_claims WHERE id = ${claimId}`)).toBe(
        '23503',
      );
      // offer_claims.campaign_id is RESTRICT: the campaign's delete no longer takes the claim and,
      // through its pool, the code with it.
      expect(
        await attempt(tx, (sp) => sp`DELETE FROM offer_campaigns WHERE id = ${campaignId}`),
      ).toBe('23503');
      const [row] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM offer_codes WHERE claim_id = ${claimId}`;
      expect(row?.n).toBe(1);
    });
  });

  test('a campaign with any claim cannot be deleted, even one with no code', async () => {
    await rolledBack(async (tx) => {
      const { campaignId } = await claimWithCode(tx, false);
      expect(
        await attempt(tx, (sp) => sp`DELETE FROM offer_campaigns WHERE id = ${campaignId}`),
      ).toBe('23503');
    });
  });

  test('positive control: a claim with no code is deleted; a draft with no claims is deleted with its pool and available codes', async () => {
    await rolledBack(async (tx) => {
      const { claimId } = await claimWithCode(tx, false);
      expect(await attempt(tx, (sp) => sp`DELETE FROM offer_claims WHERE id = ${claimId}`)).toBe(
        'ok',
      );
      const draft = await campaign(tx);
      const [pool] = await tx<{ id: string }[]>`
        INSERT INTO offer_code_pools (campaign_id, platform, store_offer_ref)
        VALUES (${draft}::uuid, 'android', ${`ref-${short()}`})
        RETURNING id::text`;
      await tx`
        INSERT INTO offer_codes (pool_id, code_enc, code_hash)
        VALUES (${pool!.id}::uuid, ${Buffer.from('synthetic')},
                ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))})`;
      expect(await attempt(tx, (sp) => sp`DELETE FROM offer_campaigns WHERE id = ${draft}`)).toBe(
        'ok',
      );
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM offer_codes WHERE pool_id = ${pool!.id}`;
      expect(left?.n).toBe(0);
    });
  });
});
