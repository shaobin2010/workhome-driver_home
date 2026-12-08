'use strict';

// Minimal MCP (stdio) server that drives the native OpenSSH client.
// It reuses ~/.ssh/config, the user's SSH keys and known_hosts.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const HOST = (process.env.PI_SSH_HOST || '').trim();
const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 300;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function resolveSshBinary() {
  if (process.env.PI_SSH_BIN) return process.env.PI_SSH_BIN;
  const candidates = [
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    '/usr/bin/ssh',
    '/usr/local/bin/ssh',
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch (_) { /* ignore */ }
  }
  return 'ssh';
}
const SSH_BIN = resolveSshBinary();

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function textResult(text, isError = false) {
  const result = { content: [{ type: 'text', text: String(text) }] };
  if (isError) result.isError = true;
  return result;
}

function runSshUnqueued(remoteCommand, { timeoutMs = DEFAULT_TIMEOUT_S * 1000, stdinData = null } = {}) {
  return new Promise((resolve) => {
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'LogLevel=ERROR',
      '-o', 'ServerAliveInterval=15',
      HOST,
      remoteCommand,
    ];

    let child;
    try {
      child = spawn(SSH_BIN, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: String(err && err.message || err), code: -1, timedOut: false });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, stdout, stderr, code, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (_) { /* ignore */ }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      if (Buffer.byteLength(stdout, 'utf8') > MAX_FILE_BYTES * 2) {
        child.kill();
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      stderr += String(err && err.message || err);
      finish(-1);
    });
    child.on('close', (code) => finish(code));

    if (stdinData !== null) {
      child.stdin.write(stdinData);
    }
    child.stdin.end();
  });
}

// mDNS (.local) 在 Windows 上对并发解析不稳定，串行执行 SSH；解析失败时重试一次。
let sshQueue = Promise.resolve();
function runSsh(remoteCommand, options) {
  const job = sshQueue.then(async () => {
    let res = await runSshUnqueued(remoteCommand, options);
    if (!res.ok && /Could not resolve hostname/i.test(res.stderr)) {
      await new Promise((r) => setTimeout(r, 800));
      res = await runSshUnqueued(remoteCommand, options);
    }
    return res;
  });
  sshQueue = job.then(() => {}, () => {});
  return job;
}

function formatOutput(res, label) {
  let text = '';
  if (res.timedOut) text += '[TIMEOUT] 命令超时，已终止。\n';
  if (res.stderr && res.stderr.trim()) text += '[stderr]\n' + res.stderr.trimEnd() + '\n';
  if (res.stdout) text += res.stdout.replace(/\n$/, '');
  if (!text.trim()) text = res.ok ? (label || '(无输出)') : (label || '(执行失败)');
  if (!res.ok && !res.timedOut) text += `\n[exit code: ${res.code}]`;
  return textResult(text, !res.ok);
}

const TOOLS = [
  {
    name: 'ssh_exec',
    description: `在远程主机 (${HOST}) 上执行非交互式 shell 命令，返回 stdout/stderr/退出码。不要执行需要交互输入的命令（vim、apt upgrade 不带 -y、passwd 等）。`,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的远程 shell 命令' },
        timeout: { type: 'number', description: `超时秒数，默认 ${DEFAULT_TIMEOUT_S}，最大 ${MAX_TIMEOUT_S}` },
      },
      required: ['command'],
    },
  },
  {
    name: 'ssh_read_file',
    description: `读取远程主机 (${HOST}) 上的文本文件；二进制文件会以 base64 返回。`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '远程文件的绝对路径' },
        max_bytes: { type: 'number', description: '最大读取字节数，默认 65536' },
      },
      required: ['path'],
    },
  },
  {
    name: 'ssh_write_file',
    description: `写入文本到远程主机 (${HOST}) 上的文件（通过 base64 传输，避免转义问题）。会覆盖原文件。`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '远程文件的绝对路径' },
        content: { type: 'string', description: '要写入的文本内容' },
        create_dirs: { type: 'boolean', description: '父目录不存在时是否自动创建，默认 false' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'ssh_list_dir',
    description: `列出远程主机 (${HOST}) 上某个目录的内容（等价于 ls -lah）。`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径；不传则列出当前目录（SSH 下即远程用户的 home）' },
      },
    },
  },
  {
    name: 'ssh_system_info',
    description: `一次性获取远程主机 (${HOST}) 的主机名、系统版本、内核、运行时间、内存、磁盘和 CPU 温度。`,
    inputSchema: { type: 'object', properties: {} },
  },
];

