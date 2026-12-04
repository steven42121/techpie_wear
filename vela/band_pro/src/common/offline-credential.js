// QR EC-M v10 holds 213 bytes: authorInfo + 5-byte time/CRC + 64-byte SM2.
'use strict'

const MAX_AUTHOR_INFO_BYTES = 213 - 5 - 64
const INVALID_CREDENTIAL = '凭证数据无效，请重新同步'

function credentialError(obj) {
  const hex = (s, max) => typeof s === 'string' && s.length > 0 &&
    s.length % 2 === 0 && s.length <= max && /^[0-9a-fA-F]+$/.test(s)
  if (!obj) return INVALID_CREDENTIAL
  if (typeof obj.authorInfo === 'string' && obj.authorInfo.length > MAX_AUTHOR_INFO_BYTES * 2) {
    return '离线凭证过长，最多支持144字节，请在手机端重新同步'
  }
  if (!hex(obj.privateKey, 64) || !hex(obj.pubX, 64) || !hex(obj.pubY, 64) ||
      !hex(obj.authorInfo, MAX_AUTHOR_INFO_BYTES * 2) ||
      typeof obj.expiresAt !== 'number' || !isFinite(obj.expiresAt) || obj.expiresAt <= 0 ||
      typeof obj.checksum !== 'number' || obj.checksum !== Math.floor(obj.checksum) ||
      obj.checksum < 0 || obj.checksum > 255) {
    return INVALID_CREDENTIAL
  }
  return ''
}

module.exports = { MAX_AUTHOR_INFO_BYTES, credentialError }
