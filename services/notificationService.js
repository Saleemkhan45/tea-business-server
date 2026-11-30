import mongoose from 'mongoose'
import { Customer } from '../models/Customer.js'
import { CustomerPayment } from '../models/CustomerPayment.js'
import { CollectionSchedule } from '../models/CollectionSchedule.js'
import { DEFAULT_NOTIFICATION_ENABLED, NotificationSettings } from '../models/NotificationSettings.js'
import { Item } from '../models/Item.js'
import { RegionalStock } from '../models/RegionalStock.js'
import { Notification } from '../models/Notification.js'
import { Purchase } from '../models/Purchase.js'
import { Sale } from '../models/Sale.js'
import { Shop } from '../models/Shop.js'
import { User } from '../models/User.js'
import { formatCompactPkr, formatPkr } from '../utils/format.js'
import { daysBetweenBusinessDates, getBusinessDate, previousBusinessDate } from '../utils/businessDay.js'

let emitNotification = null

function toObjectId(value) {
  return typeof value === 'string' ? new mongoose.Types.ObjectId(value) : value
}

function isDuplicateKeyError(error) {
  return error?.code === 11000
}

function normalizeEnabled(settings) {
  const saved = settings?.enabled instanceof Map ? Object.fromEntries(settings.enabled) : settings?.enabled ?? {}
  return { ...DEFAULT_NOTIFICATION_ENABLED, ...saved }
}

function isTypeEnabled(settings, type, now = new Date()) {
  if (settings?.muteUntil && settings.muteUntil > now) return false
  return normalizeEnabled(settings)[type] !== false
}

async function getRecipients(notification) {
  const users = await User.find({ shop: notification.shop, status: 'active' }).select('_id shop').lean()
  if (users.length === 0) return []

  const settings = await NotificationSettings.find({ user: { $in: users.map(user => user._id) } }).lean()
  const settingsByUser = new Map(settings.map(setting => [String(setting.user), setting]))
  return users.filter(user => isTypeEnabled(settingsByUser.get(String(user._id)), notification.type)).map(user => String(user._id))
}

async function notifyRealtime(notification) {
  if (!emitNotification) return
  const recipients = await getRecipients(notification)
  emitNotification(notification, recipients)
}

async function sumSales(shopId, businessDate) {
  const result = await Sale.aggregate([
    { $match: { shop: toObjectId(shopId), businessDate, status: { $ne: 'voided' } } },
    { $group: { _id: null, total: { $sum: '$totalAmount' } } },
  ])

  return result[0]?.total ?? 0
}

export function registerNotificationEmitter(emitter) {
  emitNotification = emitter
}

export async function create(payload) {
  try {
    const notification = await Notification.create(payload)
    await notifyRealtime(notification.toObject())
    return notification
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return Notification.findOne({ dedupeKey: payload.dedupeKey })
    }
    throw error
  }
}

// Activity notifications are best-effort: the business action has already been saved,
// so a failure here must never turn a successful request into an error.
const databaseReady = () => mongoose.connection.readyState === 1

export async function notifyActivity(payload) {
  if (!databaseReady()) return null
  try {
    return await create({ severity: 'info', meta: {}, ...payload })
  } catch {
    return null
  }
}

async function actorName(userId) {
  try {
    const user = await User.findById(userId).select('name').lean()
    return user?.name || 'A team member'
  } catch {
    return 'A team member'
  }
}

export async function notifySaleAdded({ shop, sale, actor }) {
  if (!databaseReady()) return null
  const id = sale?._id ?? sale?.id
  if (!id) return null
  const who = await actorName(actor)
  const customer = sale.customerName || 'Walk-in customer'
  const product = sale.productName || 'tea'
  const quantity = Number(sale.quantityKg ?? 0).toLocaleString('en-PK')
  const due = Math.max(0, Number(sale.totalAmount ?? 0) - Number(sale.amountPaid ?? 0))
  return notifyActivity({
    shop, type: 'SALE_ADDED', severity: 'success',
    title: `New sale to ${customer}`,
    message: `${who} recorded ${quantity} kg ${product} for ${formatPkr(sale.totalAmount ?? 0)}${due > 0 ? ` (${formatPkr(due)} added to khata)` : ''}.`,
    entityType: 'Sale', entityId: id,
    meta: { customerName: customer, itemName: product, quantityKg: sale.quantityKg, totalAmount: sale.totalAmount, businessDate: sale.businessDate },
    dedupeKey: `SALE_ADDED:${id}`,
  })
}

export async function notifySupplierAdded({ shop, supplier, actor }) {
  if (!databaseReady()) return null
  const id = supplier?._id ?? supplier?.id
  if (!id) return null
  const who = await actorName(actor)
  return notifyActivity({
    shop, type: 'SUPPLIER_ADDED',
    title: `Supplier added: ${supplier.name}`,
    message: `${who} added ${supplier.name}${supplier.phone ? ` (${supplier.phone})` : ''} to the supplier directory.`,
    entityType: 'Supplier', entityId: id,
    meta: { supplierName: supplier.name },
    dedupeKey: `SUPPLIER_ADDED:${id}`,
  })
}

