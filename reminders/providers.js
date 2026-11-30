import webpush from 'web-push'
import { allowedPushEndpoint } from './privacy.js'

export async function sendPush(subscription, config, send = webpush.sendNotification) {
  if (!allowedPushEndpoint(subscription.endpoint)) throw { statusCode: 400 }
  await send(subscription, JSON.stringify({ title: 'Khata Collection Due', body: 'You have a scheduled collection. Open your dashboard to review.' }), {
    vapidDetails: { subject: config.vapidSubject, publicKey: config.vapidPublic, privateKey: config.vapidPrivate },
    TTL: 3600, timeout: 10000,
  })
  // Push service acceptance is not proof of display or receipt on a device.
  return { status: 'accepted' }
}
