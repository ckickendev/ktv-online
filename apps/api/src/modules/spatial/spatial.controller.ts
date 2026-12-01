import { Request, Response, NextFunction } from 'express';
import { UnsupportedTopologyError } from '../../database/transaction.js';
import { sendError, sendSuccess } from '../../utils/response.js';
import { SpatialDomainError } from './spatial.errors.js';
import { spatialService } from './spatial.service.js';

export class SpatialController {
  /**
   * GET /api/v1/rooms/:roomId/spatial
   */
  public async getSpatialSnapshot(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { roomId } = req.params;
      if (!roomId) {
        sendError(res, 'Room ID is required', 400);
        return;
      }

      const snapshot = await spatialService.getSnapshot(roomId, req.user?.id);
      sendSuccess(res, snapshot, 'Room spatial snapshot retrieved successfully');
    } catch (err: unknown) {
      if (err instanceof SpatialDomainError) {
        sendError(res, err.message, err.statusCode);
        return;
      }
      if (err instanceof UnsupportedTopologyError) {
        sendError(res, err.message, 501);
        return;
      }
      next(err);
    }
  }
}

export const spatialController = new SpatialController();
