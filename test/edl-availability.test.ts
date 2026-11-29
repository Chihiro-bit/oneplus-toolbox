import { describe, expect, it } from 'vitest'
import { canUseEdlFlash, showEdlReadOnly } from '../src/shared/edl-availability'
import type { DeviceInfo } from '../src/shared/types'

const device = (buildId: string, model = 'OnePlus 13'): DeviceInfo => ({ mode: 'system', brand: 'OnePlus', model, buildId })

describe('showEdlReadOnly', () => {
  it('一加 13 在已知熔断版本之前显示', () => {
    expect(showEdlReadOnly(device('PJZ110_16.0.3.500(CN01)'))).toBe(true)
    expect(showEdlReadOnly(device('PJZ110_16.0.3.501(CN01)'))).toBe(false)
    expect(showEdlReadOnly(device('PJZ110_16.0.8.100(CN01)'))).toBe(false)
  })
  it('其他机型使用更保守的版本界限', () => {
    expect(showEdlReadOnly(device('CPH1234_15.0.1.100', 'OnePlus 11'))).toBe(true)
    expect(showEdlReadOnly(device('CPH1234_16.0.3.500', 'OnePlus 11'))).toBe(false)
  })
  it('缺少可靠身份或版本时锁定操作', () => {
    expect(showEdlReadOnly({ mode: 'system', brand: 'OnePlus', model: 'OnePlus 13' })).toBe(false)
    expect(showEdlReadOnly({ mode: 'system', brand: 'OPPO', buildId: '15.0.1.100' })).toBe(false)
    expect(showEdlReadOnly({ ...device('15.0.1.100'), needsPick: true })).toBe(false)
    expect(showEdlReadOnly({ mode: 'edl', edlPort: 'COM5' })).toBe(false)
  })
})

describe('canUseEdlFlash', () => {
  it('已知高通机型或明确报告 Qualcomm 的设备才开放刷写流程', () => {
    expect(canUseEdlFlash(device('PJZ110_16.0.3.500(CN01)'))).toBe(true)
    expect(canUseEdlFlash(device('PJZ110_16.0.3.501(CN01)'))).toBe(false)
    expect(canUseEdlFlash(device('CPH1234_15.0.1.100', 'OnePlus 11'))).toBe(false)
    expect(canUseEdlFlash({ ...device('CPH1234_15.0.1.100', 'OnePlus 11'), socManufacturer: 'Qualcomm' })).toBe(true)
    expect(canUseEdlFlash({ ...device('CPH1234_15.0.1.100', 'OnePlus 11'), socManufacturer: 'MediaTek' })).toBe(false)
  })
})
