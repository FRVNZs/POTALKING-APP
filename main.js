const { app, BrowserWindow, Menu, ipcMain, globalShortcut, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const readline = require('readline');
const https = require('https');

let mainWindow;

// ============================================
// НАСТРОЙКИ (settings.json в userData)
// ============================================
const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');

const DEFAULT_SETTINGS = {
  hotkey: { type: 'key', vk: 66, label: 'B' },
  theme: 'light',
  mode: 'toggle', // toggle | ptt
  micDeviceId: null,
  nick: '',
  savedRooms: {}
};

function loadSettings() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  } catch (e) {
    // первый запуск: пробуем подхватить корневой settings.json (dev-сид)
    try {
      raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));
    } catch (e2) { /* нет сида — defaults */ }
  }
  const settings = Object.assign({}, DEFAULT_SETTINGS, raw || {});
  // legacy: hotkey строкой вида "Ctrl+H" или "H"
  if (typeof settings.hotkey === 'string') {
    const letter = settings.hotkey.replace(/^Ctrl\+/i, '').trim().toUpperCase();
    settings.hotkey = { type: 'key', vk: letter.charCodeAt(0), label: letter };
  }
  return settings;
}

let settings = loadSettings();

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
  } catch (e) {
    console.error('❌ Не удалось сохранить settings.json:', e.message);
  }
}

// ============================================
// ГЛОБАЛЬНЫЙ ХОТКЕЙ: LL-хук (не перехватывает ввод)
// ============================================
const VK_NAMES = {
  0x08: 'Backspace', 0x09: 'Tab', 0x0D: 'Enter', 0x10: 'Shift', 0x11: 'Ctrl',
  0x12: 'Alt', 0x13: 'Pause', 0x14: 'CapsLock', 0x1B: 'Esc', 0x20: 'Space',
  0x21: 'PageUp', 0x22: 'PageDown', 0x23: 'End', 0x24: 'Home',
  0x25: 'Left', 0x26: 'Up', 0x27: 'Right', 0x28: 'Down',
  0x2D: 'Insert', 0x2E: 'Delete', 0x5B: 'Win', 0x5C: 'Win',
  0x60: 'Num0', 0x61: 'Num1', 0x62: 'Num2', 0x63: 'Num3', 0x64: 'Num4',
  0x65: 'Num5', 0x66: 'Num6', 0x67: 'Num7', 0x68: 'Num8', 0x69: 'Num9',
  0x6A: 'Num*', 0x6B: 'Num+', 0x6D: 'Num-', 0x6E: 'Num.', 0x6F: 'Num/'
};
for (let i = 1; i <= 24; i++) VK_NAMES[0x6F + i] = 'F' + i;

function vkLabel(vk, ch) {
  if (ch && ch.trim()) return ch.toUpperCase();
  return VK_NAMES[vk] || ('Key ' + vk);
}

let hookChild = null;
let hookFailed = false;
let capturing = false;
let held = false;
let inputFocused = false;
let quitting = false;

function hookPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'hook.ps1')
    : path.join(__dirname, 'hook.ps1');
}

function matchesBind(ev) {
  const hk = settings.hotkey;
  if (!hk) return false;
  if (ev.t === 'k') return hk.type === 'key' && hk.vk === ev.vk;
  if (ev.t === 'm') return hk.type === 'mouse' && hk.button === ev.b;
  return false;
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function handleHookEvent(ev) {
  if (ev.t === 'err') {
    console.error('❌ Хук не установился, fallback на globalShortcut');
    startFallback();
    return;
  }
  const isDown = ev.down === true;

  if (capturing && isDown) {
    capturing = false;
    const bind = ev.t === 'k'
      ? { type: 'key', vk: ev.vk, label: vkLabel(ev.vk, ev.ch) }
      : { type: 'mouse', button: ev.b, label: 'Mouse ' + ev.b };
    sendToRenderer('bind-captured', bind);
    return;
  }

  if (!matchesBind(ev)) return;

  if (isDown) {
    if (held) return; // автоповтор зажатой клавиши
    held = true;
    if (!inputFocused) sendToRenderer('hotkey-down', settings.hotkey);
  } else {
    held = false;
    sendToRenderer('hotkey-up', settings.hotkey);
  }
}

function startHook() {
  if (quitting) return;
  try {
    hookChild = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', hookPath()
    ], { windowsHide: true });
  } catch (e) {
    console.error('❌ powershell spawn:', e.message);
    startFallback();
    return;
  }

  hookChild.on('error', (e) => {
    console.error('❌ powershell error:', e.message);
    hookFailed = true;
    startFallback();
  });

  readline.createInterface({ input: hookChild.stdout }).on('line', (line) => {
    try {
      handleHookEvent(JSON.parse(line));
    } catch (e) { /* не JSON — пропускаем */ }
  });

  hookChild.stderr.on('data', (d) => console.error('hook stderr:', d.toString().trim()));

  hookChild.on('exit', (code) => {
    hookChild = null;
    if (!quitting && !hookFailed) {
      console.log(`⚠️ Хук завершился (code ${code}), перезапуск через 2с`);
      setTimeout(startHook, 2000);
    }
  });

  console.log('✅ LL-хук запущен (клавиши и кнопки мыши слушаются глобально, ввод не перехватывается)');
}

