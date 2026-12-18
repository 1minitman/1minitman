import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0207_support_delete_safe_authorship.sql (MOD-14-DB-followup-delete-safe-authorship,
// P-0682, TRX-462, GAP-MOD14-18): the deletion of a referenced row now goes through MOD-14's five
// foreign keys. An admin who approved or natively reviewed help content, or wrote an agent message,
// cannot be deleted (RESTRICT). A member's users row can be deleted and their ticket and vote stay,
// naming no member; a new ticket or vote still names someone; outside that delete, an update cannot
// take the last name away. Every case runs as the owner in a transaction that is rolled back.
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

const member = async (tx: postgres.TransactionSql) => {
  const id = crypto.randomUUID();
  await tx`INSERT INTO users (id, email, first_name)
           VALUES (${id}, ${`e0207-${id}@example.invalid`}, 'Synthetic')`;
  return id;
};

const admin = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0207-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

const ticket = async (tx: postgres.TransactionSql, user: string | null, email: string | null) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO support_tickets (user_id, contact_email, channel)
    VALUES (${user}, ${email}, 'in_app_chat')
    RETURNING id::text`;
  return row!.id;
};

const article = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO help_articles (category_id, slug, locale, title)
    VALUES ((SELECT id FROM help_categories ORDER BY id LIMIT 1),
            ${`t-0207-${crypto.randomUUID().slice(0, 8)}`}, 'en', 'Synthetic article')
    RETURNING id::text`;
  return row!.id;
};

const ticketRow = async (tx: postgres.TransactionSql, id: string) =>
  (
    await tx<{ user_id: string | null; contact_email: string | null }[]>`
      SELECT user_id::text, contact_email FROM support_tickets WHERE id = ${id}`
  )[0];

describe.skipIf(!ready)('migration 0207: delete-safe authorship in support and help', () => {
  test('the three admin keys are ON DELETE RESTRICT, and validated', async () => {
    const rows = (
      await owner<{ name: string; action: string; valid: boolean }[]>`
      SELECT conname AS name, confdeltype::text AS action, convalidated AS valid
        FROM pg_constraint
       WHERE conname IN ('help_articles_approved_by_fkey', 'help_articles_native_reviewed_by_fkey',
                         'support_messages_author_admin_id_fkey')
       ORDER BY conname`
    ).map((row) => ({ ...row }));
    expect(rows).toEqual([
      { name: 'help_articles_approved_by_fkey', action: 'r', valid: true },
      { name: 'help_articles_native_reviewed_by_fkey', action: 'r', valid: true },
      { name: 'support_messages_author_admin_id_fkey', action: 'r', valid: true },
    ]);
  });

  test('an agent who wrote a message cannot be deleted (RESTRICT): the message keeps its agent', async () => {
    await rolledBack(async (tx) => {
      const agent = await admin(tx);
      const id = await ticket(tx, null, 'visitor@example.test');
      await tx`INSERT INTO support_messages (ticket_id, author_kind, author_admin_id, body)
               VALUES (${id}, 'agent', ${agent}, 'Hello')`;
      expect(
        await sqlState(() => tx.savepoint((sp) => sp`DELETE FROM admin_users WHERE id = ${agent}`)),
      ).toBe('23503');
    });
  });

  test("GAP-MOD14-18: a member's deletion leaves their ticket and vote, naming no member", async () => {
    await rolledBack(async (tx) => {
      const m = await member(tx);
      const onlyMember = await ticket(tx, m, null);
      const helpArticle = await article(tx);
      await tx`INSERT INTO help_article_votes (article_id, user_id, helpful)
               VALUES (${helpArticle}, ${m}, true)`;
      await tx`DELETE FROM users WHERE id = ${m}`;
      expect(await ticketRow(tx, onlyMember)).toEqual({ user_id: null, contact_email: null });
      const votes = await tx<{ user_id: string | null }[]>`
        SELECT user_id::text FROM help_article_votes WHERE article_id = ${helpArticle}`;
      expect(votes.map((row) => ({ ...row }))).toEqual([{ user_id: null }]);
    });
  });

  test('the delete also clears the member on a ticket that has a contact e-mail too', async () => {
    await rolledBack(async (tx) => {
      const m = await member(tx);
      const both = await ticket(tx, m, 'member@example.test');
      await tx`DELETE FROM users WHERE id = ${m}`;
      expect(await ticketRow(tx, both)).toEqual({
        user_id: null,
        contact_email: 'member@example.test',
      });
    });
  });

  test('a new ticket or vote that names no one is still refused (23514)', async () => {
    await rolledBack(async (tx) => {
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => ticket(sp as postgres.TransactionSql, null, null)),
        ),
      ).toBe('23514');
      const helpArticle = await article(tx);
      expect(
        await sqlState(() =>
          tx.savepoint(
            (sp) =>
              sp`INSERT INTO help_article_votes (article_id, helpful) VALUES (${helpArticle}, true)`,
          ),
        ),
      ).toBe('23514');
    });
  });

  test('outside that delete, an update cannot take the last name away (23514)', async () => {
    await rolledBack(async (tx) => {
      const m = await member(tx);
      const id = await ticket(tx, m, null);
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => sp`UPDATE support_tickets SET user_id = NULL WHERE id = ${id}`),
        ),
      ).toBe('23514');
      const visitor = await ticket(tx, null, 'visitor@example.test');
      expect(
        await sqlState(() =>
          tx.savepoint(
            (sp) => sp`UPDATE support_tickets SET contact_email = NULL WHERE id = ${visitor}`,
          ),
        ),
      ).toBe('23514');
      const helpArticle = await article(tx);
      await tx`INSERT INTO help_article_votes (article_id, user_id, helpful) VALUES (${helpArticle}, ${m}, true)`;
      expect(
        await sqlState(() =>
          tx.savepoint(
            (sp) =>
              sp`UPDATE help_article_votes SET user_id = NULL WHERE article_id = ${helpArticle}`,
          ),
        ),
      ).toBe('23514');
    });
  });
});
