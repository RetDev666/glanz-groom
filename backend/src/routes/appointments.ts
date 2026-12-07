import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import prisma from '../lib/prisma';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { cacheGet, cacheSet, cacheInvalidate, TTL } from '../lib/cache';
import { parseBerlinOrUtcDate } from '../utils/timezone';

const router = Router();

type SizeKey = 'xs' | 's' | 'm' | 'l' | 'xl';
type DurationField = 'durationXs' | 'durationS' | 'durationM' | 'durationL' | 'durationXl';
type PriceField = 'priceXs' | 'priceS' | 'priceM' | 'priceL' | 'priceXl';

const DURATION_FIELD: Record<SizeKey, DurationField> = {
  xs: 'durationXs', s: 'durationS', m: 'durationM', l: 'durationL', xl: 'durationXl',
};
const PRICE_FIELD: Record<SizeKey, PriceField> = {
  xs: 'priceXs', s: 'priceS', m: 'priceM', l: 'priceL', xl: 'priceXl',
};

/** Normalize pet size so "XS" / " Xs " never falls back to M/L by accident. */
function normalizeSize(size: unknown): SizeKey {
  const s = String(size ?? 'm').trim().toLowerCase();
  if (s === 'xs' || s === 's' || s === 'm' || s === 'l' || s === 'xl') return s;
  return 'm';
}

function sumServiceField(
  services: Array<Record<string, unknown>>,
  field: DurationField | PriceField
): number {
  return services.reduce((sum, svc) => sum + (Number(svc[field]) || 0), 0);
}

