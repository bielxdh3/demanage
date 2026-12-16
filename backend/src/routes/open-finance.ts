import { Router } from 'express';

import { bodyOf, requireUserId } from '@/http/request';
import { requireAuth } from '@/middlewares/require-auth';
import {
  disconnectOpenFinance,
  getOpenFinanceState,
  saveFakePluggyCredentials,
  syncFakePluggy,
} from '@/services/open-finance';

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

export default router;
