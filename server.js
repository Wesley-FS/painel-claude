// Painel de consumo do Claude. Sem dependências: só Node 18+ e o Claude Code logado.
// Lê os limites com `claude -p "/usage"`, comando local que não gasta tokens.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const DATA = process.env.PAINEL_DADOS || path.join(__dirname, 'dados');
const FAKE = process.env.PAINEL_SIMULADO; // arquivo com um texto de /usage, para testes
const CONFIG = path.join(DATA, 'config.json');
const HISTORY = path.join(DATA, 'historico.jsonl');
const ALERTS = path.join(DATA, 'alertas.json');
const KEEP_MS = 8 * 864e5;
fs.mkdirSync(DATA, { recursive: true });

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const config = {
  porta: 4777, intervaloSegundos: 60, avisos: [70, 85, 95], notificar: true, claudePath: '',
  publicar: { repositorio: '', minutos: 10 }, // vazio = não envia nada para fora
  ...readJson(CONFIG, {}),
};
if (process.env.PAINEL_PORTA) config.porta = Number(process.env.PAINEL_PORTA);
const saveConfig = () => fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
if (!fs.existsSync(CONFIG)) saveConfig();

let history = [];
try {
  history = fs.readFileSync(HISTORY, 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } })
    .filter(s => s.t > Date.now() - KEEP_MS);
  fs.writeFileSync(HISTORY, history.map(s => JSON.stringify(s) + '\n').join(''));
} catch {}
const alertState = readJson(ALERTS, {});
const status = { windows: [], local: {}, updatedAt: null, error: null, halted: false, publicacao: null };