// GET /api/appointments
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { date, startDate, endDate, groomerId, status } = req.query;
    const where: Record<string, unknown> = {};

    if (status && status !== 'all') where.status = status as string;
    
    if (groomerId && groomerId !== 'all') {
      where.groomerId = Number(groomerId);
    }
    
    if (startDate && endDate) {
      where.date = { gte: parseBerlinOrUtcDate(startDate as string, '00:00'), lte: parseBerlinOrUtcDate(endDate as string, '23:59:59') };
    } else if (startDate) {
      where.date = { gte: parseBerlinOrUtcDate(startDate as string, '00:00') };
    } else if (endDate) {
      where.date = { lte: parseBerlinOrUtcDate(endDate as string, '23:59:59') };
    } else if (date) {
      const d = parseBerlinOrUtcDate(date as string, '00:00');
      const nextDay = parseBerlinOrUtcDate(date as string, '23:59:59.999');
      where.date = { gte: d, lte: nextDay };
    }

    const appointments = await prisma.appointment.findMany({
      where,
      include: {
        client: true,
        pet: true,
        groomer: true,
        services: { include: { service: true } },
      },
      orderBy: { date: 'asc' },
    });

    // Short private cache — admin calendar/lists re-fetch often
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(appointments);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/appointments/availability — public endpoint to check busy slots
router.get('/availability', async (req: Request, res: Response) => {
  try {
    const { date, startDate, endDate } = req.query;
    if (!date && (!startDate || !endDate)) {
      return res.status(400).json({ error: 'Date or startDate/endDate is required' });
    }

    const cacheKey = `avail:${String(date || '')}:${String(startDate || '')}:${String(endDate || '')}`;
    const cached = cacheGet<unknown[]>(cacheKey);
    if (cached) {
      res.setHeader('Cache-Control', 'public, max-age=5, s-maxage=10');
      res.setHeader('X-Cache', 'HIT');
      return res.json(cached);
    }

    let dateWhere: any = {};
    if (startDate && endDate) {
      dateWhere = { gte: parseBerlinOrUtcDate(startDate as string, '00:00'), lte: parseBerlinOrUtcDate(endDate as string, '23:59:59') };
    } else {
      const d = parseBerlinOrUtcDate(date as string, '00:00');
      const nextDay = parseBerlinOrUtcDate(date as string, '23:59:59.999');
      dateWhere = { gte: d, lte: nextDay };
    }

    const appointments = await prisma.appointment.findMany({
      where: {
        date: dateWhere,
        status: { not: 'cancelled' } // Cancelled appointments don't take up time
      },
      select: {
        groomerId: true,
        date: true,
        duration: true,
      }
    });

    cacheSet(cacheKey, appointments, TTL.SHORT);
    res.setHeader('Cache-Control', 'public, max-age=5, s-maxage=10');
    res.setHeader('X-Cache', 'MISS');
    res.json(appointments);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/appointments/latest — returns the latest appointment ID for polling
router.get('/latest', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { sinceId } = req.query;

    const where: Record<string, unknown> = {};

    // Parallel: latest row (slim) + optional count for badge
    const sinceNum = sinceId && !isNaN(Number(sinceId)) ? Number(sinceId) : null;

    const [latest, newCount] = await Promise.all([
      prisma.appointment.findFirst({
        where,
        orderBy: { id: 'desc' },
        select: {
          id: true,
          date: true,
          status: true,
          client: { select: { firstName: true, lastName: true } },
        },
      }),
      sinceNum !== null
        ? prisma.appointment.count({
            where: { ...where, id: { gt: sinceNum } },
          })
        : Promise.resolve(0),
    ]);

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      ...(latest || { id: 0 }),
      newCount,
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});
// POST /api/appointments/admin-create
router.post('/admin-create', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const {
      groomerId, date, duration, notes, petName, petBreed, petSize, petNotes,
      clientFirstName, clientLastName, clientPhone, clientEmail, isBlock, serviceIds, discount,
    } = req.body;

    let finalDuration = Number(duration) || 0;
    const finalGroomerId = Number(groomerId);
    const size = normalizeSize(petSize);

    // If it's a block, we don't need a real client or pet, and status is "blocked"
    if (isBlock) {
      let client = await prisma.client.findFirst({ where: { phone: '000000000' } });
      if (!client) {
        client = await prisma.client.create({
          data: { firstName: 'System', lastName: 'Block', email: `block-${Date.now()}@local`, phone: '000000000' }
        });
      }
      let pet = await prisma.pet.findFirst({ where: { clientId: client.id, name: 'Block' } });
      if (!pet) {
        pet = await prisma.pet.create({
          data: { name: 'Block', breed: 'Unknown', size: 'm', clientId: client.id }
        });
      }

      const appointment = await prisma.appointment.create({
        data: {
          date: parseBerlinOrUtcDate(date),
          duration: finalDuration > 0 ? finalDuration : 60, // default to 60m if not provided
          totalPrice: 0,
          notes: notes || 'Time blocked by admin',
          status: 'blocked',
          clientId: client.id,
          petId: pet.id,
          groomerId: finalGroomerId,
        }
      });
      cacheInvalidate('avail:');
      return res.json(appointment);
    }

    // Normal admin appointment creation — reuse existing client by phone or email when possible
    const { isRealEmail } = require('../utils/mail');
    const validEmail = isRealEmail(clientEmail) ? clientEmail.trim().toLowerCase() : null;
    const finalEmail = validEmail || `client-${Date.now()}@local`;

    let client = clientPhone
      ? await prisma.client.findFirst({ where: { phone: clientPhone } })
      : null;
    if (!client && validEmail) {
      client = await prisma.client.findUnique({ where: { email: validEmail } });
    }
    if (!client) {
      client = await prisma.client.create({
        data: { 
          firstName: clientFirstName || 'Client', 
          lastName: clientLastName || '', 
          email: finalEmail, 
          phone: clientPhone || '000000000' 
        }
      });
    } else {
      // Keep profile fresh when re-booking a known client
      const patch: Record<string, string> = {};
      if (clientFirstName && clientFirstName !== client.firstName) patch.firstName = clientFirstName;
      if (clientLastName !== undefined && String(clientLastName) !== client.lastName) {
        patch.lastName = String(clientLastName || '');
      }
      if (validEmail && (client.email.includes('@local') || client.email.includes('no-email') || client.email !== validEmail)) {
        patch.email = validEmail;
      }
      if (Object.keys(patch).length > 0) {
        client = await prisma.client.update({ where: { id: client.id }, data: patch });
      }
    }

    let pet = await prisma.pet.findFirst({ where: { clientId: client.id, name: petName || 'Dog' } });
    if (!pet) {
      pet = await prisma.pet.create({
        data: {
          name: petName || 'Dog',
          breed: petBreed || 'Unknown',
          size,
          notes: petNotes !== undefined ? String(petNotes) : null,
          clientId: client.id,
        }
      });
    } else {
      const petUpdateData: { breed?: string; size?: string; notes?: string } = {};
      if (petBreed && petBreed !== pet.breed) petUpdateData.breed = petBreed;
      if (size !== pet.size) petUpdateData.size = size;
      if (petNotes !== undefined) petUpdateData.notes = String(petNotes);
      if (Object.keys(petUpdateData).length > 0) {
        pet = await prisma.pet.update({
          where: { id: pet.id },
          data: petUpdateData
        });
      }
    }

    // Calculate duration and price from services (size-aware: XS must use durationXs, not L)
    let calculatedDuration = 0;
    let calculatedPrice = 0;
    let servicesData: any[] = [];
    if (serviceIds && Array.isArray(serviceIds) && serviceIds.length > 0) {
      const services = await prisma.service.findMany({ where: { id: { in: serviceIds.map(Number) } } });
      const dField = DURATION_FIELD[normalizeSize(pet.size)];
      const pField = PRICE_FIELD[normalizeSize(pet.size)];
      
      calculatedDuration = sumServiceField(services as any[], dField);
      calculatedPrice = sumServiceField(services as any[], pField);
      servicesData = services.map(s => ({ serviceId: s.id, price: Number(s[pField]) || 0 }));
    }

    // Prefer explicit duration from admin UI when provided; otherwise use calculated
    finalDuration = finalDuration > 0 ? finalDuration : calculatedDuration;
    if (finalDuration === 0) finalDuration = 60; // fallback

    const manageToken = crypto.randomBytes(24).toString('hex');
    const appointment = await prisma.appointment.create({
      data: {
        date: parseBerlinOrUtcDate(date),
        duration: finalDuration,
        totalPrice: Math.max(0, calculatedPrice - (Number(discount) || 0)),
        notes: notes || '',
        status: 'confirmed',
        manageToken,
        clientConfirmationStatus: 'pending',
        clientId: client.id,
        petId: pet.id,
        groomerId: finalGroomerId,
        services: {
          create: servicesData
        }
      }
    });

    cacheInvalidate('avail:');

    // If client has a valid real email, send confirmation email (skip salon since staff created it)
    if (validEmail) {
      try {
        const { notifyBookingCreated, safeNotify } = require('../utils/bookingNotify');
        const fullApt = await prisma.appointment.findUnique({
          where: { id: appointment.id },
          include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
        });
        if (fullApt) {
          await safeNotify('admin-create-notify', () => notifyBookingCreated(fullApt, { skipSalon: true }));
        }
      } catch (e) {
        console.error('[admin-create] notify error:', e);
      }
    }

    let payload: any = appointment;
    try {
      const refreshed = await prisma.appointment.findUnique({
        where: { id: appointment.id },
        include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
      });
      if (refreshed) payload = refreshed;
    } catch { /* ok */ }

    res.json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// GET /api/appointments/notify-config — is SMTP ready? (must be before /:id)
router.get('/notify-config', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    const { isMailConfigured, salonContact } = require('../utils/mail');
    const salon = salonContact();
    res.json({
      smtpConfigured: isMailConfigured(),
      salonEmail: salon.email,
      salonPhone: salon.phone,
      whatsappApiReady: false,
    });
  } catch {
    res.json({ smtpConfigured: false, whatsappApiReady: false });
  }
});
// ─────────────────────────────────────────────────────────────
// CLIENT SELF-SERVICE: CONFIRMATION & CANCELLATION (24h rule)
// ─────────────────────────────────────────────────────────────

// GET /api/appointments/manage/:token — public details for client
router.get('/manage/:token', async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Token is required' });
    }

    const apt = await prisma.appointment.findUnique({
      where: { manageToken: token },
      include: {
        client: { select: { firstName: true, lastName: true, phone: true, email: true } },
        pet: { select: { name: true, breed: true, size: true } },
        groomer: { select: { name: true, role: true, photoUrl: true } },
        services: { include: { service: { select: { name: true, nameUk: true, description: true } } } },
      },
    });

    if (!apt) {
      return res.status(404).json({ error: 'Termin nicht gefunden oder ungültiger Link' });
    }

    const { salonContact } = require('../utils/mail');
    const salon = salonContact();

    const apptTime = new Date(apt.date).getTime();
    const now = Date.now();
    const msUntil = apptTime - now;
    const hoursUntil = Math.round((msUntil / (1000 * 60 * 60)) * 10) / 10;

    // 24 hours rule: can cancel only if >= 24h away, and not already cancelled/completed
    const canCancelOnline = msUntil >= 24 * 60 * 60 * 1000 && apt.status !== 'cancelled' && apt.status !== 'completed';

    res.json({
      id: apt.id,
      date: apt.date,
      duration: apt.duration,
      totalPrice: apt.totalPrice,
      status: apt.status,
      clientConfirmationStatus: apt.clientConfirmationStatus || 'pending',
      clientConfirmedAt: apt.clientConfirmedAt,
      lateCancelAttemptAt: apt.lateCancelAttemptAt,
      cancellationReason: apt.cancellationReason,
      hoursUntilAppointment: hoursUntil,
      canCancelOnline,
      minCancellationHours: 24,
      client: {
        firstName: apt.client.firstName,
        lastName: apt.client.lastName,
        phone: apt.client.phone,
        email: apt.client.email,
      },
      pet: apt.pet,
      groomer: apt.groomer,
      services: apt.services.map(s => ({
        price: s.price,
        name: s.service?.name,
        nameUk: s.service?.nameUk,
      })),
      salon: {
        name: salon.name,
        phone: salon.phone,
        whatsapp: salon.whatsapp,
        address: salon.address,
        email: salon.email,
      },
    });
  } catch (err) {
    console.error('Error fetching appointment by manageToken:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/appointments/manage/:token/confirm — client confirms appointment
router.post('/manage/:token/confirm', async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    const apt = await prisma.appointment.findUnique({
      where: { manageToken: token },
      include: { client: true, pet: true },
    });

    if (!apt) {
      return res.status(404).json({ error: 'Termin nicht gefunden' });
    }

    if (apt.status === 'cancelled') {
      return res.status(400).json({ error: 'Dieser Termin wurde bereits storniert und kann nicht bestätigt werden.' });
    }

    const updated = await prisma.appointment.update({
      where: { id: apt.id },
      data: {
        clientConfirmationStatus: 'confirmed',
        clientConfirmedAt: new Date(),
      },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });

    try {
      const { sendPushNotification } = require('./system');
      await sendPushNotification({
        title: 'Termin bestätigt!',
        body: `Kunde ${apt.client.firstName} hat den Termin für ${apt.pet.name} bestätigt.`,
        url: '/admin/appointments',
      });
    } catch {}

    res.json({
      ok: true,
      message: 'Termin erfolgreich bestätigt',
      clientConfirmationStatus: 'confirmed',
      clientConfirmedAt: updated.clientConfirmedAt,
    });
  } catch (err) {
    console.error('Error confirming appointment:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/appointments/manage/:token/cancel — client cancels appointment (enforces 24h rule)
router.post('/manage/:token/cancel', async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    const { reason } = req.body || {};

    const apt = await prisma.appointment.findUnique({
      where: { manageToken: token },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });

    if (!apt) {
      return res.status(404).json({ error: 'Termin nicht gefunden' });
    }

    if (apt.status === 'cancelled') {
      return res.json({
        ok: true,
        alreadyCancelled: true,
        message: 'Dieser Termin ist bereits storniert.',
      });
    }

    const apptTime = new Date(apt.date).getTime();
    const now = Date.now();
    const msUntil = apptTime - now;
    const hoursUntil = Math.round((msUntil / (1000 * 60 * 60)) * 10) / 10;

    // Check 24-hour rule
    if (msUntil < 24 * 60 * 60 * 1000) {
      // LATE CANCELLATION ATTEMPT (< 24h)
      // Do NOT cancel automatically! Record attempt and notify salon staff immediately.
      await prisma.appointment.update({
        where: { id: apt.id },
        data: {
          clientConfirmationStatus: 'late_cancel_attempt',
          lateCancelAttemptAt: new Date(),
          cancellationReason: reason ? String(reason).slice(0, 500) : 'Kunde wollte kurzfristig (< 24h) stornieren',
        },
      });

      // Best effort email alert to salon
      try {
        const { notifyLateCancelAttempt } = require('../utils/bookingNotify');
        await notifyLateCancelAttempt(apt, reason);
      } catch (e) {
        console.error('Failed to notify salon about late cancellation:', e);
      }

      try {
        const { sendPushNotification } = require('./system');
        await sendPushNotification({
          title: '⚠️ Storno-Versuch (<24h)',
          body: `${apt.client.firstName} wollte den Termin für ${apt.pet.name} absagen (<24h). Bitte kontaktieren!`,
          url: '/admin/appointments',
        });
      } catch {}

      return res.status(400).json({
        ok: false,
        late: true,
        hoursUntil,
        error: 'Online-Stornierung unter 24 Stunden vor dem Termin ist nicht möglich. Bitte kontaktieren Sie den Salon direkt per Telefon oder WhatsApp.',
        clientConfirmationStatus: 'late_cancel_attempt',
      });
    }

    // REGULAR CANCELLATION (>= 24h before appointment)
    const updated = await prisma.appointment.update({
      where: { id: apt.id },
      data: {
        status: 'cancelled',
        clientConfirmationStatus: 'cancelled',
        cancellationReason: reason ? String(reason).slice(0, 500) : 'Vom Kunden online storniert',
      },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });

    cacheInvalidate('avail:');

    // Notify salon and client about cancellation
    try {
      const { notifyStatusChange, safeNotify } = require('../utils/bookingNotify');
      await safeNotify('customer-cancel', () => notifyStatusChange(updated, 'cancelled', apt.status));
    } catch (e) {
      console.error('Error notifying cancellation:', e);
    }

    try {
      const { sendPushNotification } = require('./system');
      await sendPushNotification({
        title: 'Termin storniert',
        body: `Kunde ${apt.client.firstName} hat den Termin für ${apt.pet.name} storniert.`,
        url: '/admin/appointments',
      });
    } catch {}

    res.json({
      ok: true,
      cancelled: true,
      message: 'Termin wurde erfolgreich storniert.',
      status: 'cancelled',
      clientConfirmationStatus: 'cancelled',
    });
  } catch (err) {
    console.error('Error cancelling appointment:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/appointments/:id
router.get('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const appointment = await prisma.appointment.findUnique({
      where: { id: Number(req.params.id) },
      include: {
        client: true,
        pet: true,
        groomer: true,
        services: { include: { service: true } },
      },
    });
    if (!appointment) return res.status(404).json({ error: 'Not found' });
    res.json(appointment);
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/appointments — public endpoint for booking
router.post('/', async (req: Request, res: Response) => {
  const { clientFirstName, clientLastName, clientEmail, clientPhone,
    petName, petBreed, petSize, serviceIds, groomerId, date, notes, petPhotoUrl, duration, totalPrice } = req.body;

  if (!clientPhone || !petName || !serviceIds?.length || !date) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    const finalEmail = clientEmail || `no-email-${Date.now()}@local`;
    
    // Find or create client
    let client;
    if (clientEmail) {
      client = await prisma.client.findUnique({ where: { email: clientEmail } });
    }
    if (!client) {
      client = await prisma.client.create({
        data: { firstName: clientFirstName || '', lastName: clientLastName || '',
          email: finalEmail, phone: clientPhone },
      });
    }

    // Create or find pet (always store normalized size: xs|s|m|l|xl)
    const size = normalizeSize(petSize);
    let pet = await prisma.pet.findFirst({ where: { clientId: client.id, name: petName } });
    if (!pet) {
      pet = await prisma.pet.create({
        data: { name: petName, breed: petBreed || 'Unknown', size, clientId: client.id },
      });
    } else {
      const petUpdateData: { breed?: string; size?: string } = {};
      if (petBreed && petBreed !== pet.breed) petUpdateData.breed = petBreed;
      if (size !== pet.size) petUpdateData.size = size;
      if (Object.keys(petUpdateData).length > 0) {
        pet = await prisma.pet.update({
          where: { id: pet.id },
          data: petUpdateData
        });
      }
    }

    // Find groomer
    let groomer;
    if (groomerId && Number(groomerId) === -1) {
      groomer = await prisma.groomer.findFirst({ where: { role: 'system' } });
    } else if (groomerId && Number(groomerId) > 0) {
      groomer = await prisma.groomer.findUnique({ where: { id: Number(groomerId) } });
    } else {
      groomer = await prisma.groomer.findFirst({ where: { isActive: true, role: { not: 'system' } } });
    }

    if (!groomer) return res.status(400).json({ error: 'No groomer available' });

    // Calculate price and duration from pet size + services (server is source of truth)
    const services = await prisma.service.findMany({ where: { id: { in: serviceIds.map(Number) } } });
    const petSizeKey = normalizeSize(pet.size);
    const priceField = PRICE_FIELD[petSizeKey];
    const durationField = DURATION_FIELD[petSizeKey];

    const calculatedPrice = sumServiceField(services as any[], priceField);
    const calculatedDuration = sumServiceField(services as any[], durationField);

    // Prefer server-side duration/price so client bugs (wrong size map) cannot inflate slots
    const finalPrice = calculatedPrice > 0
      ? calculatedPrice
      : (totalPrice !== undefined ? Number(totalPrice) : 0);
    const finalDuration = calculatedDuration > 0
      ? calculatedDuration
      : Math.max(Number(duration) || 60, 15);

    const manageToken = crypto.randomBytes(24).toString('hex');
    const appointment = await prisma.appointment.create({
      data: {
        clientId: client.id,
        petId: pet.id,
        groomerId: groomer.id,
        date: parseBerlinOrUtcDate(date),
        duration: finalDuration,
        totalPrice: finalPrice,
        notes: notes || '',
        petPhotoUrl: petPhotoUrl || null,
        status: 'pending',
        manageToken,
        clientConfirmationStatus: 'pending',
        services: {
          create: services.map(s => ({ serviceId: s.id, price: s[priceField] })),
        },
      },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });

    // Appointment notes are stored in appointment.notes.
    // Client profile notes (Client.notes) remain permanent and untouched.

    cacheInvalidate('avail:');

    try {
      const { sendPushNotification } = require('./system');
      await sendPushNotification({
        title: 'Neuer Termin!',
        body: `${client.firstName} ${client.lastName} hat für ${pet.name} gebucht.`,
        url: '/admin/appointments'
      });
    } catch (e) {}

    // Client e-mail confirmation + salon inbox (await with timeout so Netlify doesn't kill it)
    let notifyMeta: Record<string, unknown> | null = null;
    try {
      const { notifyBookingCreated, safeNotify } = require('../utils/bookingNotify');
      notifyMeta = await safeNotify('create', () => notifyBookingCreated(appointment));
    } catch (e) {
      console.error('[bookingNotify] import/create error:', e);
    }

    // Re-read so clientNotify* fields are present for the client
    let payload: any = appointment;
    try {
      const refreshed = await prisma.appointment.findUnique({
        where: { id: appointment.id },
        include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
      });
      if (refreshed) payload = refreshed;
    } catch { /* ok */ }

    res.status(201).json({ ...payload, _notify: notifyMeta });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/appointments/:id/status
router.patch('/:id/status', requireAuth, async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  const validStatuses = ['pending', 'confirmed', 'completed', 'cancelled'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    const existing = await prisma.appointment.findUnique({
      where: { id: Number(id) },
      select: { status: true },
    });
    if (!existing) return res.status(404).json({ error: 'Appointment not found' });

    const updated = await prisma.appointment.update({
      where: { id: Number(id) },
      data: { status },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });
    cacheInvalidate('avail:');

    if (status === 'confirmed' || status === 'cancelled') {
      try {
        const { notifyStatusChange, safeNotify } = require('../utils/bookingNotify');
        await safeNotify('status', () => notifyStatusChange(updated, status, existing.status));
      } catch (e) {
        console.error('[bookingNotify] status import error:', e);
      }
    }

    try {
      const refreshed = await prisma.appointment.findUnique({
        where: { id: Number(id) },
        include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
      });
      if (refreshed) return res.json(refreshed);
    } catch { /* ok */ }

    res.json(updated);
  } catch {
    res.status(404).json({ error: 'Appointment not found' });
  }
});

// POST /api/appointments/:id/notify — resend client e-mail + return WhatsApp deep-link
router.post('/:id/notify', requireAuth, async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const kind = (req.body?.kind as string) || 'booking';
  const allowed = ['booking', 'confirmed', 'cancelled'];
  if (!allowed.includes(kind)) {
    return res.status(400).json({ error: 'Invalid kind. Use booking | confirmed | cancelled' });
  }

  try {
    const apt = await prisma.appointment.findUnique({
      where: { id },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });
    if (!apt) return res.status(404).json({ error: 'Appointment not found' });

    const {
      resendClientNotify,
      buildClientWhatsAppUrl,
      buildManageUrl,
      safeNotify,
    } = require('../utils/bookingNotify');
    const { isMailConfigured } = require('../utils/mail');

    const result = await safeNotify('resend', () => resendClientNotify(apt, kind));
    const wa =
      result?.clientWhatsAppUrl ||
      buildClientWhatsAppUrl(apt, kind === 'booking' ? 'booking' : kind);
    const manageUrl = buildManageUrl(apt.manageToken);

    const refreshed = await prisma.appointment.findUnique({
      where: { id },
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });

    res.json({
      ok: result?.status === 'sent',
      notify: result || {
        status: 'failed',
        detail: 'Timeout oder Fehler',
        clientWhatsAppUrl: wa,
        smtpConfigured: isMailConfigured(),
      },
      whatsappUrl: wa,
      manageUrl,
      smtpConfigured: isMailConfigured(),
      appointment: refreshed || apt,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Notify failed' });
  }
});

// PATCH /api/appointments/:id — full update
router.patch('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const { 
    status, notes, groomerId, date, totalPrice, duration, petPhotoUrl, serviceIds,
    clientFirstName, clientLastName, clientPhone, clientEmail,
    petName, petBreed, petSize, petNotes, discount
  } = req.body;

  try {
    const data: Record<string, unknown> = {};
    if (status !== undefined) data.status = status;
    if (notes !== undefined) data.notes = notes;
    if (groomerId !== undefined) data.groomerId = Number(groomerId);
    if (date !== undefined) data.date = parseBerlinOrUtcDate(date as string | Date);
    if (totalPrice !== undefined) data.totalPrice = Number(totalPrice);
    if (duration !== undefined) data.duration = Number(duration);
    if (petPhotoUrl !== undefined) data.petPhotoUrl = petPhotoUrl;

    const appointment = await prisma.appointment.findUnique({ 
      where: { id: Number(id) }, 
      include: { pet: true, client: true } 
    });

    if (!appointment) return res.status(404).json({ error: 'Appointment not found' });
    const previousStatus = appointment.status;

    // Update Client if provided
    if (clientFirstName !== undefined || clientLastName !== undefined || clientPhone !== undefined || clientEmail !== undefined) {
      await prisma.client.update({
        where: { id: appointment.clientId },
        data: {
          firstName: clientFirstName !== undefined ? clientFirstName : appointment.client.firstName,
          lastName: clientLastName !== undefined ? clientLastName : appointment.client.lastName,
          phone: clientPhone !== undefined ? clientPhone : appointment.client.phone,
          email: clientEmail !== undefined ? clientEmail : appointment.client.email,
        }
      });
    }

    // Update Pet if provided
    if (petName !== undefined || petBreed !== undefined || petSize !== undefined || petNotes !== undefined) {
      const nextSize = petSize !== undefined ? normalizeSize(petSize) : appointment.pet.size;
      await prisma.pet.update({
        where: { id: appointment.petId },
        data: {
          name: petName !== undefined ? petName : appointment.pet.name,
          breed: petBreed !== undefined ? petBreed : appointment.pet.breed,
          size: nextSize,
          ...(petNotes !== undefined ? { notes: String(petNotes) } : {}),
        }
      });
      // update local reference to ensure pricing uses new size if updated
      if (petSize !== undefined) appointment.pet.size = nextSize;
    }

    const sizeKey = normalizeSize(appointment.pet.size);

    if (serviceIds && Array.isArray(serviceIds)) {
      // Delete old services
      await prisma.appointmentService.deleteMany({ where: { appointmentId: Number(id) } });
      
      const services = await prisma.service.findMany({ where: { id: { in: serviceIds.map(Number) } } });
      const priceField = PRICE_FIELD[sizeKey];
      const durationField = DURATION_FIELD[sizeKey];
      
      data.services = {
        create: services.map(s => ({ serviceId: s.id, price: s[priceField] })),
      };

      // Recalculate totalPrice if not explicitly provided, taking discount into account
      if (totalPrice === undefined) {
        const sum = sumServiceField(services as any[], priceField);
        data.totalPrice = Math.max(0, sum - (Number(discount) || 0));
      }

      // Recalculate duration when services change unless caller set an explicit duration
      // (calendar resize sends only { duration } without serviceIds — that path is untouched)
      if (duration === undefined) {
        const sumDur = sumServiceField(services as any[], durationField);
        if (sumDur > 0) data.duration = sumDur;
      }
    } else if (discount !== undefined && totalPrice === undefined) {
       // If services didn't change but discount changed, recalculate
       const currentServices = await prisma.appointmentService.findMany({ where: { appointmentId: Number(id) } });
       const sum = currentServices.reduce((acc, s) => acc + s.price, 0);
       data.totalPrice = Math.max(0, sum - Number(discount));
    }

    const updated = await prisma.appointment.update({
      where: { id: Number(id) },
      data,
      include: { client: true, pet: true, groomer: true, services: { include: { service: true } } },
    });

    // Appointment notes are saved in appointment.notes.
    // Client profile notes remain intact.

    cacheInvalidate('avail:');

    // E-mail client when status changes via full PATCH (calendar / detail modal)
    if (
      status !== undefined &&
      status !== previousStatus &&
      (status === 'confirmed' || status === 'cancelled')
    ) {
      try {
        const { notifyStatusChange, safeNotify } = require('../utils/bookingNotify');
        await safeNotify('patch-status', () => notifyStatusChange(updated, status, previousStatus));
      } catch (e) {
        console.error('[bookingNotify] patch status import error:', e);
      }
    }

    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(404).json({ error: 'Appointment not found' });
  }
});

// DELETE /api/appointments/:id
router.delete('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const appointment = await prisma.appointment.findUnique({ where: { id }, include: { client: true, pet: true } });
    await prisma.appointment.delete({ where: { id } });
    cacheInvalidate('avail:');
    
    // Import dynamically or ensure it's imported at top. Actually let's just require it here to avoid import issues at top
    const { logAudit } = require('../utils/audit');
    if (appointment) {
      await logAudit(req, 'DELETE_APPOINTMENT', `Deleted appointment for ${appointment.client.firstName} (${appointment.pet.name}) at ${appointment.date.toISOString()}`);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete' });
  }
});

export default router;
