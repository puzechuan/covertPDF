import { PDFDocument } from 'pdf-lib';
import SCHEMA_SQL from '../init_covertpdf_db.sql';

// Workers 单请求体上限 100MB、内存 128MB，这里留出解析与合并时的余量。
const MAX_FILES = 30;
const MAX_SINGLE_BYTES = 40 * 1024 * 1024;
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;

const COOKIE_NAME = 'pdf_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const CODE_SECONDS = 5 * 60;

// 无需登录即可访问的静态页面与图标（登录、初始化、图标）
const PUBLIC_STATIC_PATHS = new Set([
  '/login',
  '/login.html',
  '/init',
  '/init.html',
  '/favicon.ico',
  '/favicon.svg',
]);

function isHtmlPagePath(pathname) {
  if (pathname === '/' || pathname === '') return true;
  if (/\.html?$/i.test(pathname)) return true;
  // 无扩展名的路径按页面处理（Cloudflare assets 会把 /word-to-pdf 映射到 word-to-pdf.html）
  return !/\.[^/]+$/.test(pathname);
}

// 受登录保护的静态资源统一走这里转发给 ASSETS，并加上私有缓存头，避免被共享缓存绕过鉴权复用
async function serveProtectedAsset(request, env, pathname) {
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  // 第三方库体积较大，允许登录用户的浏览器缓存；页面与模板文件不缓存
  const longCache = pathname.startsWith('/vendor/') || pathname.startsWith('/favicon');
  headers.set('Cache-Control', longCache ? 'private, max-age=86400' : 'private, no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// 首次请求时自动建表，同一 isolate 内只执行一次。
// 注意：这里只用一个布尔标记，不能缓存 Promise —— 缓存的 Promise 一旦被后续请求 await，
// 就会触发 "This promise was created by a request that has since ended" 错误
// （handle_cross_request_promise_resolution 兼容性标志下，跨请求的落定会被丢弃）。
// 所有 DDL 都是 IF NOT EXISTS / INSERT OR IGNORE，并发重复执行是安全的。
let schemaReady = false;

function schemaStatements() {
  return SCHEMA_SQL
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((sql) => sql.trim())
    .filter(Boolean);
}

async function ensureSchema(env) {
  if (schemaReady) return;
  for (const sql of schemaStatements()) {
    try {
      await env.DB.prepare(sql).run();
    } catch (error) {
      // 并发初始化时另一条请求可能刚建好同名对象，忽略这类竞态。
      if (!/already exists/i.test(String(error?.message || error))) throw error;
    }
  }
  schemaReady = true;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function hasPdfHeader(file) {
  const head = await file.slice(0, 5).arrayBuffer();
  return new TextDecoder().decode(head) === '%PDF-';
}

// ---------- 用户系统辅助函数 ----------

function isValidUsername(username) {
  return typeof username === 'string' && /^[A-Za-z0-9_]{3,32}$/.test(username.trim());
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function sessionToken(request) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(new RegExp('(?:^|;\\s*)' + COOKIE_NAME + '=([^;]+)'));
  return match ? decodeURIComponent(match[1]) : null;
}

function sessionCookie(token, request, maxAge = SESSION_SECONDS) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function currentUser(request, env) {
  const token = sessionToken(request);
  if (!token) return null;
  const now = Math.floor(Date.now() / 1000);
  return (
    (await env.DB.prepare(
      'SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?'
    )
      .bind(token, now)
      .first()) || null
  );
}

async function requireAdmin(request, env) {
  const user = await currentUser(request, env);
  if (!user) return { error: json({ error: '请先登录。' }, 401) };
  if (user.role !== 'admin') return { error: json({ error: '需要管理员权限。' }, 403) };
  return { user };
}

async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

async function setSetting(env, key, value) {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value))
    .run();
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 },
    key,
    256
  );
  return `pbkdf2$100000$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!iterations) return false;
  const salt = base64ToBytes(parts[2]);
  const expected = base64ToBytes(parts[3]);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256)
  );
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function safeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left || !right || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

const CAPTCHA_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomInt(max) {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return values[0] % max;
}

function generateCaptchaCode() {
  let code = '';
  for (let i = 0; i < 5; i++) code += CAPTCHA_CHARS[randomInt(CAPTCHA_CHARS.length)];
  return code;
}

function captchaSvg(code) {
  const width = 150;
  const height = 48;
  const parts = [`<rect width="100%" height="100%" fill="#f8fafc"/>`];
  for (let i = 0; i < code.length; i++) {
    const x = 14 + i * 27;
    const y = 33 + randomInt(7) - 3;
    const rotate = randomInt(40) - 20;
    const hue = randomInt(360);
    parts.push(
      `<text x="${x}" y="${y}" transform="rotate(${rotate} ${x} ${y})" font-family="Arial, sans-serif" font-size="26" font-weight="bold" fill="hsl(${hue}, 65%, 35%)">${code[i]}</text>`
    );
  }
  for (let i = 0; i < 4; i++) {
    const x1 = randomInt(width), y1 = randomInt(height);
    const x2 = randomInt(width), y2 = randomInt(height);
    parts.push(
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="hsl(${randomInt(360)}, 50%, 60%)" stroke-width="1" opacity="0.6"/>`
    );
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join('')}</svg>`;
}

async function consumeCaptcha(env, token, code) {
  if (!token || !code) return false;
  const now = Math.floor(Date.now() / 1000);
  const answer = String(code).trim().toUpperCase();
  const row = await env.DB.prepare(
    'SELECT id FROM captchas WHERE token = ? AND code = ? AND used = 0 AND expires_at > ? LIMIT 1'
  )
    .bind(String(token), answer, now)
    .first();
  if (!row) return false;
  await env.DB.prepare('UPDATE captchas SET used = 1 WHERE id = ?').bind(row.id).run();
  return true;
}

async function createSession(env, request, userId) {
  const token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  await env.DB.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(token, userId, expires)
    .run();
  return sessionCookie(token, request);
}

// ---------- 用户系统路由 ----------

async function handleCaptcha(request, env) {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare('DELETE FROM captchas WHERE expires_at < ?').bind(now - 60).run();
  const code = generateCaptchaCode();
  const token = crypto.randomUUID().replace(/-/g, '');
  await env.DB.prepare('INSERT INTO captchas (token, code, expires_at) VALUES (?, ?, ?)')
    .bind(token, code, now + CODE_SECONDS)
    .run();
  return json({ token, svg: captchaSvg(code) });
}

async function handleInitAdmin(request, env) {
  const body = await readBody(request);
  const username = body && typeof body.username === 'string' ? body.username.trim() : '';
  const password = body && typeof body.password === 'string' ? body.password : '';
  const adminKey = body && typeof body.adminKey === 'string' ? body.adminKey : '';

  if (!isValidUsername(username)) {
    return json({ error: '管理员账号需为 3-32 位字母、数字或下划线。' }, 400);
  }
  if (password.length < 6 || password.length > 128) {
    return json({ error: '密码长度需为 6-128 位。' }, 400);
  }
  if ((await getSetting(env, 'initialized')) === '1') {
    return json({ error: '管理员已初始化，无需重复操作。' }, 403);
  }
  if (!env.ADMIN_REGISTER_KEY_HASH) {
    return json({ error: '未配置管理员注册验证密钥。' }, 500);
  }
  if (!safeEqual(await sha256Hex(adminKey), env.ADMIN_REGISTER_KEY_HASH)) {
    return json({ error: '管理员注册验证密钥错误。' }, 403);
  }
  if (await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()) {
    return json({ error: '该用户名已被使用。' }, 400);
  }

  const hash = await hashPassword(password);
  const result = await env.DB.prepare(
    'INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)'
  )
    .bind(username, hash, 'admin')
    .run();
  const userId = result.meta && result.meta.last_row_id;
  if (!userId) return json({ error: '创建管理员失败。' }, 500);
  await setSetting(env, 'initialized', '1');

  const cookie = await createSession(env, request, userId);
  return json({ ok: true, user: { id: userId, username, role: 'admin' } }, 200, { 'Set-Cookie': cookie });
}

async function handleRegister(request, env) {
  const body = await readBody(request);
  const username = body && typeof body.username === 'string' ? body.username.trim() : '';
  const password = body && typeof body.password === 'string' ? body.password : '';

  if (!isValidUsername(username)) {
    return json({ error: '用户名需为 3-32 位字母、数字或下划线。' }, 400);
  }
  if (password.length < 6 || password.length > 128) {
    return json({ error: '密码长度需为 6-128 位。' }, 400);
  }
  if ((await getSetting(env, 'registration_enabled')) === '0') {
    return json({ error: '当前已关闭用户注册。' }, 403);
  }
  if (!(await consumeCaptcha(env, body.captchaToken, body.captchaCode))) {
    return json({ error: '图片验证码错误或已过期。' }, 400);
  }
  if (await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()) {
    return json({ error: '该用户名已被注册。' }, 400);
  }

  const hash = await hashPassword(password);
  const result = await env.DB.prepare(
    'INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)'
  )
    .bind(username, hash, 'user')
    .run();
  const userId = result.meta && result.meta.last_row_id;
  if (!userId) return json({ error: '创建用户失败。' }, 500);

  const cookie = await createSession(env, request, userId);
  return json({ ok: true, user: { id: userId, username, role: 'user' } }, 200, { 'Set-Cookie': cookie });
}

async function handleLogin(request, env) {
  const body = await readBody(request);
  const username = body && typeof body.username === 'string' ? body.username.trim() : '';
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (!username || !password) return json({ error: '请输入用户名和密码。' }, 400);

  const user = await env.DB.prepare(
    'SELECT id, username, password_hash, role FROM users WHERE username = ?'
  )
    .bind(username)
    .first();
  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) {
    return json({ error: '用户名或密码错误。' }, 400);
  }

  const cookie = await createSession(env, request, user.id);
  delete user.password_hash;
  return json({ ok: true, user }, 200, { 'Set-Cookie': cookie });
}

async function handleChangePassword(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: '请先登录。' }, 401);

  const body = await readBody(request);
  const currentPassword = body && typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = body && typeof body.newPassword === 'string' ? body.newPassword : '';
  if (!currentPassword || !newPassword) return json({ error: '请填写当前密码和新密码。' }, 400);
  if (newPassword.length < 6 || newPassword.length > 128) {
    return json({ error: '新密码长度需为 6-128 位。' }, 400);
  }

  const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first();
  if (!row || !row.password_hash || !(await verifyPassword(currentPassword, row.password_hash))) {
    return json({ error: '当前密码错误。' }, 400);
  }

  const hash = await hashPassword(newPassword);
  await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, user.id).run();

  const token = sessionToken(request);
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').bind(user.id, token).run();
  }
  return json({ ok: true });
}

async function handleLogout(request, env) {
  const token = sessionToken(request);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', request, 0) });
}

async function handleAdminUsers(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.error) return auth.error;
  const result = await env.DB.prepare('SELECT id, username, role, created_at FROM users ORDER BY id').all();
  return json({ users: result.results || [] });
}

async function handleAdminRegistration(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.error) return auth.error;
  const body = await readBody(request);
  if (!body || typeof body.enabled !== 'boolean') return json({ error: '参数错误。' }, 400);
  await setSetting(env, 'registration_enabled', body.enabled ? '1' : '0');
  return json({ ok: true, registrationEnabled: body.enabled });
}

// ---------- PDF 合并 ----------

async function handleMerge(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: '请求格式错误，请使用 multipart/form-data 上传文件。' }, 400);
  }

  const files = form
    .getAll('files')
    .filter((entry) => entry && typeof entry.arrayBuffer === 'function' && entry.size > 0);

  if (files.length === 0) {
    return json({ error: '没有收到任何文件，请使用字段名 files 上传 PDF。' }, 400);
  }
  if (files.length > MAX_FILES) {
    return json({ error: `一次最多合并 ${MAX_FILES} 个 PDF 文件。` }, 400);
  }

  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.size;
    if (file.size > MAX_SINGLE_BYTES) {
      return json({ error: `「${file.name}」超过单文件 ${formatBytes(MAX_SINGLE_BYTES)} 的限制。` }, 400);
    }
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    return json({ error: `文件总大小 ${formatBytes(totalBytes)} 超过 ${formatBytes(MAX_TOTAL_BYTES)} 的限制。` }, 400);
  }

  const merged = await PDFDocument.create();
  let pageCount = 0;

  for (const file of files) {
    if (!(await hasPdfHeader(file))) {
      return json({ error: `「${file.name}」不是有效的 PDF 文件（文件头不是 %PDF-）。` }, 400);
    }

    let source;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      source = await PDFDocument.load(bytes);
    } catch (error) {
      const message = String(error?.message || error);
      if (/encrypt/i.test(message)) {
        return json({ error: `「${file.name}」是加密 PDF，暂不支持合并，请先解密。` }, 400);
      }
      return json({ error: `「${file.name}」解析失败：${message}` }, 400);
    }

    const indices = source.getPageIndices();
    const pages = await merged.copyPages(source, indices);
    for (const page of pages) merged.addPage(page);
    pageCount += indices.length;
  }

  let output;
  try {
    output = await merged.save({ useObjectStreams: true });
  } catch (error) {
    return json({ error: `生成合并文件失败：${String(error?.message || error)}` }, 500);
  }

  const filename = `merged-${timestamp()}.pdf`;
  return new Response(output, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(output.byteLength),
      'Cache-Control': 'no-store',
      'X-Merged-Pages': String(pageCount),
      ...CORS_HEADERS,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/merge') {
      if (!env.DB) return json({ error: '数据库未配置。' }, 500);
      try {
        await ensureSchema(env);
      } catch (error) {
        return json({ error: `数据库初始化失败：${String(error?.message || error)}` }, 500);
      }
      if (!(await currentUser(request, env))) {
        return json({ error: '请先登录后再使用合并功能。' }, 401);
      }
      if (request.method !== 'POST') return json({ error: 'Method Not Allowed，请使用 POST。' }, 405);
      try {
        return await handleMerge(request);
      } catch (error) {
        return json({ error: `服务器内部错误：${String(error?.message || error)}` }, 500);
      }
    }

    if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/admin/')) {
      if (!env.DB) return json({ error: '数据库未配置。' }, 500);
      try {
        await ensureSchema(env);
        if (url.pathname === '/auth/captcha' && request.method === 'GET') return await handleCaptcha(request, env);
        if (url.pathname === '/auth/init' && request.method === 'POST') return await handleInitAdmin(request, env);
        if (url.pathname === '/auth/register' && request.method === 'POST') return await handleRegister(request, env);
        if (url.pathname === '/auth/login' && request.method === 'POST') return await handleLogin(request, env);
        if (url.pathname === '/auth/change-password' && request.method === 'POST') return await handleChangePassword(request, env);
        if (url.pathname === '/auth/logout' && request.method === 'POST') return await handleLogout(request, env);
        if (url.pathname === '/auth/me' && request.method === 'GET') {
          return json({ user: await currentUser(request, env) });
        }
        if (url.pathname === '/auth/settings' && request.method === 'GET') {
          return json({
            registrationEnabled: (await getSetting(env, 'registration_enabled')) !== '0',
            initialized: (await getSetting(env, 'initialized')) === '1',
          });
        }
        if (url.pathname === '/admin/users' && request.method === 'GET') return await handleAdminUsers(request, env);
        if (url.pathname === '/admin/registration' && request.method === 'POST') return await handleAdminRegistration(request, env);
        return json({ error: 'Not Found' }, 404);
      } catch (error) {
        return json({ error: `服务器内部错误：${String(error?.message || error)}` }, 500);
      }
    }

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'covert-pdf', db: !!env.DB });
    }

    // ---------- 静态资源：默认要求登录，防止未登录直接下载模板/第三方库盗刷流量 ----------
    if (!env.ASSETS) return json({ error: 'Not Found' }, 404);
    const assetPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    if (PUBLIC_STATIC_PATHS.has(assetPath)) {
      return serveProtectedAsset(request, env, assetPath);
    }
    if (!env.DB) return json({ error: '数据库未配置。' }, 500);
    try {
      await ensureSchema(env);
    } catch (error) {
      return json({ error: `数据库初始化失败：${String(error?.message || error)}` }, 500);
    }
    const user = await currentUser(request, env);
    if (!user) {
      if ((request.method === 'GET' || request.method === 'HEAD') && isHtmlPagePath(assetPath)) {
        return new Response(null, {
          status: 302,
          headers: { Location: '/login', 'Cache-Control': 'no-store' },
        });
      }
      return new Response('请先登录后访问。', {
        status: 401,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if ((assetPath === '/admin' || assetPath === '/admin.html') && user.role !== 'admin') {
      return new Response('需要管理员权限。', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return serveProtectedAsset(request, env, assetPath);
  },
};
