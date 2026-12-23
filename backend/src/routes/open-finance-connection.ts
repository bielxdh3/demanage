import { Router } from 'express';

import { badRequest } from '@/http/errors';
import { bodyOf, requireUserId } from '@/http/request';
import { requireAuth } from '@/middlewares/require-auth';
import {
  getProviderConnection,
  removeProviderConnection,
  setProviderPaused,
  syncProviderConnection,
} from '@/services/open-finance-connection';

const router = Router();
router.use(requireAuth);

router.get('/connection', async (req, res) => {
  res.json(await getProviderConnection(requireUserId(req)));
});

router.put('/connection', async (req, res) => {
  const { paused } = bodyOf(req);
  if (typeof paused !== 'boolean') throw badRequest('Informe paused');
  res.json(await setProviderPaused(requireUserId(req), paused));
});

router.delete('/connection', async (req, res) => {
  res.json(await removeProviderConnection(requireUserId(req)));
});

router.post('/sync', async (req, res) => {
  res.json(await syncProviderConnection(requireUserId(req)));
});

export default router;
