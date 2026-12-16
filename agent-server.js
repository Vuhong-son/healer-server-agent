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
    '-Command',
    `Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`
  ], { timeout: 15000 }).catch(() => {});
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
      '-Command',
      `Expand-Archive -Path '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
    ], { timeout: 180000 });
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
      return sendJson(res, 200, {
        ok: true,
        agentVersion: '1.0.0',
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        cpuCount: os.cpus().length,
        ramTotalGb: Number((totalMem / 1073741824).toFixed(1)),
        ramUsedGb: Number((usedMem / 1073741824).toFixed(1)),
        ramPct: Math.round((usedMem / totalMem) * 100),
        uptimeHours: Number((os.uptime() / 3600).toFixed(1)),
        installRoot: INSTALL_ROOT,
        tools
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

    sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || String(err) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HEALER Server Agent running on http://0.0.0.0:${PORT} (Root: ${INSTALL_ROOT})`);
});
