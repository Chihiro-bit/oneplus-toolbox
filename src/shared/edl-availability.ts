import type { DeviceInfo } from './types'

/** 只决定是否允许只读检测。版本号不能证明 EDL 编程器或签名可用。 */
export function showEdlReadOnly(device: DeviceInfo): boolean {
  if (device.mode !== 'system' && device.mode !== 'fastboot' && device.mode !== 'fastbootd') return false
  if (device.needsPick || !/oneplus/i.test(`${device.brand ?? ''} ${device.manufacturer ?? ''}`)) return false
  const match = [device.buildId, device.romVersion]
    .map((build) => build?.match(/(?:^|[^\d])(\d{1,2})\.(\d+)\.(\d+)\.(\d+)(?!\d)/))
    .find(Boolean)
  if (!match) return false
  const version = match.slice(1).map(Number)
  // 13 / 13T 的已知熔断线是 16.0.3.501；其余机型按 16.0.3.500 保守处理。
  const is13 = /(?:oneplus|一加)\s*13(?:t|s)?\b/i.test(device.model ?? '') || /^(PJZ110|PKX110)$/i.test(device.otaModel ?? '')
  const limit = is13 ? [16, 0, 3, 501] : [16, 0, 3, 500]
  for (let i = 0; i < 4; i++) {
    if (version[i] < limit[i]) return true
    if (version[i] > limit[i]) return false
  }
  return false
}

/** 仅用于开放刷写流程，不代表签名、编程器或散包已验证。 */
export function canUseEdlFlash(device: DeviceInfo): boolean {
  if (!showEdlReadOnly(device)) return false
  const known13 = /(?:oneplus|一加)\s*13(?:t|s)?\b/i.test(device.model ?? '') || /^(PJZ110|PKX110)$/i.test(device.otaModel ?? '')
  return known13 || /qualcomm/i.test(device.socManufacturer ?? '')
}
