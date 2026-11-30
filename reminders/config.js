// Read lazily: disabled by default, with no provider activity at module import.
export function reminderConfig(source = process.env) {
  return {
    live: source.REMINDER_DELIVERY_MODE === 'live',
    encryptionKey: source.REMINDER_ENCRYPTION_KEY ?? '',
    vapidPublic: source.VAPID_PUBLIC_KEY ?? '', vapidPrivate: source.VAPID_PRIVATE_KEY ?? '',
    vapidSubject: source.VAPID_SUBJECT ?? '',
  }
}
export function providerReady(channel, config) {
  if (channel === 'push') return Boolean(config.vapidPublic && config.vapidPrivate && config.vapidSubject)
  return false
}
