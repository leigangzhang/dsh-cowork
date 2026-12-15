/**
 * Comment attachment validation: accepted names, ceilings, image preview and
 * the size/error copy the tray shows.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const model = await import('../../../src/client/document/attachment-model.ts')
const protocol = await import('../../../src/protocol/document.ts')

const {
  ACCEPT,
  ALLOWED_NAME,
  COMMENT_ATTACHMENT_MAX_BYTES,
  COMMENT_ATTACHMENT_MAX_COUNT,
  TOO_MANY_ATTACHMENTS_TEXT,
  UNSUPPORTED_ATTACHMENT_TEXT,
  isImage,
  sizeLabel,
  validateAttachmentFiles,
} = model

function fileOf(name, bytes = 1) {
  return new File([new Uint8Array(bytes)], name)
}

test('limits come from the protocol constants and the picker accepts the lab set', () => {
  assert.equal(COMMENT_ATTACHMENT_MAX_BYTES, protocol.COMMENT_ATTACHMENT_MAX_BYTES)
  assert.equal(COMMENT_ATTACHMENT_MAX_BYTES, 2 * 1024 * 1024)
  assert.equal(COMMENT_ATTACHMENT_MAX_COUNT, protocol.COMMENT_ATTACHMENT_MAX_COUNT)
  assert.equal(COMMENT_ATTACHMENT_MAX_COUNT, 6)
  assert.equal(ACCEPT, 'image/png,image/jpeg,image/webp,image/gif,.txt,.md,.markdown,.csv,.tsv,.json')
  for (const name of ['a.png', 'a.JPG', 'a.jpeg', 'a.webp', 'a.gif', 'a.txt', 'a.md', 'a.markdown', 'a.csv', 'a.tsv', 'a.json']) {
    assert.equal(ALLOWED_NAME.test(name), true, name)
  }
  for (const name of ['a.exe', 'a.zip', 'a', 'a.html']) {
    assert.equal(ALLOWED_NAME.test(name), false, name)
  }
})

test('only png/jpeg/webp/gif media types preview as images', () => {
  for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    assert.equal(isImage({ mediaType }), true, mediaType)
  }
  for (const mediaType of ['image/svg+xml', 'text/plain', 'application/json', 'image/gif2']) {
    assert.equal(isImage({ mediaType }), false, mediaType)
  }
})

test('size labels: KB below 1 MiB, one-decimal MB at or above it', () => {
  assert.equal(sizeLabel(0), '1 KB')
  assert.equal(sizeLabel(400), '1 KB')
  assert.equal(sizeLabel(1536), '2 KB')
  assert.equal(sizeLabel(1024 * 1024), '1.0 MB')
  assert.equal(sizeLabel(1.5 * 1024 * 1024), '1.5 MB')
})

test('validateAttachmentFiles keeps accepted order and caps at the remaining room', () => {
  const empty = validateAttachmentFiles([], 0)
  assert.deepEqual(empty, { accepted: [], error: null })

  const first = fileOf('a.txt')
  const second = fileOf('b.png')
  const fine = validateAttachmentFiles([first, second], 0)
  assert.deepEqual(fine.accepted, [first, second])
  assert.equal(fine.error, null)
  assert.equal(validateAttachmentFiles([first], 4).error, null)
})

test('validateAttachmentFiles reports unsupported names and oversized files', () => {
  const badName = validateAttachmentFiles([fileOf('a.exe')], 0)
  assert.deepEqual(badName.accepted, [])
  assert.equal(badName.error, UNSUPPORTED_ATTACHMENT_TEXT)

  const big = validateAttachmentFiles([fileOf('big.txt', COMMENT_ATTACHMENT_MAX_BYTES + 1)], 0)
  assert.deepEqual(big.accepted, [])
  assert.equal(big.error, UNSUPPORTED_ATTACHMENT_TEXT)

  // Unsupported wins when both conditions apply (lab precedence).
  const mixed = validateAttachmentFiles([fileOf('a.exe'), fileOf('b.txt')], 5)
  assert.deepEqual(mixed.accepted.map((file) => file.name), ['b.txt'])
  assert.equal(mixed.error, UNSUPPORTED_ATTACHMENT_TEXT)
})

test('validateAttachmentFiles counts in-flight uploads against the six-file cap', () => {
  const pick = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => fileOf(name))
  // 第一次 3 个还在上传（未进 list）时再选 4 个：只剩 3 个名额，第 4 个被拒并提示上限。
  const whileThreeInFlight = validateAttachmentFiles(pick, 0, 3)
  assert.deepEqual(whileThreeInFlight.accepted.map((file) => file.name), ['a.txt', 'b.txt', 'c.txt'])
  assert.equal(whileThreeInFlight.error, TOO_MANY_ATTACHMENTS_TEXT)

  const fitsExactly = validateAttachmentFiles(pick.slice(0, 3), 0, 3)
  assert.equal(fitsExactly.accepted.length, 3)
  assert.equal(fitsExactly.error, null)

  const allRoomTaken = validateAttachmentFiles(pick, 0, COMMENT_ATTACHMENT_MAX_COUNT)
  assert.deepEqual(allRoomTaken.accepted, [])
  assert.equal(allRoomTaken.error, TOO_MANY_ATTACHMENTS_TEXT)

  // 已上传 2 个 + 在途 3 个 = 5，只再收 1 个。
  const oneLeft = validateAttachmentFiles(pick, 2, 3)
  assert.deepEqual(oneLeft.accepted.map((file) => file.name), ['a.txt'])
  assert.equal(oneLeft.error, TOO_MANY_ATTACHMENTS_TEXT)

  // 在途数量不影响单个文件的类型/2 MB 校验。
  const big = validateAttachmentFiles([fileOf('big.txt', COMMENT_ATTACHMENT_MAX_BYTES + 1)], 0, 3)
  assert.deepEqual(big.accepted, [])
  assert.equal(big.error, UNSUPPORTED_ATTACHMENT_TEXT)
})

test('validateAttachmentFiles reports and trims when the room is exhausted', () => {
  const a = fileOf('a.txt')
  const b = fileOf('b.txt')
  const atLimit = validateAttachmentFiles([a, b], COMMENT_ATTACHMENT_MAX_COUNT - 1)
  assert.deepEqual(atLimit.accepted, [a])
  assert.equal(atLimit.error, TOO_MANY_ATTACHMENTS_TEXT)

  const full = validateAttachmentFiles([a], COMMENT_ATTACHMENT_MAX_COUNT)
  assert.deepEqual(full.accepted, [])
  assert.equal(full.error, TOO_MANY_ATTACHMENTS_TEXT)

  const over = validateAttachmentFiles([a], COMMENT_ATTACHMENT_MAX_COUNT + 3)
  assert.deepEqual(over.accepted, [])
  assert.equal(over.error, TOO_MANY_ATTACHMENTS_TEXT)

  assert.equal(TOO_MANY_ATTACHMENTS_TEXT, '最多 6 个附件')
  assert.equal(UNSUPPORTED_ATTACHMENT_TEXT, '只支持图片和文本类文件，单个不超过 2 MB')
})
