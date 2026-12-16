'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.AGENT_PORT) || 18700;
const INSTALL_ROOT = process.env.HEALER_INSTALL_ROOT || 'C:\\Healer Tool';

// ===== LIVE HARDWARE TELEMETRY (CPU %, GPU RTX via nvidia-smi, DISK) =====
let prevCpuSnap = os.cpus();
let liveCpuPct = 0;
let liveGpuInfo = null;
let liveDisks = [];

function sampleCpuPct() {
  const curr = os.cpus();
  let idleDiff = 0;
  let totalDiff = 0;
  for (let i = 0; i < curr.length; i++) {
    const p = prevCpuSnap[i]?.times || { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
    const c = curr[i].times;
    const idle = c.idle - p.idle;
    const total = (c.user - p.user) + (c.nice - p.nice) + (c.sys - p.sys) + (c.irq - p.irq) + idle;
    idleDiff += idle;
    totalDiff += total;
  }
  prevCpuSnap = curr;
  if (totalDiff > 0) {
    liveCpuPct = Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
  }
}

async function sampleGpu() {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
      '--format=csv,noheader,nounits'
    ], { timeout: 3000, windowsHide: true });
    const line = String(stdout || '').trim().split(/\r?\n/)[0];
    if (line) {
      const [name, util, memUsed, memTotal, temp] = line.split(',').map(s => s.trim());
      liveGpuInfo = {
        name: name || 'NVIDIA GPU',
        utilPct: Number(util) || 0,
        vramUsedGb: Number(((Number(memUsed) || 0) / 1024).toFixed(1)),
        vramTotalGb: Number(((Number(memTotal) || 0) / 1024).toFixed(1)),
        vramPct: Number(memTotal) > 0 ? Math.round((Number(memUsed) / Number(memTotal)) * 100) : 0,
        tempC: Number(temp) || 0
      };
    }
  } catch {
    // No NVIDIA GPU or nvidia-smi unavailable
  }
}

async function sampleDisks() {
  try {
    const drives = [];
    for (const letter of ['C', 'D', 'E']) {
      const root = `${letter}:\\`;
      if (!fs.existsSync(root)) continue;
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(root);
        const total = st.blocks * st.bsize;
        const free = st.bavail * st.bsize;
        if (total > 0) {
          drives.push({
            name: letter,
            freeGb: Number((free / 1073741824).toFixed(1)),
            totalGb: Number((total / 1073741824).toFixed(1)),
            usedPct: Math.round(((total - free) / total) * 100)
          });
        }
      }
    }
    liveDisks = drives;
  } catch {}
}

setInterval(sampleCpuPct, 2000);
setInterval(sampleGpu, 4000);
setInterval(sampleDisks, 30000);
sampleGpu();
sampleDisks();

// ===== PERSISTENT LIVE SCREEN & INPUT HELPER (ZERO WINDOW FLASH) =====
let screenHelper = null;
let screenPending = [];
let screenStdoutBuf = '';

