import { Router, type NextFunction, type Request, type Response } from 'express';
import { createAuthRateLimiter } from '../middleware/authRateLimiter';
import { requireAdmin, requirePermission } from '../middleware/requireAdmin';
import type { AdminUserService } from '../services/AdminUserService';
import type { TokenService } from '../services/tokenService';
import ReservationController from './reservationController';

function requireCustomer(tokens: TokenService) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = token ? await tokens.verifyCustomerAccessToken(token) : null;

    if (!payload || typeof payload.userId !== 'number') {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    res.locals.customerId = payload.userId;
    next();
  };
}

export function createReservationRouter(tokens: TokenService, adminService: AdminUserService): Router {
  const router = Router();
  const requireCustomerAuth = requireCustomer(tokens);

  const rejectCustomerOnAdminRoute = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (token && (await tokens.verifyCustomerAccessToken(token))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  };

  const requireCurrentAdmin = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const admin = await adminService.findById(res.locals.admin?.adminId ?? -1);
      if (!admin) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      res.locals.currentAdmin = admin;
      next();
    } catch (error) {
      console.error('Admin lookup failed', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };

  // Checkout - Create reservation from basket
  router.post('/checkout/reserve', requireCustomerAuth, ReservationController.createCheckoutReservation);

  // Get active reservation
  router.get('/reservations/active', requireCustomerAuth, ReservationController.getActiveReservation);

  // Cancel reservation (continue shopping)
  router.post('/reservations/cancel', requireCustomerAuth, ReservationController.cancelReservation);

  // Convert reservation to order (after payment)
  router.post('/orders/from-reservation', requireCustomerAuth, ReservationController.convertToOrder);

  // Get available quantity for product (accounting for reservations)
  router.get('/products/:productId/available-quantity', ReservationController.getAvailableQuantity);

  // Admin cleanup (for testing/admin)
  router.post(
    '/admin/cleanup-reservations',
    createAuthRateLimiter(),
    rejectCustomerOnAdminRoute,
    requireAdmin(tokens),
    requireCurrentAdmin,
    requirePermission('inventory', 'update'),
    ReservationController.cleanupExpiredReservations,
  );

  return router;
}

export default createReservationRouter;
