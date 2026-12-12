import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { listTriageQueue } from '../../annotation/assist-suggestions.js';
import { backupDatabase } from '../../db/database-health.js';
import { decideDuplicatePair } from '../../db/transaction-duplicates.js';
import {
  dismissLifecycleNotification,
  dismissLifecycleNotifications,
  dismissObservationNotification,
  listReconciliationIssues,
} from '../../db/transaction-reconciliation.js';
import { readRecord } from '../../openfinance/money.js';
import { buildUnifiedTriageQueue } from '../triage-queue.js';
import type { WebServerContext } from './context.js';

export function registerReconciliationRoutes(app: Hono, ctx: WebServerContext): void {
  app.get('/api/transaction-reconciliation', (c) =>
    c.json({ issues: listReconciliationIssues(ctx.db) }),
  );
  app.get('/api/triage/queue', (c) =>
    c.json({
      items: buildUnifiedTriageQueue(
        listTriageQueue(ctx.db, { limit: -1, offset: 0 }),
        listReconciliationIssues(ctx.db),
      ),
    }),
  );
  app.post('/api/transaction-reconciliation/dismiss-lifecycle', async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    const events = parseLifecycleEvents(readRecord(body));
    if (!events)
      return c.json({ error: 'Expected 1 to 1000 distinct lifecycle event tokens' }, 400);
    const databasePath = ctx.resolved.config.storage.databasePath;
    const dismissed = dismissLifecycleNotifications(ctx.db, events, () => {
      if (databasePath !== ':memory:')
        backupDatabase(
          ctx.db,
          `${databasePath}.${Date.now()}-${randomUUID()}-before-lifecycle-batch-dismissal.sqlite`,
        );
    });
    if (!dismissed) return c.json({ error: 'Notifications changed. Refresh and try again.' }, 409);
    return c.json({ dismissed: events.length });
  });
  app.post('/api/transaction-reconciliation/dismiss', async (c) => {
    let body: Record<string, unknown> | null;
    try {
      body = readRecord(await c.req.json());
    } catch {
      return c.json({ error: 'Expected a JSON object' }, 400);
    }
    const id = body?.['transactionId'];
    const token = body?.['statusChangedAt'];
    const revision = body?.['observationRevision'];
    const lifecycle =
      typeof token === 'string' && token.trim().length > 0 && revision === undefined;
    const observation =
      typeof revision === 'number' &&
      Number.isSafeInteger(revision) &&
      revision > 0 &&
      token === undefined;
    if (typeof id !== 'string' || !id.trim() || lifecycle === observation)
      return c.json({ error: 'Expected transactionId and exactly one notification token' }, 400);
    const databasePath = ctx.resolved.config.storage.databasePath;
    const backup = () => {
      if (databasePath !== ':memory:')
        backupDatabase(
          ctx.db,
          `${databasePath}.${Date.now()}-${randomUUID()}-before-notification-dismissal.sqlite`,
        );
    };
    const dismissed = lifecycle
      ? dismissLifecycleNotification(ctx.db, id, token, backup)
      : observation && dismissObservationNotification(ctx.db, id, revision, backup);
    if (!dismissed) return c.json({ error: 'Notification changed. Refresh and try again.' }, 409);
    return c.json({ dismissed: true });
  });
  app.post('/api/transaction-duplicates', async (c) => {
    let body: Record<string, unknown> | null;
    try {
      body = readRecord(await c.req.json());
    } catch {
      return c.json({ error: 'Expected a JSON object' }, 400);
    }
    const selection = parseDuplicateSelection(body);
    if (!selection)
      return c.json(
        {
          error:
            'Choose exactly two distinct transactions and an explicit survivor for duplicate decisions',
        },
        400,
      );
    const databasePath = ctx.resolved.config.storage.databasePath;
    const backup = () => {
      if (databasePath !== ':memory:') {
        backupDatabase(
          ctx.db,
          `${databasePath}.${Date.now()}-${randomUUID()}-before-duplicate-decision.sqlite`,
        );
      }
    };
    try {
      const pair = decideDuplicatePair(ctx.db, selection.ids, selection.survivor, backup);
      return c.json({ saved: true, pair });
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : 'Unable to save duplicate decision' },
        400,
      );
    }
  });
}

function parseDuplicateSelection(
  body: Record<string, unknown> | null,
): { ids: string[]; survivor: string | null } | null {
  const ids = body?.['transactionIds'];
  const decision = body?.['decision'];
  const survivor = body?.['survivorId'];
  if (
    !Array.isArray(ids) ||
    ids.length !== 2 ||
    !ids.every((id): id is string => typeof id === 'string' && id.trim().length > 0) ||
    ids[0] === ids[1]
  )
    return null;
  if (decision === 'separate') return { ids, survivor: null };
  if (decision === 'duplicate' && typeof survivor === 'string' && ids.includes(survivor))
    return { ids, survivor };
  return null;
}

function parseLifecycleEvents(
  body: Record<string, unknown> | null,
): { transactionId: string; statusChangedAt: string }[] | null {
  const events = body?.['events'];
  if (!Array.isArray(events) || events.length === 0 || events.length > 1000) return null;
  const result: { transactionId: string; statusChangedAt: string }[] = [];
  const seen = new Set<string>();
  for (const value of events) {
    const event = readRecord(value);
    const transactionId = event?.['transactionId'];
    const statusChangedAt = event?.['statusChangedAt'];
    if (
      typeof transactionId !== 'string' ||
      !transactionId.trim() ||
      typeof statusChangedAt !== 'string' ||
      !statusChangedAt.trim() ||
      Object.keys(event ?? {}).some(
        (key) => key !== 'transactionId' && key !== 'statusChangedAt',
      ) ||
      seen.has(transactionId)
    )
      return null;
    seen.add(transactionId);
    result.push({ transactionId, statusChangedAt });
  }
  return result;
}
