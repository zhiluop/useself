/**
 * V.PS Monitor — Surge 面板脚本
 *
 * 并发整合两个数据源:
 *   1. V.PS 官方用户 API: GET https://vps.hosting/api/service/${service_id}/vms/${vmid}
 *      认证优先级: refresh_token（推荐，支持 401 自动换取与轮换持久化） > basic > user + pass
 *   2. 可选本机 servertraffic.py: GET ${url}
 *
 * module argument:
 *   url=http://1.2.3.4:7122           可选，本机 servertraffic.py 地址
 *   service_id=12345                  V.PS 服务 ID
 *   vmid=67890                        V.PS VM ID
 *   refresh_token=<token>             V.PS Refresh Token（推荐）
 *   user=<email>                      V.PS 登录邮箱（配合 pass）
 *   pass=<password>                   V.PS 登录密码（配合 user）
 *   basic=<base64>                    已编码的 Basic 凭据
 *   total_gb=1000                     月流量配额（GB，十进制 SI，0 或留空则仅显示双向总量）
 *   name=V.PS Monitor                 面板标题，默认 V.PS Monitor
 *   icon=bolt.horizontal.icloud.fill  面板图标 (SF Symbol)
 *   show_local=1                      是否显示本机流量对比行，0 则隐藏（仍保留本机 CPU/MEM）
 */

const OFFICIAL_BASE = 'https://vps.hosting/api';
const DEFAULT_NAME = 'V.PS Monitor';
const DEFAULT_ICON = 'bolt.horizontal.icloud.fill';
const REQUEST_TIMEOUT_SECONDS = 12;

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function parseArguments(raw) {
  const args = {};
  String(raw || '')
    .split('&')
    .filter(Boolean)
    .forEach((kv) => {
      const idx = kv.indexOf('=');
      if (idx > 0) {
        const key = safeDecode(kv.slice(0, idx)).trim();
        const val = safeDecode(kv.slice(idx + 1));
        if (key) args[key] = val;
      }
    });
  return args;
}

function utf8Bytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return bytes;
}

function base64Encode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = utf8Bytes(String(str));
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(triplet >> 18) & 0x3f];
    out += alphabet[(triplet >> 12) & 0x3f];
    out += hasB1 ? alphabet[(triplet >> 6) & 0x3f] : '=';
    out += hasB2 ? alphabet[triplet & 0x3f] : '=';
  }
  return out;
}

