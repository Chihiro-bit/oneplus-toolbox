import { useState } from 'react'
import { HardDrive, RefreshCw } from 'lucide-react'
import { showEdlReadOnly } from '@shared/edl-availability'
import type { EdlState } from '@shared/types'
import { PageHeader, type PageProps } from './pages'
import { Callout, Card } from './ui'

export function EdlReadOnlyPage({ tb, allowedInEdl, onConfirmVersion }: PageProps & { allowedInEdl: boolean; onConfirmVersion: () => void }) {
  const device = tb.device
  const [result, setResult] = useState<EdlState>()
  const inEdl = device.mode === 'edl' && !device.needsPick
  const show = showEdlReadOnly(device) || (inEdl && allowedInEdl)
  const status = inEdl && show ? '本次连接已确认版本' : show ? '版本符合只读检测条件' : device.mode === 'none' ? '未连接设备' : inEdl ? '无法确认原系统版本' : '当前设备不符合检测条件'
  const ports = result?.ports ?? (inEdl ? [{ port: device.edlPort ?? '', name: device.device ?? '9008 设备' }] : [])

  return (
    <>
      <PageHeader title="9008 只读检测" desc="识别高通 9008 端口，并在进入 9008 后读取芯片信息" />
      <Callout tone="warn">
        <strong>{status}。</strong>{' '}
        {inEdl
          ? '9008 模式不提供可靠的机型或系统版本；需先在本次运行中于正常开机状态确认版本。'
          : `识别机型：${device.model ?? '未知'}；构建版本：${device.buildId ?? device.romVersion ?? '未知'}。版本符合条件也不能保证免授权刷写可用。`}
      </Callout>
      <Card className="action-card">
        <div className="action-icon accent"><HardDrive size={20} /></div>
        <h3>检测结果</h3>
        <p className="muted">当前仅提供端口枚举和 Sahara 芯片信息读取。深刷、重启到 9008 和加载编程器仍处于停用状态。</p>
        {ports.length > 0 ? <ul>{ports.map((p) => <li key={p.port || p.name}>{p.name}</li>)}</ul> : <p className="muted">尚未检测到 9008 端口。</p>}
        {result?.chipInfo && <pre className="edl-chip-info">{result.chipInfo}</pre>}
        <div className="btn-row">
          <button className="btn btn-secondary" disabled={tb.run.running || !show} title={show ? undefined : status} onClick={async () => { const r = await tb.start(inEdl ? '查找 9008 设备' : '确认 9008 适用性', { kind: 'edlDetect' }); setResult(r.edl); if (r.ok && showEdlReadOnly(device)) onConfirmVersion() }}>
            <RefreshCw size={15} /> {inEdl ? '检测端口' : '确认机型与版本'}
          </button>
          <button className="btn btn-secondary" disabled={tb.run.running || !inEdl || !show} title={!show ? status : !inEdl ? '请先让手机进入 9008 模式' : undefined} onClick={async () => setResult((await tb.start('读取 9008 芯片信息', { kind: 'edlChipInfo' })).edl)}>
            读取芯片信息
          </button>
        </div>
      </Card>
    </>
  )
}