export async function notifyKhataReceived({ shop, transaction, actor }) {
  if (!databaseReady()) return null
  const id = transaction?._id ?? transaction?.id
  if (!id || !transaction.customer) return null
  const [who, customer] = await Promise.all([
    actorName(actor),
    Customer.findById(transaction.customer).select('name').lean().catch(() => null),
  ])
  const customerName = customer?.name ?? 'Customer'
  return notifyActivity({
    shop, type: 'KHATA_RECEIVED', severity: 'success',
    title: `Khata payment from ${customerName}`,
    message: `${who} received ${formatPkr(transaction.amountPkr ?? 0)} from ${customerName}.`,
    entityType: 'Customer', entityId: transaction.customer,
    meta: { customerName, totalAmount: transaction.amountPkr, businessDate: transaction.businessDate },
    dedupeKey: `KHATA_RECEIVED:${id}`,
  })
}

export async function notifyAccountSecurity({ shop, userId, kind }) {
  if (!databaseReady()) return null
  if (!shop || !userId) return null
  const who = await actorName(userId)
  const password = kind === 'password'
  const type = password ? 'PASSWORD_CHANGED' : 'EMAIL_CHANGED'
  return notifyActivity({
    shop, type, severity: 'warning',
    title: password ? 'Password changed' : 'Sign-in email changed',
    message: password
      ? `${who} changed their password. Other devices were signed out.`
      : `${who} changed their sign-in email. If this was not expected, review account security in Settings.`,
    entityType: 'User', entityId: userId,
    meta: {},
    dedupeKey: `${type}:${userId}:${Date.now()}`,
  })
}

export async function notifyPurchaseAdded(purchaseId) {
  if (!databaseReady() || !purchaseId) return null
  try {
    return await evaluatePurchase(purchaseId)
  } catch {
    return null
  }
}

// Real stock for a product = regional balances (grams) + any legacy unallocated Item.stockKg.
export async function stockKgByItem(shop, itemIds) {
  const match = { shop: toObjectId(shop), ...(itemIds ? { item: { $in: itemIds.map(toObjectId) } } : {}) }
  const rows = await RegionalStock.aggregate([{ $match: match }, { $group: { _id: '$item', grams: { $sum: '$quantityGrams' } } }])
  return new Map(rows.map(row => [String(row._id), row.grams / 1000]))
}

export function lowStockAlertOn(item) {
  return item.lowStockAlert !== false
}

async function evaluateItemStock(item, regionalKg) {
  if (!item || item.status !== 'active') return null
  const stockKg = Math.round(((regionalKg ?? 0) + (item.stockKg ?? 0)) * 1000) / 1000
  const threshold = item.lowStockThreshold ?? 0
  if (!lowStockAlertOn(item) || stockKg > threshold) {
    if (item.lowStockAlertActive) await Item.updateOne({ _id: item._id }, { $set: { lowStockAlertActive: false } })
    return null
  }
  if (item.lowStockAlertActive) return null
  // Claim the alert atomically so two requests never send the same alert twice.
  const claimed = await Item.findOneAndUpdate({ _id: item._id, lowStockAlertActive: { $ne: true } },
    { $set: { lowStockAlertActive: true }, $inc: { lowStockAlertCycle: 1 } }, { new: true }).lean()
  if (!claimed) return null

  const businessDate = getBusinessDate()
  const out = stockKg <= 0
  return create({
    shop: item.shop,
    type: 'LOW_STOCK',
    severity: out ? 'danger' : 'warning',
    title: out ? `${item.name} is out of stock` : `${item.name} is low`,
    message: `${item.name} is low: ${stockKg.toLocaleString('en-PK')} kg left (alert at ${threshold.toLocaleString('en-PK')} kg).`,
    entityType: 'Item',
    entityId: item._id,
    meta: { itemName: item.name, stockKg, thresholdKg: threshold, businessDate },
    dedupeKey: `LOW_STOCK:${item._id}:${businessDate}:${claimed.lowStockAlertCycle}`,
  })
}

// Checks every product in the shop; safe to call often (alerts fire once per drop below the threshold).
export async function evaluateLowStockForShop(shop) {
  if (!shop || mongoose.connection.readyState !== 1) return []
  const items = await Item.find({ shop: toObjectId(shop), status: 'active' }).lean()
  if (!items.length) return []
  const stock = await stockKgByItem(shop, items.map(item => item._id))
  const created = []
  for (const item of items) {
    const notification = await evaluateItemStock(item, stock.get(String(item._id)))
    if (notification) created.push(notification)
  }
  return created
}

// Accepts a catalog product id or a regional stock id (sales pass the latter).
export async function evaluateStock(itemOrStockId) {
  let item = await Item.findById(itemOrStockId).lean()
  if (!item) {
    const stock = await RegionalStock.findById(itemOrStockId).select('item').lean()
    if (stock) item = await Item.findById(stock.item).lean()
  }
  if (!item) return null
  const stock = await stockKgByItem(item.shop, [item._id])
  return evaluateItemStock(item, stock.get(String(item._id)))
}