function formatSI(bytes) {
  const n = Number(bytes);
  if (!isFinite(n) || n < 0) return '0 B';
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(2)} KB`;
  return `${Math.round(n)} B`;
}

function formatDiff(diffBytes) {
  const n = Number(diffBytes);
  if (!isFinite(n)) return '0 B';
  const sign = n >= 0 ? '+' : '-';
  return `${sign}${formatSI(Math.abs(n))}`;
}

function formatUptime(uptime) {
  if (uptime === null || uptime === undefined || uptime === '') return 'N/A';
  const sec = Number(uptime);
  if (!isFinite(sec) || sec < 0) return String(uptime);
  const totalSec = Math.floor(sec);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (days > 0) return `${days}天${hours}时`;
  if (hours > 0) return `${hours}时${mins}分`;
  return `${mins}分`;
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function nowTime(date) {
  const d = date instanceof Date ? date : new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function errMsg(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

function safeJsonParse(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function httpRequest(method, options) {
  return new Promise((resolve, reject) => {
    const req = Object.assign({ timeout: REQUEST_TIMEOUT_SECONDS }, options);
    const callback = (error, response, data) => {
      if (error) {
        reject(new Error(typeof error === 'string' ? error : (error.message || JSON.stringify(error))));
        return;
      }
      const status = response ? (response.status || response.statusCode || 0) : 0;
      resolve({ status, data });
    };
    if (method === 'POST') {
      $httpClient.post(req, callback);
    } else {
      $httpClient.get(req, callback);
    }
  });
}

function readJwtState(storeKey, initRefresh) {
  const raw = typeof $persistentStore !== 'undefined' && $persistentStore.read
    ? $persistentStore.read(storeKey)
    : null;
  const saved = safeJsonParse(raw);
  if (saved && saved.initRefresh === initRefresh) {
    return {
      initRefresh,
      refresh: saved.refresh || initRefresh,
      token: saved.token || ''
    };
  }
  return {
    initRefresh,
    refresh: initRefresh,
    token: ''
  };
}

function writeJwtState(storeKey, state) {
  if (typeof $persistentStore !== 'undefined' && $persistentStore.write) {
    $persistentStore.write(JSON.stringify(state), storeKey);
  }
}

function refreshJwtToken(storeKey, initRefresh, currentRefresh) {
  return httpRequest('POST', {
    url: `${OFFICIAL_BASE}/token`,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ refresh_token: currentRefresh })
  }).then(({ status, data }) => {
    const parsed = safeJsonParse(data);
    if (status < 200 || status >= 300) {
      const detail = parsed && (parsed.message || parsed.error) ? `: ${parsed.message || parsed.error}` : '';
      throw new Error(`刷新 Token HTTP ${status}${detail}`);
    }
    const newToken = parsed && (parsed.token || parsed.access_token || parsed.jwt);
    if (!newToken) {
      throw new Error('Token 响应缺少 token');
    }
    const nextState = {
      initRefresh,
      refresh: (parsed && (parsed.refresh_token || parsed.refresh)) || currentRefresh,
      token: newToken
    };
    writeJwtState(storeKey, nextState);
    return nextState;
  });
}

function requestOfficialVm(vmUrl, authHeader) {
  return httpRequest('GET', {
    url: vmUrl,
    headers: {
      Accept: 'application/json',
      Authorization: authHeader
    }
  });
}

function parseOfficialPayload(status, data) {
  if (status < 200 || status >= 300) {
    const parsed = safeJsonParse(data);
    const detail = parsed && (parsed.message || parsed.error) ? ` (${parsed.message || parsed.error})` : '';
    throw new Error(`HTTP ${status}${detail}`);
  }
  const parsed = safeJsonParse(data);
  const vm = parsed && parsed.vm ? parsed.vm : null;
  if (!vm) {
    throw new Error('响应缺少 vm 字段');
  }
  const bw = vm.bandwidth || {};
  const rx = Number(bw.data_received) || 0;
  const tx = Number(bw.data_sent) || 0;
  return {
    power: vm.power,
    status: vm.status,
    cpu_usage: vm.cpu_usage,
    uptime: vm.uptime,
    rx,
    tx,
    total: rx + tx
  };
}

function fetchOfficial(params) {
  const serviceId = encodeURIComponent(params.service_id);
  const vmid = encodeURIComponent(params.vmid);
  const vmUrl = `${OFFICIAL_BASE}/service/${serviceId}/vms/${vmid}`;

  if (params.refresh_token) {
    const storeKey = `vps_hosting_jwt_${params.service_id}_${params.vmid}`;
    let state = readJwtState(storeKey, params.refresh_token);

    const ensureToken = state.token
      ? Promise.resolve(state)
      : refreshJwtToken(storeKey, params.refresh_token, state.refresh);

    return ensureToken.then((activeState) => {
      state = activeState;
      return requestOfficialVm(vmUrl, `Bearer ${state.token}`).then((res) => {
        if (res.status === 401) {
          return refreshJwtToken(storeKey, params.refresh_token, state.refresh).then((rotated) =>
            requestOfficialVm(vmUrl, `Bearer ${rotated.token}`)
          );
        }
        return res;
      });
    }).then(({ status, data }) => parseOfficialPayload(status, data));
  }

  let basicHeader = '';
  if (params.basic) {
    basicHeader = `Basic ${params.basic}`;
  } else if (params.user && params.pass !== undefined && params.pass !== '') {
    basicHeader = `Basic ${base64Encode(`${params.user}:${params.pass}`)}`;
  } else {
    return Promise.reject(new Error('缺少认证参数'));
  }

  return requestOfficialVm(vmUrl, basicHeader).then(({ status, data }) =>
    parseOfficialPayload(status, data)
  );
}

function normalizeLocalUrl(raw) {
  let url = String(raw || '').trim().replace(/\/+$/, '');
  if (!url) return '';
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(url)) {
    url = `http://${url}`;
  }
  return url;
}

function fetchLocal(params) {
  const url = normalizeLocalUrl(params.url);
  if (!url) return Promise.resolve(null);

  return httpRequest('GET', {
    url,
    headers: { Accept: 'application/json' }
  }).then(({ status, data }) => {
    if (status < 200 || status >= 300) {
      throw new Error(`HTTP ${status}`);
    }
    const parsed = safeJsonParse(data);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('无效 JSON');
    }
    const rx = Number(parsed.bytes_recv) || 0;
    const tx = Number(parsed.bytes_sent) || 0;
    const total = parsed.bytes_total !== undefined && parsed.bytes_total !== null
      ? Number(parsed.bytes_total) || 0
      : rx + tx;
    return {
      cpu_usage: parsed.cpu_usage,
      mem_usage: parsed.mem_usage,
      rx,
      tx,
      total,
      uptime: parsed.uptime,
      last_time: parsed.last_time
    };
  });
}

function isOffline(off) {
  if (!off) return false;
  if (off.power === false || off.power === 0) return true;
  const power = String(off.power || '').toLowerCase();
  const status = String(off.status || '').toLowerCase();
  if (power === 'off' || power === 'stopped' || power === 'halted' || power === 'false') {
    return true;
  }
  if (status === 'stopped' || status === 'offline' || status === 'suspended') {
    return true;
  }
  return false;
}

function formatPct(value) {
  const n = Number(value);
  return isFinite(n) ? `${n.toFixed(1)}%` : 'N/A';
}