function ensureScreenHelper() {
  if (screenHelper && !screenHelper.killed) return screenHelper;
  const helperPath = path.join(__dirname, 'screen-helper.ps1');
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$sig = '[DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e);'
$winMouse = Add-Type -MemberDefinition $sig -Name 'WinMouse' -Namespace 'Healer' -PassThru
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $cmd = $line | ConvertFrom-Json
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    if ($cmd.op -eq 'cap') {
      $q = [long]($cmd.q)
      if ($q -lt 20 -or $q -gt 95) { $q = 60 }
      $scale = [double]($cmd.scale)
      if ($scale -lt 0.25 -or $scale -gt 1.0) { $scale = 0.7 }
      $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
      $g.Dispose()
      $outBmp = $bmp
      if ($scale -lt 0.99) {
        $nw = [int]([Math]::Max(320, $bounds.Width * $scale))
        $nh = [int]([Math]::Max(200, $bounds.Height * $scale))
        $outBmp = New-Object System.Drawing.Bitmap($nw, $nh)
        $g2 = [System.Drawing.Graphics]::FromImage($outBmp)
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
        $g2.DrawImage($bmp, 0, 0, $nw, $nh)
        $g2.Dispose()
        $bmp.Dispose()
      }
      $ms = New-Object System.IO.MemoryStream
      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $q)
      $outBmp.Save($ms, $enc, $ep)
      $outBmp.Dispose()
      $b64 = [Convert]::ToBase64String($ms.ToArray())
      $ms.Dispose()
      [Console]::Out.WriteLine("OK|$($bounds.Width)|$($bounds.Height)|$b64")
    } elseif ($cmd.op -eq 'input') {
      $x = [int]([Math]::Round([double]$cmd.xNorm * $bounds.Width))
      $y = [int]([Math]::Round([double]$cmd.yNorm * $bounds.Height))
      if ($cmd.type -eq 'move') {
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point($x, $y)
      } elseif ($cmd.type -eq 'click') {
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point($x, $y)
        $winMouse::mouse_event(2, 0, 0, 0, 0)
        $winMouse::mouse_event(4, 0, 0, 0, 0)
      } elseif ($cmd.type -eq 'dblclick') {
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point($x, $y)
        $winMouse::mouse_event(2, 0, 0, 0, 0); $winMouse::mouse_event(4, 0, 0, 0, 0)
        Start-Sleep -Milliseconds 40
        $winMouse::mouse_event(2, 0, 0, 0, 0); $winMouse::mouse_event(4, 0, 0, 0, 0)
      } elseif ($cmd.type -eq 'rightclick') {
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point($x, $y)
        $winMouse::mouse_event(8, 0, 0, 0, 0)
        $winMouse::mouse_event(16, 0, 0, 0, 0)
      } elseif ($cmd.type -eq 'wheel') {
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point($x, $y)
        $winMouse::mouse_event(2048, 0, 0, [int]$cmd.delta, 0)
      } elseif ($cmd.type -eq 'text') {
        [System.Windows.Forms.SendKeys]::SendWait([string]$cmd.text)
      } elseif ($cmd.type -eq 'key') {
        [System.Windows.Forms.SendKeys]::SendWait([string]$cmd.key)
      }
      [Console]::Out.WriteLine("OK|INPUT")
    }
  } catch {
    [Console]::Out.WriteLine("ERR|" + [regex]::Replace($_.Exception.Message, '\\s+', ' '))
  }
}
`;
  fs.writeFileSync(helperPath, psScript, 'utf8');
  screenHelper = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', helperPath], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true
  });
  screenHelper.stdout.on('data', (chunk) => {
    screenStdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = screenStdoutBuf.indexOf('\n')) !== -1) {
      const line = screenStdoutBuf.slice(0, nl).trim();
      screenStdoutBuf = screenStdoutBuf.slice(nl + 1);
      const next = screenPending.shift();
      if (next) next.resolve(line);
    }
  });
  screenHelper.on('exit', () => {
    screenHelper = null;
    while (screenPending.length) {
      const next = screenPending.shift();
      next.reject(new Error('Screen helper exited'));
    }
  });
  return screenHelper;
}

function runScreenCommand(payloadObj) {
  return new Promise((resolve, reject) => {
    const helper = ensureScreenHelper();
    const timer = setTimeout(() => {
      reject(new Error('Screen helper timeout'));
    }, 10000);
    screenPending.push({
      resolve: (line) => { clearTimeout(timer); resolve(line); },
      reject: (err) => { clearTimeout(timer); reject(err); }
    });
    helper.stdin.write(JSON.stringify(payloadObj) + '\n');
  });
}

const TOOL_CATALOG = [
  {
    id: 'healer-via-studio',
    name: 'HEALER Via Studio',
    folder: 'HEALER Via Studio',
    exe: 'HEALER Via Studio.exe',
    appSubDir: 'resources\\app',
    port: 3110,
    repo: 'Vuhong-son/healer-via-studio',
    fullAsset: 'healer-via-studio-Full.zip'
  },
  {
    id: 'healer-page-studio',
    name: 'HEALER Page Studio',
    folder: 'HEALER Page Studio',
    exe: 'HEALER Page Studio.exe',
    appSubDir: 'resources\\app',
    port: 18710,
    repo: 'Vuhong-son/healer-page-studio',
    fullAsset: 'healer-page-studio-Full.zip'
  },
  {
    id: 'healer-ai-studio',
    name: 'HEALER AI Studio',
    folder: 'HEALER AI Studio',
    exe: 'HEALER AI Studio.exe',
    appSubDir: 'resources\\app',
    port: 18638,
    repo: 'Vuhong-son/healer-ai',
    fullAsset: 'healer-ai-studio-Full.zip'
  },
  {
    id: 'healer-extension',
    name: 'HEALER Extension',
    folder: 'HEALER Extension',
    exe: '',
    appSubDir: '',
    port: 0,
    repo: 'Vuhong-son/healer-extension',
    fullAsset: 'app-update.zip'
  }
];

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
  });
}

function checkPortOpen(port) {
  if (!port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(900);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
    sock.connect(port, '127.0.0.1');
  });
}

function readToolVersion(tool) {
  const baseDir = path.join(INSTALL_ROOT, tool.folder);
  const pkgPath = tool.appSubDir
    ? path.join(baseDir, tool.appSubDir, 'package.json')
    : path.join(baseDir, 'manifest.json');
  try {
    if (fs.existsSync(pkgPath)) {
      const j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return String(j.version || '1.0.0');
    }
  } catch {}
  return '—';
}

function isToolInstalled(tool) {
  const baseDir = path.join(INSTALL_ROOT, tool.folder);
  if (tool.exe) return fs.existsSync(path.join(baseDir, tool.exe));
  return fs.existsSync(path.join(baseDir, 'manifest.json'));
}

async function stopToolByPort(port) {
  if (!port) return;
  await execFileAsync('powershell', [
    '-NoProfile',
    '-WindowStyle', 'Hidden',
    '-Command',
    `Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`
  ], { timeout: 15000, windowsHide: true }).catch(() => {});
}

async function downloadAndExtract(url, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  const tmpZip = path.join(os.tmpdir(), `healer_agent_${Date.now()}.zip`);
  const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`, {
    redirect: 'follow',
    signal: AbortSignal.timeout(300000)
  });
  if (!res.ok) throw new Error(`Không tải được từ GitHub (HTTP ${res.status}). Hãy đảm bảo đã bấm Đẩy bản lên GitHub từ ACTIVE HEALER AI.`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(tmpZip, buf);

  try {
    await execFileAsync('powershell', [
      '-NoProfile',
      '-WindowStyle', 'Hidden',
      '-Command',
      `Expand-Archive -Path '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
    ], { timeout: 180000, windowsHide: true });
  } finally {
    await fsp.unlink(tmpZip).catch(() => {});
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;

  try {
    if (req.method === 'GET' && p === '/agent/status') {
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;
      const tools = await Promise.all(TOOL_CATALOG.map(async (t) => {
        const installed = isToolInstalled(t);
        const running = await checkPortOpen(t.port);
        return {
          id: t.id,
          name: t.name,
          port: t.port,
          repo: t.repo,
          installDir: path.join(INSTALL_ROOT, t.folder),
          installed,
          version: installed ? readToolVersion(t) : '—',
          running
        };
      }));
      const cpuModel = (os.cpus()[0]?.model || '').trim();
      const freeRamGb = Number((freeMem / 1073741824).toFixed(1));
      const estChromeThreads = Math.max(1, Math.floor(freeRamGb / 1.5));
      const estPhoneThreads = Math.max(1, Math.floor(freeRamGb / 3.2));
      return sendJson(res, 200, {
        ok: true,
        agentVersion: '1.3.0',
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        cpuModel,
        cpuCount: os.cpus().length,
        cpuPct: liveCpuPct,
        ramTotalGb: Number((totalMem / 1073741824).toFixed(1)),
        ramUsedGb: Number((usedMem / 1073741824).toFixed(1)),
        ramFreeGb: freeRamGb,
        ramPct: Math.round((usedMem / totalMem) * 100),
        gpu: liveGpuInfo,
        disks: liveDisks,
        capacity: { estChromeThreads, estPhoneThreads },
        uptimeHours: Number((os.uptime() / 3600).toFixed(1)),
        installRoot: INSTALL_ROOT,
        tools
      });
    }

    if (req.method === 'GET' && p === '/agent/metrics') {
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;
      const freeRamGb = Number((freeMem / 1073741824).toFixed(1));
      return sendJson(res, 200, {
        ok: true,
        hostname: os.hostname(),
        cpuModel: (os.cpus()[0]?.model || '').trim(),
        cpuCount: os.cpus().length,
        cpuPct: liveCpuPct,
        ramTotalGb: Number((totalMem / 1073741824).toFixed(1)),
        ramUsedGb: Number((usedMem / 1073741824).toFixed(1)),
        ramFreeGb: freeRamGb,
        ramPct: Math.round((usedMem / totalMem) * 100),
        gpu: liveGpuInfo,
        disks: liveDisks,
        capacity: {
          estChromeThreads: Math.max(1, Math.floor(freeRamGb / 1.5)),
          estPhoneThreads: Math.max(1, Math.floor(freeRamGb / 3.2))
        },
        uptimeHours: Number((os.uptime() / 3600).toFixed(1))
      });
    }

    if (req.method === 'POST' && p === '/agent/install') {
      const body = await readJsonBody(req);
      const tool = TOOL_CATALOG.find(t => t.id === body.id);
      if (!tool) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy Tool trong danh mục.' });
      if (tool.port) await stopToolByPort(tool.port);

      const destDir = path.join(INSTALL_ROOT, tool.folder);
      const url = tool.id === 'healer-extension'
        ? `https://raw.githubusercontent.com/${tool.repo}/main/app-update.zip`
        : `https://github.com/${tool.repo}/releases/latest/download/${tool.fullAsset}`;
      await downloadAndExtract(url, destDir);
      return sendJson(res, 200, {
        ok: true,
        message: `Đã tải & cài đặt ${tool.name} vào ${destDir} thành công!`,
        version: readToolVersion(tool)
      });
    }

    if (req.method === 'POST' && p === '/agent/update') {
      const body = await readJsonBody(req);
      const tool = TOOL_CATALOG.find(t => t.id === body.id);
      if (!tool) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy Tool trong danh mục.' });
      const wasRunning = await checkPortOpen(tool.port);
      if (tool.port) await stopToolByPort(tool.port);

      const destDir = tool.appSubDir
        ? path.join(INSTALL_ROOT, tool.folder, tool.appSubDir)
        : path.join(INSTALL_ROOT, tool.folder);
      const url = `https://raw.githubusercontent.com/${tool.repo}/main/app-update.zip`;
      await downloadAndExtract(url, destDir);

      if (wasRunning && tool.exe) {
        const exeFull = path.join(INSTALL_ROOT, tool.folder, tool.exe);
        if (fs.existsSync(exeFull)) {
          spawn(exeFull, [], { cwd: path.join(INSTALL_ROOT, tool.folder), detached: true, stdio: 'ignore' }).unref();
        }
      }
      return sendJson(res, 200, {
        ok: true,
        message: `Đã cập nhật OTA cho ${tool.name} (v${readToolVersion(tool)}) — giữ nguyên dữ liệu data/!`,
        version: readToolVersion(tool)
      });
    }

    if (req.method === 'POST' && p === '/agent/start') {
      const body = await readJsonBody(req);
      const tool = TOOL_CATALOG.find(t => t.id === body.id);
      if (!tool || !tool.exe) return sendJson(res, 400, { ok: false, error: 'Tool này không có file .exe để chạy nền.' });
      const toolDir = path.join(INSTALL_ROOT, tool.folder);
      const exeFull = path.join(toolDir, tool.exe);
      if (!fs.existsSync(exeFull)) {
        return sendJson(res, 404, { ok: false, error: `Chưa cài đặt ${tool.name}. Hãy bấm Tải & Cài từ GitHub trước!` });
      }
      spawn(exeFull, [], { cwd: toolDir, detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true, message: `Đã gửi lệnh khởi chạy ${tool.name}!` });
    }

    if (req.method === 'POST' && p === '/agent/stop') {
      const body = await readJsonBody(req);
      const tool = TOOL_CATALOG.find(t => t.id === body.id);
      if (!tool || !tool.port) return sendJson(res, 400, { ok: false, error: 'Tool này không chạy cổng dịch vụ.' });
      await stopToolByPort(tool.port);
      return sendJson(res, 200, { ok: true, message: `Đã tắt ${tool.name} (cổng ${tool.port}).` });
    }

    if (req.method === 'GET' && p === '/agent/screen.jpg') {
      const q = Math.max(25, Math.min(90, Number(u.searchParams.get('q')) || 60));
      const scale = Math.max(0.3, Math.min(1, Number(u.searchParams.get('scale')) || 0.7));
      const line = await runScreenCommand({ op: 'cap', q, scale });
      if (!line.startsWith('OK|')) throw new Error(line.slice(4) || 'Screen capture failed');
      const parts = line.split('|');
      const w = parts[1];
      const h = parts[2];
      const buf = Buffer.from(parts[3], 'base64');
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(buf.length),
        'X-Screen-Width': String(w),
        'X-Screen-Height': String(h),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      return res.end(buf);
    }

    if (req.method === 'POST' && p === '/agent/input') {
      const body = await readJsonBody(req);
      const line = await runScreenCommand({
        op: 'input',
        type: String(body.type || 'click'),
        xNorm: Number(body.xNorm) || 0,
        yNorm: Number(body.yNorm) || 0,
        delta: Number(body.delta) || 0,
        key: String(body.key || ''),
        text: String(body.text || '')
      });
      if (!line.startsWith('OK|')) throw new Error(line.slice(4) || 'Input failed');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/agent/self-update') {
      const url = `https://raw.githubusercontent.com/Vuhong-son/healer-server-agent/main/agent-server.js?t=${Date.now()}`;
      const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`Tải agent-server.js mới thất bại (HTTP ${r.status})`);
      const code = await r.text();
      if (!code.includes('HEALER Server Agent')) throw new Error('File tải về không hợp lệ.');
      await fsp.writeFile(path.join(__dirname, 'agent-server.js'), code, 'utf8');
      sendJson(res, 200, { ok: true, message: 'Đã tải bản Agent mới nhất từ GitHub! Đang tự khởi động lại trong 2 giây...' });

      const scriptPath = path.join(__dirname, 'agent-server.js');
      setTimeout(() => {
        server.close(() => {
          spawn(process.execPath, [scriptPath], {
            cwd: __dirname,
            detached: true,
            stdio: 'ignore',
            windowsHide: true
          }).unref();
          process.exit(0);
        });
        setTimeout(() => {
          spawn(process.execPath, [scriptPath], {
            cwd: __dirname,
            detached: true,
            stdio: 'ignore',
            windowsHide: true
          }).unref();
          process.exit(0);
        }, 1200);
      }, 250);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || String(err) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HEALER Server Agent running on http://0.0.0.0:${PORT} (Root: ${INSTALL_ROOT})`);
});