export async function evaluatePurchase(purchaseInput) {
  const purchaseId = purchaseInput?._id ?? purchaseInput?.id ?? purchaseInput
  const purchase = await Purchase.findById(purchaseId).populate('item supplier')
  if (!purchase || purchase.status === 'voided') return null

  const itemName = purchase.item?.name ?? 'Tea item'
  const supplierName = purchase.supplier?.name ?? 'Supplier'
  return create({
    shop: purchase.shop,
    type: 'PURCHASE_ADDED',
    severity: 'info',
    title: 'Purchase added',
    message: `Purchase added: ${purchase.quantityKg.toLocaleString('en-PK')} kg ${itemName} from ${supplierName}, ${formatPkr(purchase.totalAmount)}.`,
    entityType: 'Purchase',
    entityId: purchase._id,
    meta: {
      purchaseId: String(purchase._id),
      supplierName,
      itemName,
      quantityKg: purchase.quantityKg,
      totalAmount: purchase.totalAmount,
      businessDate: purchase.businessDate,
    },
    dedupeKey: `PURCHASE_ADDED:${purchase._id}`,
  })
}

export async function evaluateSales(options = {}) {
  const today = getBusinessDate()
  const yesterday = previousBusinessDate(today)
  const shops = options.shopId
    ? [{ _id: toObjectId(options.shopId) }]
    : await Shop.find({ status: 'active' }).select('_id').lean()

  const notifications = []
  for (const shop of shops) {
    const todayTotal = await sumSales(shop._id, today)
    const yesterdayTotal = await sumSales(shop._id, yesterday)
    if (todayTotal <= yesterdayTotal || todayTotal <= 0) continue

    const increasePercent = yesterdayTotal > 0 ? Math.round(((todayTotal - yesterdayTotal) / yesterdayTotal) * 100) : 100
    const notification = await create({
      shop: shop._id,
      type: 'SALES_UP',
      severity: 'success',
      title: "Today's sales are up",
      message: `Today's sales ${formatCompactPkr(todayTotal)}, up ${increasePercent}% from yesterday.`,
      entityType: 'Sale',
      entityId: shop._id,
      meta: {
        todayTotal,
        yesterdayTotal,
        increasePercent,
        businessDate: today,
      },
      dedupeKey: `SALES_UP:${shop._id}:${today}`,
    })
    if (notification) notifications.push(notification)
  }

  return notifications
}

export async function evaluateUnpaidCustomers(options = {}) {
  const today = getBusinessDate()
  let shopIds = options.shopId ? [toObjectId(options.shopId)] : null

  if (!shopIds && options.cutoffTime) {
    const dueSettings = await NotificationSettings.find({ noPaymentCutoffTime: options.cutoffTime }).populate('user', 'shop status').lean()
    shopIds = [...new Set(dueSettings.filter(setting => setting.user?.status === 'active').map(setting => String(setting.user.shop)))]
  }

  if (!shopIds) {
    shopIds = (await Shop.find({ status: 'active' }).select('_id').lean()).map(shop => shop._id)
  }

  const notifications = []
  for (const shopId of shopIds) {
    const scheduled = await CollectionSchedule.find({ shop: shopId }).select('customer').lean()
    const customers = await Customer.find({ shop: shopId, _id: { $nin: scheduled.map(row => row.customer) }, balanceDue: { $gt: 0 }, status: 'active' }).lean()
    for (const customer of customers) {
      const paidToday = await CustomerPayment.exists({ shop: shopId, customer: customer._id, businessDate: today, amount: { $gt: 0 } })
      if (paidToday) continue

      const lastPayment = await CustomerPayment.findOne({ shop: shopId, customer: customer._id, amount: { $gt: 0 } }).sort({ businessDate: -1 }).lean()
      const idleDays = daysBetweenBusinessDates(lastPayment?.businessDate, today)
      const severity = idleDays !== null && idleDays >= 7 ? 'danger' : 'warning'
      const reminderText = `${customer.name} has not paid today. Balance due ${formatPkr(customer.balanceDue)}.`
      const notification = await create({
        shop: shopId,
        type: 'NO_PAYMENT_TODAY',
        severity,
        title: `${customer.name} has not paid today`,
        message: `${reminderText} Last payment ${idleDays ?? 'not recorded'} ${idleDays === 1 ? 'day' : 'days'} ago.`,
        entityType: 'Customer',
        entityId: customer._id,
        meta: {
          customerName: customer.name,
          phone: customer.phone,
          balanceDue: customer.balanceDue,
          lastPaymentBusinessDate: lastPayment?.businessDate ?? null,
          idleDays,
          businessDate: today,
        },
        dedupeKey: `NO_PAYMENT:${customer._id}:${today}`,
      })
      if (notification) notifications.push(notification)
    }
  }

  return notifications
}

export async function evaluate(event) {
  if (!event?.type) return null
  if (event.type === 'stock') return evaluateStock(event.itemId)
  if (event.type === 'purchase') return evaluatePurchase(event.purchase)
  if (event.type === 'sales') return evaluateSales(event)
  if (event.type === 'unpaid-customers') return evaluateUnpaidCustomers(event)
  throw new Error(`Unsupported notification evaluation type: ${event.type}`)
}
