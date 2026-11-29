import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, shell, Tray } from 'electron'
import { MONITOR_INTERVAL, type TemperatureSample } from '@shared/monitor'
import { MIRROR_HOTKEY, MIRROR_HOTKEY_LABEL, type CloseAction, type DeviceInfo, type LogEntry, type LogLevel, type MirrorOptions, type MirrorState, type OperationRequest, type OperationResult, type Settings } from '@shared/types'
import { getCatalog } from './catalog'
import { getOtaCatalog } from './ota-catalog'
import { describe, detect, selectDevice } from './device'
import { CancelledError, missingTools, tools } from './exec'
import { history } from './history'
import { appendLog, logDir, pruneLogs } from './logfile'
import { isOpError, loadIcons, mirrorState, onMirrorState, runOperation, setMirrorTopmost, startMirror, stopMirror } from './ops'
import { readMonitorApps } from './ops/apps'
import { readMonitorHistory, sampleMonitor } from './ops/monitor'
import { loadSettings, saveSettings } from './settings'
import { checkUpdate, downloadUpdate, installUpdate } from './update'

let win: BrowserWindow | null = null
let tray: Tray | null = null
let current: DeviceInfo = { mode: 'none' }
let busy: AbortController | null = null
/** 已经确认退出，关闭窗口时不再拦截 */
let quitting = false
/** 关闭确认框已经打开，避免重复弹窗 */
let closePrompt = false
/** 界面已经加载完成，可以弹出界面里的关闭确认框 */
let rendererReady = false
let monitorEnabled = false
let monitorWork: { controller: AbortController; done: Promise<unknown> } | undefined
let monitorTimer: ReturnType<typeof setInterval> | undefined
const monitorNotifications = new Set<Notification>()
let lastMonitorSample: { serial: string; time: number } | undefined

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function log(level: LogLevel, text: string): void {
  const entry: LogEntry = { time: Date.now(), level, text }
  send('log', entry)
  appendLog(entry)
}

function setDevice(d: DeviceInfo): void {
  if (current.serial !== d.serial || current.mode !== d.mode || current.needsPick !== d.needsPick) {
    monitorWork?.controller.abort()
  }
  current = d
  send('device', d)
}

function canMonitor(serial: string | undefined): serial is string {
  return !!serial && serial === current.serial && current.mode === 'system' && !current.needsPick && !quitting
}

function notifyHighTemperature(sample: TemperatureSample, serial: string): void {
  if (!sample.highTemperatureEvent || !monitorEnabled) return
  log('warn', `手机电池持续高温：${sample.battery?.toFixed(1)} °C`)
  if (!Notification.isSupported()) return
  const notification = new Notification({
    title: '一加工具箱 · 电池持续高温',
    body: `${current.model ?? serial} · ${sample.battery?.toFixed(1)} °C。点击查看采集记录。`,
    icon: appIcon()
  })
  monitorNotifications.add(notification)
  notification.once('close', () => monitorNotifications.delete(notification))
  notification.once('failed', () => monitorNotifications.delete(notification))
  notification.once('click', () => {
    monitorNotifications.delete(notification)
    showWindow()
    send('monitor:open', null)
  })
  notification.show()
}

function runMonitorWork<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const job = Promise.resolve().then(() => work(controller.signal)).finally(() => {
    if (monitorWork?.controller === controller) monitorWork = undefined
  })
  monitorWork = { controller, done: job }
  return job
}

function monitorContext(signal: AbortSignal) {
  return { signal, log: () => {}, step: () => {}, device: () => {} }
}

function backgroundSample(): void {
  const serial = current.serial
  if (!monitorEnabled || busy || monitorWork || !canMonitor(serial)) return
  if (lastMonitorSample?.serial === serial && Date.now() - lastMonitorSample.time < MONITOR_INTERVAL - 5000) return
  void runMonitorWork(async (signal) => {
    const reading = await sampleMonitor(serial, monitorContext(signal))
    if (!monitorEnabled || !canMonitor(serial)) return
    lastMonitorSample = { serial, time: reading.sample.time }
    send('monitor:sample', reading)
    notifyHighTemperature(reading.sample, serial)
  }).catch(() => { /* 断开连接或系统忙，下一次采集重试 */ })
}

