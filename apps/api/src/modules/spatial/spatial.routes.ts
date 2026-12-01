import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import { spatialController } from './spatial.controller.js';

export const spatialRoutes = Router();

/**
 * Authoritative Room Spatial Snapshot read endpoint (fallback / initial hydration).
 * Realtime Socket.IO handlers are deferred to S4.3.
 */
spatialRoutes.get('/rooms/:roomId/spatial', requireAuth, (req, res, next) => {
  spatialController.getSpatialSnapshot(req, res, next);
});