function buildPanel(params, offRes, locRes, now) {
  const title = params.name || DEFAULT_NAME;
  const icon = params.icon || DEFAULT_ICON;
  const showLocal = params.show_local !== '0';
  const totalGb = Number(params.total_gb);
  const hasQuota = isFinite(totalGb) && totalGb > 0;

  const off = offRes && offRes.ok ? offRes.data : null;
  const offErr = offRes && !offRes.ok ? offRes.error : null;
  const loc = locRes && locRes.ok ? locRes.data : null;
  const locErr = locRes && !locRes.ok ? locRes.error : null;

  // Line 1: CPU & MEM
  let cpuStr = 'N/A';
  if (loc && loc.cpu_usage !== undefined && loc.cpu_usage !== null && isFinite(Number(loc.cpu_usage))) {
    cpuStr = formatPct(loc.cpu_usage);
  } else if (off && off.cpu_usage !== undefined && off.cpu_usage !== null && isFinite(Number(off.cpu_usage))) {
    cpuStr = formatPct(Number(off.cpu_usage) * 100);
  }
  const memStr = loc && loc.mem_usage !== undefined && loc.mem_usage !== null && isFinite(Number(loc.mem_usage))
    ? formatPct(loc.mem_usage)
    : 'N/A';

  const lines = [`CPU: ${cpuStr}  |  MEM: ${memStr}`];

  // Line 2 & Line 3: Official traffic
  let trafficPct = 0;
  if (off) {
    if (hasQuota) {
      const limitBytes = totalGb * 1e9;
      trafficPct = (off.total / limitBytes) * 100;
      lines.push(`官方: ${formatSI(off.total)} / ${formatSI(limitBytes)} (${trafficPct.toFixed(1)}%)`);
    } else {
      lines.push(`官方: ${formatSI(off.total)}（双向计费）`);
    }
    lines.push(`入站: ${formatSI(off.rx)}  |  出站: ${formatSI(off.tx)}`);
  } else if (offErr) {
    lines.push(`官方: 获取失败 (${offErr})`);
  }

  // Line 4: Local traffic comparison
  if (showLocal && params.url) {
    if (off && loc) {
      lines.push(`本机: ${formatSI(loc.total)} (Δ ${formatDiff(off.total - loc.total)})`);
    } else if (loc) {
      lines.push(`本机: ${formatSI(loc.total)} (↓${formatSI(loc.rx)} ↑${formatSI(loc.tx)})`);
    } else if (locErr) {
      lines.push(`本机: 连接失败 (${locErr})`);
    }
  }

  if (!off && loc && hasQuota) {
    trafficPct = (loc.total / (totalGb * 1e9)) * 100;
  }

  // Line 5: Uptime & refresh timestamp
  const offline = isOffline(off);
  const rawUptime = off && off.uptime !== undefined && off.uptime !== null
    ? off.uptime
    : (loc && loc.uptime !== undefined && loc.uptime !== null ? loc.uptime : null);
  const uptimeStr = offline && (!rawUptime || Number(rawUptime) === 0)
    ? '已关机'
    : `${formatUptime(rawUptime)}${offline ? ' (离线)' : ''}`;
  lines.push(`在线: ${uptimeStr}  |  ${nowTime(now)}`);

  // Color logic
  const memPct = loc && isFinite(Number(loc.mem_usage)) ? Number(loc.mem_usage) : 0;
  const allFailed = !off && !loc;
  let iconColor = '#06D6A0';
  if (offline || allFailed || memPct >= 70 || trafficPct >= 90) {
    iconColor = '#EF476F';
  } else if (memPct >= 30 || trafficPct >= 75) {
    iconColor = '#FFD166';
  }

  return {
    title,
    content: lines.join('\n'),
    icon,
    'icon-color': iconColor
  };
}

function main() {
  const params = parseArguments(typeof $argument !== 'undefined' ? $argument : '');
  const hasOfficialConfig = Boolean(params.service_id && params.vmid);
  const hasLocalConfig = Boolean(normalizeLocalUrl(params.url));

  if (!hasOfficialConfig && !hasLocalConfig) {
    $done({
      title: params.name || DEFAULT_NAME,
      content: '配置不完整：请提供 service_id + vmid 或本机 url',
      icon: params.icon || DEFAULT_ICON,
      'icon-color': '#EF476F'
    });
    return;
  }

  const officialTask = hasOfficialConfig
    ? fetchOfficial(params).then(
        (data) => ({ ok: true, data }),
        (err) => ({ ok: false, error: errMsg(err) })
      )
    : Promise.resolve(null);

  const localTask = hasLocalConfig
    ? fetchLocal(params).then(
        (data) => ({ ok: true, data }),
        (err) => ({ ok: false, error: errMsg(err) })
      )
    : Promise.resolve(null);

  Promise.all([officialTask, localTask]).then(([offRes, locRes]) => {
    $done(buildPanel(params, offRes, locRes, new Date()));
  });
}

if (typeof $httpClient !== 'undefined' && typeof $done !== 'undefined') {
  main();
}