// ───────────── 投屏窗口置顶（scrcpy 没有快捷键，用全局快捷键补上） ─────────────

let mirrorHotkey = false
/** 上一次同步时的投屏状态，只在打开 / 关闭时注册或注销快捷键 */
let lastMirrorRunning = false

function mirrorSnapshot(): MirrorState {
  const state = mirrorState()
  return { ...state, hotkey: state.running && mirrorHotkey }
}

async function toggleMirrorTopmost(): Promise<void> {
  const state = mirrorState()
  if (!state.running) return
  await setMirrorTopmost(!state.alwaysOnTop, log)
}

function syncMirrorHotkey(running: boolean): void {
  if (running === lastMirrorRunning) return
  lastMirrorRunning = running
  if (!running) {
    globalShortcut.unregister(MIRROR_HOTKEY)
    mirrorHotkey = false
    return
  }
  try {
    mirrorHotkey = globalShortcut.register(MIRROR_HOTKEY, () => {
      void toggleMirrorTopmost()
    })
  } catch {
    mirrorHotkey = false
  }
  if (!mirrorHotkey) log('warn', `全局快捷键 ${MIRROR_HOTKEY_LABEL} 被其它程序占用，投屏时请在界面上切换置顶`)
}

onMirrorState(() => {
  const running = mirrorState().running
  syncMirrorHotkey(running)
  send('mirror:state', mirrorSnapshot())
})

// ───────────── 设备轮询（执行操作期间暂停，由操作自己上报状态） ─────────────

let lastKey = ''
async function poll(): Promise<void> {
  if (!busy) {
    try {
      const d = await detect()
      const key = `${d.mode}|${d.serial ?? ''}|${d.needsPick ? 1 : 0}|${(d.devices ?? []).map((x) => `${x.serial}:${x.mode}`).join(',')}`
      if (key !== lastKey) {
        lastKey = key
        setDevice(d)
        // 状态变化后补全详情（型号、版本、槽位、解锁状态）
        if (!busy) {
          const full = await describe(d)
          if (lastKey === key) setDevice(full)
        }
      }
    } catch {
      /* 轮询失败忽略，下一轮再试 */
    }
  }
  setTimeout(poll, 2000)
}

// ───────────── IPC ─────────────

ipcMain.handle('device:get', () => current)
ipcMain.handle('device:select', (_e, serial: string) => {
  monitorWork?.controller.abort()
  selectDevice(serial)
  lastKey = '' // 下一轮轮询立即刷新
})

ipcMain.handle('monitor:history', (_e, serial: string) =>
  typeof serial === 'string' && serial === current.serial ? readMonitorHistory(serial) : [])
ipcMain.handle('monitor:enabled', () => monitorEnabled)
ipcMain.handle('monitor:enabled:set', (_e, enabled: boolean) => {
  monitorEnabled = enabled === true
  if (monitorEnabled) backgroundSample()
  return monitorEnabled
})
ipcMain.handle('monitor:apps', async (_e, serial: string, packages: unknown) => {
  if (!canMonitor(serial) || busy || monitorWork || !Array.isArray(packages) || packages.length > 24) return null
  try {
    return await runMonitorWork(signal => readMonitorApps(serial, packages, monitorContext(signal)))
  } catch {
    return null
  }
})

