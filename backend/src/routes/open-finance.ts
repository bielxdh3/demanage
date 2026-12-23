import { Router } from 'express';

import { bodyOf, paramOf, requireUserId } from '@/http/request';
import { requireAuth } from '@/middlewares/require-auth';
import {
  disconnectOpenFinance,
  getOpenFinanceState,
  saveFakePluggyCredentials,
  syncFakePluggy,
} from '@/services/open-finance';
import {
  getPluggyProviderPreview,
  getPluggyProviderStatus,
  importPluggyTransaction,
  mapPluggyAccountToCard,
} from '@/services/open-finance-provider';

const router = Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
  res.json(await getOpenFinanceState(requireUserId(req)));
});

router.put('/credentials', async (req, res) => {
  res.json(await saveFakePluggyCredentials(requireUserId(req), bodyOf(req)));
});

router.post('/sync', async (req, res) => {
  res.json(await syncFakePluggy(requireUserId(req)));
});

router.delete('/credentials', async (req, res) => {
  res.json(await disconnectOpenFinance(requireUserId(req)));
});

router.get('/provider', (req, res) => {
  res.json(getPluggyProviderStatus(requireUserId(req)));
});

router.post('/provider/import', async (req, res) => {
  res.json(await importPluggyTransaction(requireUserId(req), bodyOf(req)));
});

router.get('/provider/preview', async (req, res) => {
  res.json(
    await getPluggyProviderPreview(
      requireUserId(req),
      req.query.refresh === 'true',
    ),
  );
});

router.put('/provider/accounts/:accountId/card', async (req, res) => {
  const { cardId } = bodyOf(req);
  res.json(
    await mapPluggyAccountToCard(
      requireUserId(req),
      paramOf(req, 'accountId'),
      cardId,
    ),
  );
});

export default router;