// ---------- leitura ----------
function findClaude() {
  if (config.claudePath) return config.claudePath;
  if (process.platform !== 'win32') return 'claude';
  try {
    const found = execFileSync('where', ['claude'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean);
    return found.find(f => /\.exe$/i.test(f)) || found.find(f => /\.cmd$/i.test(f)) || 'claude';
  } catch { return 'claude'; }
}

function parseReset(text, now = new Date()) {
  const m = /(?:([A-Z][a-z]{2}) (\d{1,2})(?:, | at ))?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text || '');
  if (!m) return null;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const d = new Date(now);
  if (m[1]) d.setMonth(months.indexOf(m[1].toLowerCase()), Number(m[2]));
  d.setHours((Number(m[3]) % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0), Number(m[4] || 0), 0, 0);
  if (d < now - 864e5) d.setFullYear(d.getFullYear() + 1);
  else if (!m[1] && d < now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function parseUsage(text) {
  const windows = [];
  for (const line of text.split('\n')) {
    const m = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*([\d.]+)% used(.*)$/.exec(line);
    if (!m) continue;
    const session = m[1] === 'session';
    const model = m[2] && m[2] !== 'all models' ? m[2] : '';
    windows.push({
      key: session ? 'sessao' : model ? 'semana:' + model : 'semana',
      name: session ? 'Limite de 5 horas' : model ? `Semana, só ${model}` : 'Limite semanal',
      pct: Number(m[3]),
      resetsAt: parseReset(/resets (.+)$/.exec(m[4])?.[1]),
    });
  }
  const local = {};
  for (const m of text.matchAll(/^Last (24h|7d) · ([\d,.]+) requests?/gm)) local[m[1]] = m[2];
  return { windows, local };
}

function fetchUsage() {
  if (FAKE) return Promise.resolve(fs.readFileSync(FAKE, 'utf8'));
  return new Promise((resolve, reject) => {
    const bin = findClaude();
    const shell = /\.cmd$/i.test(bin);
    const child = execFile(shell ? `"${bin}"` : bin, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'],
      { cwd: DATA, timeout: 60000, windowsHide: true, shell, maxBuffer: 8e6 }, (err, out) => {
        let r;
        try { r = JSON.parse(out); } catch {
          return reject(new Error(err?.code === 'ENOENT' ? 'Não encontrei o Claude Code nesta máquina.' : 'O Claude Code não respondeu. Confira se ele está logado.'));
        }
        // Se uma versão antiga mandar "/usage" ao modelo, isso gastaria tokens a cada leitura.
        if (r.total_cost_usd > 0 || r.num_turns > 0) {
          status.halted = true;
          return reject(new Error('Esta versão do Claude Code gastou tokens para responder. Parei as leituras: atualize com "claude update" e reinicie o painel.'));
        }
        if (r.is_error) return reject(new Error(String(r.result).slice(0, 200)));
        resolve(String(r.result));
      });
    child.stdin.end();
  });
}

// ---------- previsão ----------
function forecast(w, now) {
  const span = w.key === 'sessao' ? 36e5 : 864e5;
  const minSpan = w.key === 'sessao' ? 6e5 : 3 * 36e5;
  let pts = history.filter(s => s.t >= now - span && s.w[w.key] != null).map(s => [s.t, s.w[w.key]]);
  for (let i = pts.length - 1; i > 0; i--) if (pts[i][1] < pts[i - 1][1]) { pts = pts.slice(i); break; }
  if (pts.length < 2 || !w.resetsAt) return undefined; // ainda sem histórico
  const [a, b] = [pts[0], pts[pts.length - 1]];
  if (b[0] - a[0] < minSpan) return undefined;
  if (b[1] <= a[1]) return null;
  const hitsAt = now + (100 - w.pct) * (b[0] - a[0]) / (b[1] - a[1]);
  return hitsAt < w.resetsAt ? hitsAt : null;
}

// ---------- avisos ----------
const clock = t => new Date(t).toLocaleString('pt-BR', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

// Em fila: o Windows descarta notificações enviadas ao mesmo tempo.
let queue = Promise.resolve();
function notify(title, body) {
  return queue = queue.then(async () => {
    for (let i = 1; i <= 3; i++) {
      if (await sendNotification(title, body)) return true;
      await new Promise(r => setTimeout(r, 1000));
    }
    console.error('Não consegui notificar:', title);
    return false;
  });
}
const sendNotification = (title, body) => new Promise(resolve => {
  const done = err => resolve(!err);
  if (process.platform === 'win32') {
    const ps = `$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$t = $x.GetElementsByTagName('text')
[void]$t.Item(0).AppendChild($x.CreateTextNode($env:PAINEL_TITULO))
[void]$t.Item(1).AppendChild($x.CreateTextNode($env:PAINEL_TEXTO))
$id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
    execFile('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
      { windowsHide: true, env: { ...process.env, PAINEL_TITULO: title, PAINEL_TEXTO: body } }, done);
  } else if (process.platform === 'darwin') {
    execFile('osascript', ['-e', 'on run a', '-e', 'display notification (item 2 of a) with title (item 1 of a) sound name "Glass"', '-e', 'end run', title, body], done);
  } else execFile('notify-send', [title, body], done);
});

function checkAlerts(windows) {
  let changed = false;
  for (const w of windows) {
    const prev = alertState[w.key] || { level: 0, pct: 0 };
    let level = prev.level;
    if (w.pct < prev.pct - 5 || w.pct === 0) { // a janela virou
      if (level && config.notificar) notify(`${w.name}: renovado`, `Uso atual: ${w.pct}%.`);
      level = 0;
    }
    const crossed = Math.max(0, ...config.avisos.filter(a => w.pct >= a));
    if (crossed > level) {
      console.log(`${new Date().toISOString()} aviso ${w.key} ${w.pct}% (nível ${crossed}%)`);
      if (config.notificar) notify(`Claude: ${w.pct}% do ${w.name.toLowerCase()}`, w.resetsAt ? `Renova ${clock(w.resetsAt)}.` : 'Limite quase no fim.');
      level = crossed;
    }
    if (level !== prev.level) changed = true;
    alertState[w.key] = { level, pct: w.pct };
  }
  fs.writeFileSync(ALERTS, JSON.stringify(alertState));
  return changed;
}

// ---------- publicação (opcional) ----------
// Envia só percentuais e horários ao branch "dados", sempre como um único commit, sem acumular histórico.
const PUB = path.join(DATA, 'publicacao');
// Sai na hora se um aviso mudou, em até 2 minutos se o percentual mudou, e a cada "minutos" se nada mudou.
let publishing = false, lastTry = 0, lastSent = '';
const git = (...args) => new Promise((resolve, reject) => execFile('git', ['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', ...args], {
  cwd: PUB, windowsHide: true, timeout: 60000,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
    GIT_AUTHOR_NAME: 'painel', GIT_AUTHOR_EMAIL: 'painel@users.noreply.github.com', GIT_COMMITTER_NAME: 'painel', GIT_COMMITTER_EMAIL: 'painel@users.noreply.github.com' },
}, (err, out, stderr) => err ? reject(new Error((stderr || err.message).trim().split('\n').pop())) : resolve(out.trim())));

async function publish(force) {
  const { repositorio, minutos } = config.publicar || {};
  if (!repositorio || FAKE || publishing) return;
  const every = Math.max(5, Number(minutos) || 10) * 6e4;
  const current = status.windows.map(w => w.key + w.pct).join();
  const wait = current === lastSent ? every : 12e4;
  if (!force && Date.now() - lastTry < wait - 5000) return;
  publishing = true; lastTry = Date.now();
  try {
    const seen = new Set();
    const sparse = history.filter((s, i) => { const b = Math.floor(s.t / 6e5); const first = !seen.has(b); seen.add(b); return first || i === history.length - 1; });
    fs.mkdirSync(PUB, { recursive: true });
    if (!fs.existsSync(path.join(PUB, '.git'))) await git('init', '-q');
    fs.writeFileSync(path.join(PUB, 'status.json'), JSON.stringify({
      windows: status.windows, updatedAt: status.updatedAt, avisos: config.avisos, intervalo: every / 1000, history: sparse,
    }));
    await git('add', 'status.json');
    const commit = await git('commit-tree', await git('write-tree'), '-m', 'Consumo atual');
    await git('push', '-q', '--force', repositorio, commit + ':refs/heads/dados');
    lastSent = current;
    status.publicacao = { em: Date.now(), erro: null };
  } catch (e) {
    status.publicacao = { em: status.publicacao?.em || null, erro: e.message };
    console.error('Falha ao publicar:', e.message);
  } finally { publishing = false; }
}

let running = null;
function poll() {
  if (status.halted) return Promise.resolve();
  return running ||= (async () => {
    try {
      const { windows, local } = parseUsage(await fetchUsage());
      if (!windows.length) throw new Error('O Claude Code respondeu sem os limites do plano. Isso acontece com chave de API ou se o formato do /usage mudou.');
      const now = Date.now();
      const sample = { t: now, w: Object.fromEntries(windows.map(w => [w.key, w.pct])) };
      history.push(sample);
      history = history.filter(s => s.t > now - KEEP_MS);
      fs.appendFileSync(HISTORY, JSON.stringify(sample) + '\n');
      Object.assign(status, { windows: windows.map(w => ({ ...w, hitsAt: forecast(w, now) })), local, updatedAt: now, error: null });
      publish(checkAlerts(windows));
    } catch (e) { status.error = e.message; console.error(e.message); }
  })().finally(() => { running = null; });
}

// ---------- servidor (só esta máquina) ----------
function thin(points, max = 700) {
  const step = Math.ceil(points.length / max);
  return points.filter((_, i) => i % step === 0 || i === points.length - 1);
}
const server = http.createServer(async (req, res) => {
  const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  const hosts = [`localhost:${config.porta}`, `127.0.0.1:${config.porta}`];
  if (!hosts.includes(req.headers.host)) return json(403, { error: 'host' });
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    const hours = url.searchParams.get('h') === '168' ? 168 : 24;
    return json(200, {
      ...status, host: os.hostname(), simulado: !!FAKE, avisos: config.avisos, notificar: config.notificar,
      intervalo: config.intervaloSegundos, history: thin(history.filter(s => s.t > Date.now() - hours * 36e5)),
    });
  }
  if (req.method === 'POST') {
    if (!hosts.some(h => req.headers.origin === 'http://' + h)) return json(403, { error: 'origin' });
    if (url.pathname === '/api/atualizar') { await poll(); return json(200, { ok: true }); }
    if (url.pathname === '/api/testar') { return json(200, { ok: await notify('Claude: teste de aviso', 'Os avisos do painel vão aparecer assim.') }); }
    if (url.pathname === '/api/config') {
      let body = '';
      for await (const c of req) { body += c; if (body.length > 2000) return json(413, { error: 'grande demais' }); }
      let b; try { b = JSON.parse(body); } catch { return json(400, { error: 'json' }); }
      const av = [...new Set((Array.isArray(b?.avisos) ? b.avisos : []).map(Number))].sort((x, y) => x - y);
      if (av.length !== 3 || av.some(n => !(n >= 1 && n <= 100))) return json(400, { error: 'Use três percentuais diferentes, de 1 a 100.' });
      config.avisos = av; config.notificar = !!b.notificar; saveConfig();
      return json(200, { ok: true });
    }
  }
  json(404, { error: 'não encontrado' });
});

const address = `http://localhost:${config.porta}`;
const openBrowser = () => {
  if (process.argv.includes('--sem-abrir')) return;
  if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', address], { windowsHide: true }, () => {});
  else execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [address], () => {});
};
server.on('error', e => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.log('A porta já está em uso, provavelmente pelo próprio painel. Abrindo ' + address);
  openBrowser();
});
server.listen(config.porta, '127.0.0.1', () => {
  console.log(`Painel em ${address}\nFeche esta janela para parar o painel e os avisos.`);
  openBrowser();
  poll();
  setInterval(poll, Math.max(30, Number(config.intervaloSegundos) || 60) * 1000);
});
