import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { listFilteredTransactionIds } from '../../db/transaction-query.js';
import {
  type ApiTransferPairProposal,
  confirmTransferPairs,
  DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
  DEFAULT_TRANSFER_WINDOW_HOURS,
  detectTransferGroups,
  normalizeTransferConfirmBody,
  TransferPairConflictError,
  type TransferPairProposal,
  toApiTransferPairProposal,
} from '../../transfers/detect.js';
import type { WebServerContext } from './context.js';
import { parseTransactionFiltersFromRequest } from './transaction-request.js';
import { parseValidatedJsonBody, validateWebApiBody } from './validate-body.js';

export function registerTransferRoutes(app: Hono, ctx: WebServerContext): void {
  app.get('/api/transfers/suggestions/:transactionId', async (c) => {
    const transactionId = c.req.param('transactionId');
    const suggestions: ApiTransferPairProposal[] = [];
    await detectTransferGroups(ctx.db, {
      windowHours: DEFAULT_TRANSFER_WINDOW_HOURS,
      feeToleranceCents: DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
      dryRun: true,
      anchorTransactionId: transactionId,
      onProposal: (proposal) => {
        if (proposal.source.id === transactionId || proposal.destination.id === transactionId) {
          suggestions.push(toApiTransferPairProposal(proposal));
        }
      },
    });
    if (suggestions.length === 0) return c.json({ suggestion: null });
    return c.json({ suggestions, suggestion: suggestions[0] ?? null });
  });

  app.post('/api/transfers/detect', async (c) => {
    const filters = parseTransactionFiltersFromRequest(c);
    const proposals: ApiTransferPairProposal[] = [];
    const summary = await detectTransferGroups(ctx.db, {
      windowHours: DEFAULT_TRANSFER_WINDOW_HOURS,
      feeToleranceCents: DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
      dryRun: true,
      transactionIds: listFilteredTransactionIds(ctx.db, filters),
      onProposal: (proposal) => {
        proposals.push(toApiTransferPairProposal(proposal));
      },
    });
    return c.json({ proposals, summary });
  });

  app.post('/api/transfers/confirm', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      throw new HTTPException(400, { message: 'Invalid JSON body' });
    }

    const body = validateWebApiBody<{ pairs: TransferPairProposal[] }>(
      'transferConfirm',
      normalizeTransferConfirmBody(rawBody),
    );
    try {
      const summary = confirmTransferPairs(ctx.db, body.pairs);
      return c.json({ linked: summary.groupsCreated });
    } catch (error) {
      if (error instanceof TransferPairConflictError) {
        throw new HTTPException(409, { message: error.message });
      }
      throw error;
    }
  });

  app.post('/api/transfers/link', async (c) => {
    const body = await parseValidatedJsonBody<{ sourceId: string; destinationId: string }>(
      c,
      'transferLink',
    );
    await detectTransferGroups(ctx.db, {
      windowHours: DEFAULT_TRANSFER_WINDOW_HOURS,
      feeToleranceCents: 0,
      dryRun: false,
      manualPair: { sourceId: body.sourceId, destinationId: body.destinationId },
    });
    return c.json({ linked: true });
  });

  app.delete('/api/transfers/link/:groupId', (c) => {
    const groupId = c.req.param('groupId');
    ctx.db.prepare(`DELETE FROM transfer_group_members WHERE group_id = ?`).run(groupId);
    ctx.db.prepare(`DELETE FROM transfer_groups WHERE id = ?`).run(groupId);
    return c.json({ deleted: groupId });
  });
}