ipcMain.handle('op:run', async (_e, req: OperationRequest): Promise<OperationResult> => {
  if (busy) return { ok: false, message: '已有操作正在进行' }
  busy = new AbortController()
  log('step', `── 开始：${describeRequest(req) ?? req.kind} ──`)
  try {
    monitorWork?.controller.abort()
    await monitorWork?.done.catch(() => {})
    const result = await runOperation(req, {
      signal: busy.signal,
      log,
      step: (t) => {
        send('step', t)
        log('step', t)
      },
      device: setDevice
    })
    log(result.ok ? 'ok' : 'error', result.message)
    if (result.monitor) {
      lastMonitorSample = { serial: result.monitor.serial, time: result.monitor.sample.time }
      notifyHighTemperature(result.monitor.sample, result.monitor.serial)
    }
    if ((req.kind === 'listApps' || req.kind === 'listSystemApps' || req.kind === 'listUserApps' || req.kind === 'inspectManagedApp') && result.ok) {
      loadIcons((icons) => send('apps:icons', icons)).catch(() => {})
    }
    return result
  } catch (e) {
    const message =
      e instanceof CancelledError ? '操作已取消' : isOpError(e) ? e.message : `发生错误：${(e as Error).message}`
    log('error', message)
    return { ok: false, message }
  } finally {
    busy = null
    lastKey = '' // 操作结束后强制刷新一次设备状态
  }
})

ipcMain.handle('op:cancel', () => busy?.abort())

