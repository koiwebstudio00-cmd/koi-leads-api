import { test } from 'node:test'
import assert from 'node:assert/strict'
import { referralMetadata, normalizeEvent } from '../src/inbox/provider.ts'
import { conversationEvents } from '../src/conversation-events.ts'
import { fetchMetaAd, metadataHasCreativeName, paidAdId, parseMetaAd } from '../src/ads/meta-ad.ts'

// Sample Click-to-WhatsApp webhook. source_id is the Meta ad id.
const ctwaWebhook = {
  id: 'evt-ctwa-1',
  event: 'message.received',
  timestamp: '2026-12-15T12:00:00.000Z',
  account: { accountId: 'wa-account', profileId: 'profile', platform: 'whatsapp' },
  conversation: { platformConversationId: 'thread-1', participantId: '5493815550000', participantName: 'Ana' },
  message: {
    platformMessageId: 'wamid.1', platform: 'whatsapp', direction: 'incoming', text: 'Hola, vi el anuncio',
    sentAt: '2026-12-15T12:00:00.000Z', sender: { id: '5493815550000', name: 'Ana', phoneNumber: '5493815550000' },
    metadata: {
      referral: {
        source_url: 'https://fb.me/estudio', source_id: '120000000000000111', source_type: 'ad',
        headline: 'Consultá tu caso', body: 'Respuesta en el día',
        media_type: 'image', image_url: 'https://scontent.xx.fbcdn.net/creative.jpg',
        ctwa_clid: 'click-abc',
      },
    },
  },
  metadata: {
    ctwa_clid: 'click-abc', ctwa_source_id: '120000000000000111', ctwa_source_type: 'ad',
    ctwa_headline: 'Consultá tu caso', ctwa_body: 'Respuesta en el día',
    ctwa_image_url: 'https://scontent.xx.fbcdn.net/creative.jpg', ctwa_source_url: 'https://fb.me/estudio',
    adAttribution: { adId: '120000000000000111', name: 'Reels divorcio', campaignId: '900', campaignName: 'Casadey diciembre', adSetId: '800', adSetName: 'Tucumán 25-54' },
  },
}

test('Click-to-WhatsApp referral survives normalization from the message and the event', () => {
  const merged = referralMetadata(ctwaWebhook)
  assert.equal((merged.referral as { source_id: string }).source_id, '120000000000000111')
  assert.equal(merged.ctwa_headline, 'Consultá tu caso')
  const event = normalizeEvent(ctwaWebhook)
  assert.equal(event?.kind, 'message')
  if (event?.kind !== 'message') return
  assert.equal(event.metadata.ctwa_clid, 'click-abc')
  assert.equal((event.metadata.referral as { headline: string }).headline, 'Consultá tu caso')
  assert.equal(paidAdId(event.metadata), '120000000000000111')
  assert.equal(metadataHasCreativeName(event.metadata), true)
})

test('a referral that only lives on the message is still captured', () => {
  const payload = { ...ctwaWebhook, metadata: undefined, message: { ...ctwaWebhook.message, metadata: { referral: { source_type: 'ad', source_id: '42', ctwa_clid: 'only-message' } } } }
  const event = normalizeEvent(payload)
  assert.equal(event?.kind, 'message')
  if (event?.kind !== 'message') return
  assert.equal((event.metadata.referral as { source_id: string }).source_id, '42')
  assert.equal(paidAdId(event.metadata), '42')
  assert.equal(metadataHasCreativeName(event.metadata), false)
})

test('a direct WhatsApp message has no ad id', () => {
  const direct = { ...ctwaWebhook, metadata: {}, message: { ...ctwaWebhook.message, metadata: {} } }
  const event = normalizeEvent(direct)
  if (event?.kind !== 'message') throw new Error('expected message')
  assert.equal(paidAdId(event.metadata), null)
})

test('Evolution externalAdReply becomes an ad referral and a plain message does not', () => {
  const base = { key: { id: 'm1', fromMe: false, remoteJid: '5493815550000@s.whatsapp.net' }, messageTimestamp: 1_700_000_000, pushName: 'Ana' }
  const [ad] = conversationEvents('messages.upsert', 'koi-01', [{
    ...base,
    message: { extendedTextMessage: { text: 'Vi el video', contextInfo: { externalAdReply: {
      sourceId: '77', sourceType: 'ad', sourceUrl: 'https://fb.me/ad', title: 'Sucesiones', body: 'Escribinos',
      thumbnailUrl: 'https://cdn.example/thumb.jpg', ctwaClid: 'evo-click',
    } } } },
  }])
  assert.equal((ad?.adReferral as { sourceId: string }).sourceId, '77')
  assert.equal((ad?.adReferral as { title: string }).title, 'Sucesiones')
  const [plain] = conversationEvents('messages.upsert', 'koi-01', [{ ...base, message: { conversation: 'Hola' } }])
  assert.equal(plain?.adReferral, undefined)
  assert.equal(plain?.text, 'Hola')
})

test('Meta ad lookup parses creative names and degrades without a token or on failure', async () => {
  const parsed = parseMetaAd('77', { id: '77', name: 'Reels divorcio', campaign: { id: '900', name: 'Casadey' }, adset: { id: '800', name: 'Tucumán' }, creative: { title: 'Consultá', body: 'Hoy', image_url: 'https://cdn.example/a.jpg' } })
  assert.equal(parsed?.campaignName, 'Casadey')
  assert.equal(parsed?.headline, 'Consultá')
  assert.equal(parsed?.adSetName, 'Tucumán')
  assert.equal(parseMetaAd('77', { id: '78', name: 'Otro' }), null)
  assert.equal(parseMetaAd('77', { error: { code: 190, message: 'bad token' } }), null)
  let called = 0
  assert.equal(await fetchMetaAd('77', '   ', async () => { called++; return new Response('{}') }), null)
  assert.equal(called, 0)
  assert.equal(await fetchMetaAd('not-an-id', 'token', async () => { called++; return new Response('{}') }), null)
  assert.equal(called, 0)
  const missed = await fetchMetaAd('77', 'token-secret', async () => { throw new Error('https://graph.facebook.com/v21.0/77?access_token=token-secret') })
  assert.equal(missed, null)
  const denied = await fetchMetaAd('77', 'token-secret', async () => new Response('no', { status: 401 }))
  assert.equal(denied, null)
})