// Fallback: если хук недоступен — globalShortcut (перехватывает комбинацию системно)
function startFallback() {
  hookFailed = true;
  if (settings.hotkey && settings.hotkey.type === 'mouse') {
    console.error('❌ Мышиный бинд требует LL-хук, fallback недоступен');
    sendToRenderer('hook-unavailable', true);
    return;
  }
  const acc = fallbackAccelerator();
  globalShortcut.unregisterAll();
  const ok = globalShortcut.register(acc, () => {
    sendToRenderer('hotkey-down', settings.hotkey);
    sendToRenderer('hotkey-up', settings.hotkey);
  });
  console.log(ok ? `⚠️ Fallback globalShortcut: ${acc}` : `❌ Fallback не зарегистрирован: ${acc}`);
  sendToRenderer('hook-unavailable', true);
}

function fallbackAccelerator() {
  const hk = settings.hotkey;
  if (hk && hk.type === 'key') {
    const ch = String.fromCharCode(hk.vk);
    if (ch >= 'A' && ch <= 'Z') return ch;
    if (ch >= '0' && ch <= '9') return ch;
    if (VK_NAMES[hk.vk] && /^F\d+$/.test(VK_NAMES[hk.vk])) return VK_NAMES[hk.vk];
  }
  return 'B';
}

function rebindHook() {
  held = false;
  if (hookFailed) {
    globalShortcut.unregisterAll();
    hookFailed = false;
    startFallback();
  }
}

// ============================================
// ОКНО
// ============================================
function createWindow() {
  mainWindow = new BrowserWindow({
    icon: path.join(__dirname, 'assets', 'logo.png'),
    width: 900,
    height: 700,
    minWidth: 700,
    minHeight: 700,
    resizable: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    },
    frame: false,
    transparent: false,
    backgroundColor: settings.theme === 'dark' ? '#251A11' : settings.theme === 'hitech' ? '#07080a' : settings.theme === 'stone' ? '#101214' : '#F6E8D2'
  });

  Menu.setApplicationMenu(null);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile('index.html');

  // глобальный трекинг курсора: drag-регионы окна не отдают pointer-события странице,
  // поэтому позицию опрашиваем в main и шлём в renderer для liquid-glass блика
  const cursorTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
    const p = screen.getCursorScreenPoint();
    const b = mainWindow.getContentBounds();
    mainWindow.webContents.send('cursor-pos', { x: p.x - b.x, y: p.y - b.y });
  }, 16);
  mainWindow.on('closed', () => clearInterval(cursorTimer));

  // скруглённые края окна через Win32-регион (без прозрачности = гладкий ресайз)
  mainWindow.on('resize', () => sendShape(28));
  mainWindow.on('maximize', () => sendShape(0));
  mainWindow.on('unmaximize', () => sendShape(28));
  mainWindow.on('restore', () => sendShape(28));
  mainWindow.webContents.once('did-finish-load', () => sendShape(28));
}

function sendShape(radius) {
  if (!hookChild || !hookChild.stdin.writable || !mainWindow || mainWindow.isDestroyed()) return;
  const [w, h] = mainWindow.getSize();
  // регион задаётся в физических пикселях, getSize() отдаёт DIPs
  const sf = screen.getDisplayMatching(mainWindow.getBounds()).scaleFactor;
  const hwnd = mainWindow.getNativeWindowHandle().readUInt32LE(0);
  hookChild.stdin.write(`shape ${hwnd} ${Math.round(w * sf)} ${Math.round(h * sf)} ${Math.round(radius * sf)}\n`);
}

app.whenReady().then(() => {
  createWindow();
  startHook();
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('will-quit', () => {
  quitting = true;
  globalShortcut.unregisterAll();
  if (hookChild) hookChild.kill();
});

// ============================================
// IPC
// ============================================
ipcMain.on('settings-get', (event) => {
  event.returnValue = settings;
});

ipcMain.on('settings-set', (event, patch) => {
  settings = Object.assign({}, settings, patch || {});
  saveSettings();
  if (patch && patch.hotkey) rebindHook();
  event.returnValue = settings;
});

ipcMain.on('bind-start', () => {
  capturing = true;
  held = false;
});

ipcMain.on('bind-cancel', () => {
  capturing = false;
});

ipcMain.on('input-focus', (event, focused) => {
  inputFocused = !!focused;
});

// Аватар из публичного Steam-профиля (XML отдаёт avatarFull; fetch из main — без CORS)
ipcMain.on('steam-avatar', (event, url) => {
  let replied = false;
  const reply = (v) => {
    if (!replied) { replied = true; event.returnValue = v; }
  };
  const m = String(url || '').match(/steamcommunity\.com\/(id|profiles)\/([^/?#]+)/i);
  if (!m) {
    reply({ error: 'Нужна ссылка вида steamcommunity.com/id/… или /profiles/…' });
    return;
  }
  const req = https.get(`https://steamcommunity.com/${m[1]}/${m[2]}?xml=1`, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => {
      const a = body.match(/<avatarFull><!\[CDATA\[(.*?)\]\]><\/avatarFull>/);
      reply(a ? { url: a[1] } : { error: 'Аватар не найден (профиль закрыт или ссылка неверна)' });
    });
  });
  req.on('error', (e) => reply({ error: e.message }));
  req.setTimeout(10000, () => { req.destroy(); reply({ error: 'Steam не ответил за 10с' }); });
});