ipcMain.handle('dialog:rom', async () => {
  const r = await dialog.showOpenDialog(win!, {
    title: '选择 ROM 包（全量升级包）',
    properties: ['openFile'],
    filters: [
      { name: 'ROM 包', extensions: ['zip', 'ozip', 'bin'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  return r.canceled ? null : r.filePaths[0]
})

ipcMain.handle('dialog:apk', async (_e, title: string) => {
  const r = await dialog.showOpenDialog(win!, {
    title,
    properties: ['openFile'],
    filters: [{ name: 'Android 安装包', extensions: ['apk'] }]
  })
  return r.canceled ? null : r.filePaths[0]
})

function extFilters(extensions: string[]): { name: string; extensions: string[] }[] {
  if (extensions.length === 0) return []
  return [
    { name: extensions.map((e) => e.toUpperCase()).join(' / '), extensions },
    { name: '所有文件', extensions: ['*'] }
  ]
}

ipcMain.handle('dialog:file', async (_e, title: string, extensions: string[]) => {
  const r = await dialog.showOpenDialog(win!, {
    title,
    properties: ['openFile'],
    filters: extFilters(extensions)
  })
  return r.canceled ? null : r.filePaths[0]
})

ipcMain.handle('dialog:files', async (_e, title: string, extensions: string[]) => {
  const r = await dialog.showOpenDialog(win!, {
    title,
    properties: ['openFile', 'multiSelections'],
    filters: extFilters(extensions)
  })
  return r.canceled ? [] : r.filePaths
})

ipcMain.handle('dialog:dir', async (_e, title: string) => {
  const r = await dialog.showOpenDialog(win!, { title, properties: ['openDirectory'] })
  return r.canceled ? null : r.filePaths[0]
})

ipcMain.handle('catalog:get', (_e, refresh?: boolean) => getCatalog(refresh))
ipcMain.handle('ota:catalog', () => getOtaCatalog())
ipcMain.handle('settings:get', () => loadSettings())
ipcMain.handle('settings:set', async (_e, s: Settings) => {
  const saved = saveSettings(s)
  await getCatalog(true)
  return saved
})
ipcMain.handle('update:check', () => checkUpdate())
ipcMain.handle('update:download', () => downloadUpdate((p) => send('update:progress', p)))
ipcMain.handle('update:install', () => installUpdate())

ipcMain.handle('shell:openPath', (_e, p: string) => shell.showItemInFolder(p))
ipcMain.handle('shell:openExternal', (_e, url: string) => {
  if (/^https?:\/\//.test(url)) return shell.openExternal(url)
})
ipcMain.handle('shell:openLogDir', () => shell.openPath(logDir()))
ipcMain.handle('mirror:start', (_e, opts: MirrorOptions) => startMirror(opts, log))
ipcMain.handle('mirror:state', () => mirrorSnapshot())
ipcMain.handle('mirror:topmost', (_e, on: boolean) => setMirrorTopmost(on === true, log))
ipcMain.handle('history:get', (_e, serial: string) => history(serial))
ipcMain.handle('app:close', (_e, action: CloseAction, remember?: boolean) => {
  if (!closePrompt) return
  if (action !== 'tray' && action !== 'quit' && action !== 'cancel') throw new Error('无效的关闭操作')
  if (remember === true && action !== 'cancel') saveSettings({ ...loadSettings(), closeBehavior: action })
  closePrompt = false
  if (action === 'tray') minimizeToTray()
  else if (action === 'quit') quitApp()
})

function describeRequest(req: OperationRequest): string {
  switch (req.kind) {
    case 'verifyOta':
      return '校验本地全量 OTA'
    case 'monitor':
      return `读取温度与流量（最近 ${req.days} 天）`
    case 'reboot':
      return `重启到 ${req.target}`
    case 'unlock':
      return '解锁 Bootloader'
    case 'relock':
      return '上锁 Bootloader'
    case 'switchSlot':
      return '切换 A/B 槽位'
    case 'root':
      return `Root（${req.options.schemeId}）`
    case 'unroot':
      return '刷回原厂镜像'
    case 'restoreStock':
      return `刷回原厂 ${req.options.partitions.join('、')}`
    case 'undoFlash':
      return '撤销上一次刷写'
    case 'bootCollect':
      return '开机诊断：采集设备状态'
    case 'driverCheck':
      return '检查驱动'
    case 'screenshot':
      return '截图'
    case 'wireless':
      return { pair: '无线调试配对', connect: '无线连接', disconnect: '断开无线连接', fromUsb: '切换到无线调试' }[req.request.action]
    case 'listRemote':
      return `浏览 ${req.path}`
    case 'pushFiles':
      return `发送 ${req.files.length} 个文件到手机`
    case 'pullFile':
      return `从手机接收 ${req.path}`
    case 'backup':
      return req.options.source === 'device' ? '备份关键分区' : '从 ROM 保存原厂镜像'
    case 'snapshotUpdate':
      return req.action === 'cancel' ? '取消未合并的系统更新' : '继续合并系统更新'
    case 'modules':
      return { disable: '禁用全部模块', enable: '重新启用全部模块', remove: '删除全部 Magisk 模块' }[req.action]
    case 'installApps':
      return `安装应用（${req.files.length} 个文件）`
    case 'exportDiagnostics':
      return '导出诊断信息'
    case 'listApps':
      return '读取应用列表'
    case 'listSystemApps':
      return '读取系统应用列表'
    case 'debloat':
      return req.remove ? `${req.root ? 'Root 强制' : ''}卸载预装应用 ${req.package}` : `恢复预装应用 ${req.package}`
    case 'cloneApp':
      return req.enable ? `双开 ${req.package}` : `移除双开 ${req.package}`
    case 'installPlay':
      return '安装 Play 商店'
    case 'otaUpdates':
      return req.disable ? '禁用系统更新' : '恢复系统更新'
    case 'shizuku':
      return { start: '启动 Shizuku', status: '检查 Shizuku 状态', open: '打开 Shizuku', autostart: '设置 Shizuku 开机自启' }[req.action]
    case 'listUserApps':
      return '读取应用列表'
    case 'inspectManagedApp':
      return `读取应用 ${req.package}`
    case 'freezeApp':
      return req.freeze ? `冻结 ${req.package}` : `解冻 ${req.package}`
    case 'appPermissions':
      return `读取 ${req.package} 的权限`
    case 'grantPermission':
      return `${req.grant ? '授予' : '撤销'} ${req.package} 的 ${req.permission}`
    case 'network':
      return {
        status: '读取网络设置',
        captive: req.request.action === 'captive' && req.request.fix ? '修复联网检测' : '恢复默认联网检测',
        dns: `设置私人 DNS（${req.request.action === 'dns' ? req.request.mode : ''}）`
      }[req.request.action]
    case 'backupApp':
      return `备份 ${req.package}${req.withData ? '（含数据）' : ''}`
    case 'restoreApp':
      return `从 ${req.dir} 恢复应用`
    case 'installModules':
      return `安装模块（${req.files.length} 个文件）`
    case 'edlDetect':
      return '查找 9008 设备'
    case 'edlChipInfo':
      return '读取 9008 芯片信息'
    case 'edlProbe':
      return '9008 预检（只读）'
    case 'edlFlash':
      return req.profile.dryRunOnly ? '9008 预检（只读）' : '9008 刷写'
    case 'edlReset':
      return '退出 9008'
  }
}

// ───────────── 窗口 ─────────────

/** 托盘图标：打包后在 resources/icon.png，开发时用 build/icon.png */
function appIcon(): Electron.NativeImage {
  const file = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'build', 'icon.png')
  return nativeImage.createFromPath(file)
}

function showWindow(): void {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function quitApp(): void {
  quitting = true
  app.quit()
}

/** 收起到系统托盘；没有图标可用时退回最小化，免得窗口消失后找不回来 */
function minimizeToTray(): void {
  if (!win) return
  if (!tray || tray.isDestroyed()) {
    const icon = appIcon()
    if (icon.isEmpty()) {
      win.minimize()
      return
    }
    tray = new Tray(icon.resize({ width: 16, height: 16 }))
    tray.setToolTip('一加工具箱')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主界面', click: showWindow },
        { type: 'separator' },
        { label: '退出', click: quitApp }
      ])
    )
    tray.on('click', showWindow)
    tray.on('double-click', showWindow)
  }
  win.hide()
}

/** 关闭按钮交给界面自己的确认框处理，和项目里其它对话框保持一致 */
function requestClose(): void {
  if (!win) return
  const behavior = loadSettings().closeBehavior
  if (behavior === 'tray') { minimizeToTray(); return }
  if (behavior === 'quit') { quitApp(); return }
  if (closePrompt) {
    showWindow()
    return
  }
  closePrompt = true
  showWindow()
  send('app:close-request', null)
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16171b' : '#f6f7f9',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: nativeTheme.shouldUseDarkColors ? '#e6e7ea' : '#1d1f24',
      height: 40
    },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  })
  win.once('ready-to-show', () => win?.show())
  // 点关闭按钮时先询问：关闭程序，还是收起到系统托盘（界面还没加载好时直接关闭）
  win.on('close', (e) => {
    if (quitting || !rendererReady) return
    e.preventDefault()
    requestClose()
  })
  // 系统关机 / 注销时不再拦截
  win.on('session-end', () => {
    quitting = true
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  nativeTheme.on('updated', () => {
    win?.setTitleBarOverlay({ symbolColor: nativeTheme.shouldUseDarkColors ? '#e6e7ea' : '#1d1f24' })
  })

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(join(__dirname, '../renderer/index.html'))

  win.webContents.once('did-finish-load', () => {
    rendererReady = true
    const missing = missingTools()
    if (missing.length) log('error', `缺少工具：${missing.join(', ')}。开发环境请先运行 npm run fetch-tools`)
  })
}

app.whenReady().then(() => {
  app.setAppUserModelId('io.github.oneplus-toolbox')
  pruneLogs()
  createWindow()
  poll()
  monitorTimer = setInterval(backgroundSample, 5000)
})

app.on('before-quit', () => {
  quitting = true
  clearInterval(monitorTimer)
  monitorWork?.controller.abort()
})

app.on('window-all-closed', () => app.quit())

// 退出时关闭 adb server，避免残留进程占用 5037 端口
app.on('will-quit', () => {
  tray?.destroy()
  tray = null
  globalShortcut.unregisterAll()
  stopMirror()
  spawnSync(tools.adb, ['kill-server'], { windowsHide: true, timeout: 3000 })
})
