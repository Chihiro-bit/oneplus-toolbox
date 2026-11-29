import { describe, expect, it } from 'vitest'
import { unsafeEdlXmlReason } from '../src/main/ops/edl'

describe('9008 XML 保护', () => {
  it('拦截 LUN5 和高风险分区', () => {
    expect(unsafeEdlXmlReason('<program physical_partition_number="5" label="xbl"/>')).toContain('LUN5')
    expect(unsafeEdlXmlReason("<program label='persist' physical_partition_number='0'/>" )).toContain('persist')
    expect(unsafeEdlXmlReason('<patch label="OCDT"/>')).toContain('OCDT')
    expect(unsafeEdlXmlReason('<program label="persist_a"/>')).toContain('persist')
    expect(unsafeEdlXmlReason('<patch physical_partition_number="0x5"/>')).toContain('LUN5')
  })
  it('普通分区不误报', () => {
    expect(unsafeEdlXmlReason('<program label="boot_a" physical_partition_number="0"/>')).toBeUndefined()
  })
})