const HOST_HINT = '未设置 PI_SSH_HOST，无法连接远程主机。请在 MCP 配置的 env（opencode 为 environment）中设置 PI_SSH_HOST，值为 ~/.ssh/config 里的别名或 user@host，然后重启会话。';

async function callTool(name, args) {
  const a = args || {};
  if (!HOST) return textResult(HOST_HINT, true);
  switch (name) {
    case 'ssh_exec': {
      if (!a.command || typeof a.command !== 'string') return textResult('缺少 command 参数', true);
      const seconds = Math.min(MAX_TIMEOUT_S, Math.max(1, Number(a.timeout) || DEFAULT_TIMEOUT_S));
      const res = await runSsh(a.command, { timeoutMs: seconds * 1000 });
      return formatOutput(res);
    }
    case 'ssh_read_file': {
      if (!a.path) return textResult('缺少 path 参数', true);
      const maxBytes = Math.min(MAX_FILE_BYTES, Math.max(1, Number(a.max_bytes) || 65536));
      const res = await runSsh(`base64 -w0 -- ${shQuote(a.path)}`);
      if (!res.ok) return formatOutput(res);
      const b64 = res.stdout.replace(/\s+/g, '');
      let buf;
      try { buf = Buffer.from(b64, 'base64'); } catch (_) { return textResult('无法解码远程文件内容', true); }
      if (buf.length > maxBytes) return textResult(`文件过大 (${buf.length} bytes > ${maxBytes} bytes)，请增大 max_bytes`, true);
      const str = buf.toString('utf8');
      if (str.includes('\uFFFD')) {
        return textResult(`[二进制文件，${buf.length} bytes，base64]\n${b64}`);
      }
      return textResult(str);
    }
    case 'ssh_write_file': {
      if (!a.path || typeof a.content !== 'string') return textResult('缺少 path 或 content 参数', true);
      const dir = path.posix.dirname(a.path);
      const prefix = a.create_dirs && dir !== '.' && dir !== '/' ? `mkdir -p -- ${shQuote(dir)} && ` : '';
      const cmd = `${prefix}base64 -d > ${shQuote(a.path)} && printf 'OK'`;
      const b64 = Buffer.from(a.content, 'utf8').toString('base64');
      const res = await runSsh(cmd, { stdinData: b64 });
      return res.ok ? textResult(`已写入 ${a.path}`) : formatOutput(res);
    }
    case 'ssh_list_dir': {
      const target = a.path && typeof a.path === 'string' ? a.path : '.';
      const res = await runSsh(`ls -lah -- ${shQuote(target)}`);
      return formatOutput(res);
    }
    case 'ssh_system_info': {
      const cmd = [
        "echo '== HOST =='; hostname",
        "echo '== OS =='; grep -E '^(PRETTY_NAME|VERSION)=' /etc/os-release || true",
        "echo '== KERNEL =='; uname -a",
        "echo '== UPTIME =='; uptime",
        "echo '== MEMORY =='; free -h",
        "echo '== DISK =='; df -h /",
        "echo '== TEMP =='; (vcgencmd measure_temp 2>/dev/null || cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo n/a)",
      ].join('; ');
      const res = await runSsh(cmd, { timeoutMs: 20000 });
      return formatOutput(res);
    }
    default:
      return textResult(`未知工具: ${name}`, true);
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function handleMessage(msg) {
  if (!msg || msg.id === undefined) return; // notifications need no reply
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ssh-pi', version: '1.0.0' },
        },
      });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const name = params && params.name;
      const args = params && params.arguments;
      Promise.resolve(callTool(name, args))
        .then((result) => send({ jsonrpc: '2.0', id, result }))
        .catch((err) => send({ jsonrpc: '2.0', id, result: textResult(String(err && err.message || err), true) }));
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err && err.message || err) } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) parsed.forEach(handleMessage);
      else handleMessage(parsed);
    } catch (err) {
      process.stderr.write(`[ssh-pi] invalid JSON: ${err.message}\n`);
    }
  }
});
// stdin 关闭后让事件循环自然排空（等待进行中的 SSH 调用结束），不要强制 exit。
