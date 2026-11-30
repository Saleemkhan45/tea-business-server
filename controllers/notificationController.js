import mongoose from 'mongoose'
import { refreshCollectionNotifications } from '../services/collectionNotifications.js'
import { z } from 'zod'
import { Item } from '../models/Item.js'
import { NOTIFICATION_TYPES, Notification } from '../models/Notification.js'
import { NotificationRead } from '../models/NotificationRead.js'
import { DEFAULT_NOTIFICATION_ENABLED, NotificationSettings } from '../models/NotificationSettings.js'
import { evaluateLowStockForShop, lowStockAlertOn, stockKgByItem } from '../services/notificationService.js'

// Low-stock checks run when notifications are read (the bell polls every 30 seconds).
async function refreshLowStock(shop) {
  try { await evaluateLowStockForShop(shop) } catch { /* never block reading notifications */ }
}

export const listNotificationsQuerySchema = z.object({
  unread: z.enum(['true', 'false']).optional(),
  type: z.enum(NOTIFICATION_TYPES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
})

export const idParamSchema = z.object({
  id: z.string().refine(value => mongoose.Types.ObjectId.isValid(value), 'Invalid notification id.'),
})

// Every current notification type can be switched on or off.
const enabledSettingsSchema = z.object(Object.fromEntries(NOTIFICATION_TYPES.map(type => [type, z.boolean().optional()])))

export const updateSettingsSchema = z.object({
  enabled: enabledSettingsSchema.optional(),
  // The full list of products with a low-stock alert; products left out have their alert turned off.
  lowStockThresholds: z.array(z.object({
    itemId: z.string().refine(value => mongoose.Types.ObjectId.isValid(value), 'Invalid item id.'),
    threshold: z.coerce.number().min(0, 'Threshold cannot be negative.').max(1000000),
  })).max(500).refine(rows => new Set(rows.map(row => row.itemId)).size === rows.length, 'Each product can have only one low-stock alert.').optional(),
  noPaymentCutoffTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  muteUntil: z.union([z.string().datetime(), z.null()]).optional(),
  soundEnabled: z.boolean().optional(),
})

function normalizeEnabled(settings) {
  const saved = settings?.enabled instanceof Map ? Object.fromEntries(settings.enabled) : settings?.enabled ?? {}
  // Only report current types, so retired ones (such as WhatsApp messages) disappear from Settings.
  return Object.fromEntries(NOTIFICATION_TYPES.map(type => [type, saved[type] ?? DEFAULT_NOTIFICATION_ENABLED[type]]))
}

async function getSettingsForUser(userId) {
  return NotificationSettings.findOneAndUpdate(
    { user: userId },
    { $setOnInsert: { user: userId, enabled: DEFAULT_NOTIFICATION_ENABLED } },
    { new: true, upsert: true },
  )
}

async function getReadNotificationIds(userId) {
  const reads = await NotificationRead.find({ user: userId }).select('notification').lean()
  return reads.map(read => read.notification)
}

async function serializeNotifications(notifications, userId) {
  const readRows = await NotificationRead.find({ user: userId, notification: { $in: notifications.map(notification => notification._id) } }).lean()
  const readIds = new Set(readRows.map(read => String(read.notification)))
  return notifications.map(notification => ({
    id: String(notification._id),
    type: notification.type,
    severity: notification.severity,
    title: notification.title,
    message: notification.message,
    entityType: notification.entityType,
    entityId: String(notification.entityId),
    meta: notification.meta ?? {},
    dedupeKey: notification.dedupeKey,
    createdAt: notification.createdAt,
    read: readIds.has(String(notification._id)),
  }))
}

export async function listNotifications(req, res, next) {
  try {
    await refreshCollectionNotifications(req.user.shopId)
    await refreshLowStock(req.user.shopId)
    const { unread, type, page, limit } = req.query
    const settings = await getSettingsForUser(req.user.id)
    const enabled = normalizeEnabled(settings)
    const enabledTypes = NOTIFICATION_TYPES.filter(notificationType => enabled[notificationType] !== false)
    const readIds = unread === 'true' ? await getReadNotificationIds(req.user.id) : []
    const query = {
      'meta.resolved': { $ne: true },
      shop: req.user.shopId,
      type: { $in: type ? [type] : enabledTypes },
      ...(unread === 'true' ? { _id: { $nin: readIds } } : {}),
    }

    const skip = (page - 1) * limit
    const [notifications, total] = await Promise.all([
      Notification.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Notification.countDocuments(query),
    ])

    res.json({
      data: await serializeNotifications(notifications, req.user.id),
      pagination: {
        page,
        limit,
        total,
        pages: Math.max(1, Math.ceil(total / limit)),
      },
    })
  } catch (error) {
    next(error)
  }
}

export async function getUnreadCount(req, res, next) {
  try {
    await refreshCollectionNotifications(req.user.shopId)
    await refreshLowStock(req.user.shopId)
    const settings = await getSettingsForUser(req.user.id)
    const enabled = normalizeEnabled(settings)
    const enabledTypes = NOTIFICATION_TYPES.filter(notificationType => enabled[notificationType] !== false)
    const readIds = await getReadNotificationIds(req.user.id)
    const count = await Notification.countDocuments({
      'meta.resolved': { $ne: true },
      shop: req.user.shopId,
      type: { $in: enabledTypes },
      _id: { $nin: readIds },
    })

    res.json({ count })
  } catch (error) {
    next(error)
  }
}

export async function markNotificationRead(req, res, next) {
  try {
    const notification = await Notification.findOne({ _id: req.params.id, shop: req.user.shopId }).lean()
    if (!notification) return res.status(404).json({ message: 'Notification not found.' })

    await NotificationRead.updateOne(
      { user: req.user.id, notification: notification._id },
      { $setOnInsert: { user: req.user.id, notification: notification._id, readAt: new Date() } },
      { upsert: true },
    )

    res.json({ ok: true })
  } catch (error) {
    next(error)
  }
}

export async function markAllNotificationsRead(req, res, next) {
  try {
    const notifications = await Notification.find({ shop: req.user.shopId }).select('_id').lean()
    if (notifications.length > 0) {
      await NotificationRead.bulkWrite(notifications.map(notification => ({
        updateOne: {
          filter: { user: req.user.id, notification: notification._id },
          update: { $setOnInsert: { user: req.user.id, notification: notification._id, readAt: new Date() } },
          upsert: true,
        },
      })), { ordered: false })
    }

    res.json({ ok: true, marked: notifications.length })
  } catch (error) {
    next(error)
  }
}

export async function getSettings(req, res, next) {
  try {
    const settings = await getSettingsForUser(req.user.id)
    const items = await Item.find({ shop: req.user.shopId, status: 'active' }).sort({ name: 1 }).lean()
    const stock = await stockKgByItem(req.user.shopId, items.map(item => item._id))
    const stockKg = item => Math.round(((stock.get(String(item._id)) ?? 0) + (item.stockKg ?? 0)) * 1000) / 1000
    res.json({
      enabled: normalizeEnabled(settings),
      noPaymentCutoffTime: settings.noPaymentCutoffTime,
      muteUntil: settings.muteUntil,
      soundEnabled: settings.soundEnabled,
      lowStockThresholds: items.filter(lowStockAlertOn).map(item => ({
        itemId: String(item._id),
        itemName: item.name,
        stockKg: stockKg(item),
        threshold: item.lowStockThreshold,
      })),
      // Products without an alert yet, offered in the "Add product alert" picker.
      lowStockProducts: items.map(item => ({ itemId: String(item._id), itemName: item.name, teaType: item.teaType, stockKg: stockKg(item) })),
    })
  } catch (error) {
    next(error)
  }
}

export async function updateSettings(req, res, next) {
  try {
    const current = await getSettingsForUser(req.user.id)
    const enabled = { ...normalizeEnabled(current), ...(req.body.enabled ?? {}) }
    const update = {
      enabled,
      ...(req.body.noPaymentCutoffTime ? { noPaymentCutoffTime: req.body.noPaymentCutoffTime } : {}),
      ...(typeof req.body.soundEnabled === 'boolean' ? { soundEnabled: req.body.soundEnabled } : {}),
      ...(Object.prototype.hasOwnProperty.call(req.body, 'muteUntil') ? { muteUntil: req.body.muteUntil ? new Date(req.body.muteUntil) : null } : {}),
    }

    if (req.body.lowStockThresholds) {
      update.lowStockThresholds = req.body.lowStockThresholds.map(item => ({
        item: item.itemId,
        threshold: item.threshold,
      }))

      const listed = req.body.lowStockThresholds.map(item => item.itemId)
      const known = await Item.countDocuments({ shop: req.user.shopId, _id: { $in: listed } })
      if (known !== listed.length) return res.status(400).json({ message: 'One of the products no longer exists. Reload and try again.' })
      await Promise.all(req.body.lowStockThresholds.map(item => Item.updateOne(
        { _id: item.itemId, shop: req.user.shopId },
        { $set: { lowStockThreshold: item.threshold, lowStockAlert: true } },
      )))
      await Item.updateMany(
        { shop: req.user.shopId, _id: { $nin: listed } },
        { $set: { lowStockAlert: false, lowStockAlertActive: false } },
      )
    }

    await NotificationSettings.updateOne({ user: req.user.id }, { $set: update }, { upsert: true })
    await refreshLowStock(req.user.shopId)
    return getSettings(req, res, next)
  } catch (error) {
    next(error)
  }
}
