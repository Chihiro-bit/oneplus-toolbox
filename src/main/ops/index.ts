import { FEATURES } from '@shared/features'
import { canUseEdlFlash, showEdlReadOnly } from '@shared/edl-availability'
import type { OperationRequest, OperationResult } from '@shared/types'
import { cloneApp, debloat, freezeApp, inspectManagedApp, installPlay, listApps, listSystemApps, listUserApps, otaUpdates } from './apps'
import { appPermissions, grantPermission } from './permissions'
import { backupApp, restoreApp } from './appbackup'
export { loadIcons } from './apps'
import { reboot, setLock, switchSlot } from './basic'
import { backupPartitions } from './backup'
import { bootCollect, snapshotUpdate } from './bootdiag'
import { driverCheck } from './drivers'
import { listRemote, pullFile, pushFiles, screenshot } from './media'
import { wireless } from './wireless'
export { mirrorState, onMirrorState, setMirrorTopmost, startMirror, stopMirror } from './media'
import { OpError, type OpContext } from './common'
import { exportDiagnostics } from './diagnostics'
import { edlChipInfo, edlDetect, edlFlash, edlProbe, edlReset } from './edl'
import { describe, detect } from '../device'
import { installApps } from './install'
import { installModules } from './modules'
import { network } from './network'
import { monitor } from './monitor'
import { verifyOta } from './ota'
import { modules, restoreStock, undoFlash, unroot } from './rescue'
import { root } from './root'
import { shizuku } from './shizuku'

export type { OpContext }

let edlReadOnlyVerifiedAt = 0
let edlFlashSession: { at: number; model: string } | undefined

export async function runOperation(req: OperationRequest, ctx: OpContext): Promise<OperationResult> {
  // 9008 关闭时界面上没有入口，这里再兜一层，防止旧界面或脚本调用
  if (!FEATURES.edl && req.kind === 'reboot' && req.target === 'edl')
    throw new OpError('9008 / EDL 相关功能暂时停用')
  if (req.kind === 'edlDetect') {
    const current = await detect(ctx.signal)
    if (current.mode === 'edl') {
      if (current.needsPick || Date.now() - edlReadOnlyVerifiedAt > 30 * 60_000)
        throw new OpError('需先在本次运行中确认熔断前版本，再于 30 分钟内进入 9008')
    } else {
      const device = await describe(current, ctx.signal)
      if (!showEdlReadOnly(device)) {
        edlReadOnlyVerifiedAt = 0
        edlFlashSession = undefined
        throw new OpError('当前设备不是可确认的熔断前一加版本，9008 检测已锁定')
      }
      edlReadOnlyVerifiedAt = Date.now()
      edlFlashSession = canUseEdlFlash(device) ? { at: Date.now(), model: device.otaModel ?? device.model ?? '' } : undefined
      return { ok: true, message: `已确认 ${device.model ?? device.otaModel ?? '一加设备'} 的版本符合检测条件。请让手机进入 9008 后再次检测端口`, edl: { ports: [], saharaOk: false } }
    }
  }
  if (req.kind === 'edlChipInfo') {
    const device = await detect(ctx.signal)
    if (device.mode !== 'edl' || device.needsPick || Date.now() - edlReadOnlyVerifiedAt > 30 * 60_000)
      throw new OpError('需先在本次运行中验证一加手机的熔断前版本，再于 30 分钟内进入 9008 读取芯片信息')
  }
  if (req.kind === 'edlProbe' || req.kind === 'edlFlash' || req.kind === 'edlReset') {
    const device = await detect(ctx.signal)
    if (device.mode !== 'edl' || device.needsPick || !edlFlashSession || Date.now() - edlFlashSession.at > 30 * 60_000)
      throw new OpError('9008 操作需要先在本次运行中确认熔断前的一加高通设备，并在 30 分钟内进入 9008')
    if (req.kind === 'edlFlash' && req.profile.expectedModel !== edlFlashSession.model)
      throw new OpError('刷写资料的目标机型与本次确认的手机型号不一致')
  }
  switch (req.kind) {
    case 'verifyOta':
      return verifyOta(req.id, req.path, ctx)
    case 'monitor':
      return monitor(req.days, ctx)
    case 'reboot':
      return reboot(req.target, ctx)
    case 'unlock':
      return setLock(true, ctx)
    case 'relock':
      return setLock(false, ctx)
    case 'switchSlot':
      return switchSlot(ctx)
    case 'root':
      return root(req.options, ctx)
    case 'unroot':
      return unroot(req.options, ctx)
    case 'restoreStock':
      return restoreStock(req.options, ctx)
    case 'undoFlash':
      return undoFlash(ctx)
    case 'backup':
      return backupPartitions(req.options, ctx)
    case 'screenshot':
      return screenshot(ctx)
    case 'wireless':
      return wireless(req.request, ctx)
    case 'listRemote':
      return listRemote(req.path, ctx)
    case 'pushFiles':
      return pushFiles(req.files, req.to, ctx)
    case 'pullFile':
      return pullFile(req.path, ctx)
    case 'driverCheck':
      return driverCheck(ctx)
    case 'bootCollect':
      return bootCollect(req.waitAdb, ctx)
    case 'snapshotUpdate':
      return snapshotUpdate(req.action, ctx)
    case 'modules':
      return modules(req.action, ctx)
    case 'installApps':
      return installApps(req.files, ctx)
    case 'exportDiagnostics':
      return exportDiagnostics(ctx)
    case 'listApps':
      return listApps(ctx)
    case 'listSystemApps':
      return listSystemApps(ctx)
    case 'debloat':
      return debloat(req.package, req.remove, ctx, req.root)
    case 'cloneApp':
      return cloneApp(req.package, req.enable, ctx)
    case 'installPlay':
      return installPlay(req.apk, ctx)
    case 'otaUpdates':
      return otaUpdates(req.disable, ctx)
    case 'shizuku':
      return shizuku(req.action, ctx)
    case 'listUserApps':
      return listUserApps(ctx)
    case 'inspectManagedApp':
      return inspectManagedApp(req.package, req.system, ctx)
    case 'freezeApp':
      return freezeApp(req.package, req.freeze, ctx)
    case 'appPermissions':
      return appPermissions(req.package, ctx)
    case 'grantPermission':
      return grantPermission(req.package, req.permission, req.grant, ctx)
    case 'network':
      return network(req.request, ctx)
    case 'backupApp':
      return backupApp(req.package, req.label, req.withData, ctx)
    case 'restoreApp':
      return restoreApp(req.dir, ctx)
    case 'installModules':
      return installModules(req.files, ctx)
    case 'edlDetect':
      return edlDetect(ctx)
    case 'edlChipInfo':
      return edlChipInfo(ctx)
    case 'edlProbe':
      return edlProbe(req.profile, ctx)
    case 'edlFlash':
      return edlFlash(req.profile, ctx)
    case 'edlReset':
      return edlReset(ctx)
  }
  // 界面比主进程新（例如开发时只热更新了界面）时会走到这里
  throw new OpError(`主进程不认识「${(req as { kind: string }).kind}」操作，请重启工具箱`)
}

export function isOpError(e: unknown): e is Error {
  return e instanceof OpError
}
