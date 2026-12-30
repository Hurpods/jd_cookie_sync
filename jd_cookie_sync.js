/**
 * JD Cookie Sync to Qinglong
 * 自动抓取京东 Cookie 并同步到青龙面板（仅支持 Stash）
 */

const $ = createStashEnv('JD Cookie Sync');

/**
 * 输出一行处理结果。
 *
 * 只有产生实际结果的请求才打印：Cookie 未变化、抢锁失败的请求保持静默，
 * 避免京东 App 启动时几十个并发请求把日志刷满。
 */
function logResult(message) {
    console.log(`-> ${message}`);
}

// ============= 常量定义 =============

const CONFIG_KEYS = {
    URL: 'ql_url',
    CLIENT_ID: 'ql_client_id',
    CLIENT_SECRET: 'ql_client_secret',
    STRIP_APP_OPEN: 'jd_strip_app_open'
};

// 京东 App 有两种 User-Agent 前缀：
//   JD4iPhone —— 原生网络栈（老形态 JD4iPhone/167783 (iPhone;...)，新形态 JD4iPhone/16.0.0 CFNetwork/...）
//   jdapp;    —— App 内 H5 / pro.m.jd.com 网页容器，2026-09 抓包里大量出现
const JD_APP_UA_RE = /^(?:JD4iPhone|jdapp;)/i;

// 京东 2026-09 起给 pt_key 加了 app_open 渠道前缀（app_openAAJqskN7...）
const APP_OPEN_PREFIX = 'app_open';

const QINGLONG_TIMEOUT_SECONDS = 30;      // 单次青龙请求超时：Stash $httpClient 的 timeout 选项，单位秒
const REQUEST_TIMEOUT_GRACE_SECONDS = 5;   // JS 侧兜底计时器相对 Stash 超时的宽限，防止回调丢失
const SYNC_LOCK_TTL = 180000;              // 同步锁自动过期时间，需大于覆写里的脚本 timeout（120 秒）
const SYNC_SETTLE_MS = 1500;               // 京东启动瞬间会连发 startup 请求并轮换 pt_key，等它们稳定后再同步

// ============= 配置管理 =============

/**
 * 读取 Stash 覆写参数
 *
 * 覆写通过 http.script[].argument 注入 `$argument`（JSON 字符串）。
 * 解析失败时返回 null，回落到持久化存储。
 */
function readArgumentConfig() {
    if (typeof $argument === 'undefined' || !$argument) {
        return null;
    }

    try {
        const parsed = typeof $argument === 'string' ? JSON.parse($argument) : $argument;
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
        // 不打印 $argument 内容——其中包含 client_secret
        return null;
    }
}

/**
 * 把覆写参数镜像到持久化存储：$argument 缺失或解析失败时回落到这份镜像
 */
function persistArgumentConfig(config) {
    const entries = [
        [CONFIG_KEYS.URL, config.qlUrl],
        [CONFIG_KEYS.CLIENT_ID, config.clientId],
        [CONFIG_KEYS.CLIENT_SECRET, config.clientSecret],
        [CONFIG_KEYS.STRIP_APP_OPEN, config.stripAppOpen ? 'true' : 'false']
    ];

    for (const [key, value] of entries) {
        if (value && $.getval(key) !== value) {
            $.setval(value, key);
        }
    }
}

/**
 * 读取配置：Stash 覆写参数优先，未提供时回落到持久化存储
 */
function getConfig() {
    const arg = readArgumentConfig();
    const pick = (argValue, key) => {
        if (argValue !== undefined && argValue !== null && argValue !== '') {
            return String(argValue);
        }
        const stored = $.getval(key);
        return stored === undefined || stored === null ? '' : String(stored);
    };

    const config = {
        qlUrl: pick(arg?.qlUrl, CONFIG_KEYS.URL).replace(/\/+$/, ''),
        clientId: pick(arg?.clientId, CONFIG_KEYS.CLIENT_ID),
        clientSecret: pick(arg?.clientSecret, CONFIG_KEYS.CLIENT_SECRET),
        stripAppOpen: pick(arg?.stripAppOpen, CONFIG_KEYS.STRIP_APP_OPEN) === 'true'
    };

    if (arg) {
        persistArgumentConfig(config);
    }

    return config;
}

/**
 * 检查配置是否完整
 */
function validateConfig(config) {
    if (!config.qlUrl || !config.clientId || !config.clientSecret) {
        return {
            valid: false,
            message: '⚠️ 配置不完整\n\n请在覆写参数中填写：\n- ql_url: 青龙面板地址\n- ql_client_id: Client ID\n- ql_client_secret: Client Secret'
        };
    }

    if (!config.qlUrl.startsWith('http://') && !config.qlUrl.startsWith('https://')) {
        return {
            valid: false,
            message: '⚠️ 青龙面板地址格式错误\n\n需要以 http:// 或 https:// 开头'
        };
    }

    // 移除 URL 末尾的斜杠
    if (config.qlUrl.endsWith('/')) {
        config.qlUrl = config.qlUrl.slice(0, -1);
    }

    return { valid: true };
}

// ============= Cookie 提取与验证 =============

/**
 * 从请求头提取并验证 Cookie
 *
 * 失败原因仍保留在 message 里，但主流程不再打印：京东 App 的请求里大量不带
 * pt_key / pt_pin，静默放过即可。
 */
function extractCookie(headers, config) {
    const stripAppOpen = !!(config && config.stripAppOpen);
    const cookieHeader = headers['Cookie'] || headers['cookie'];

    if (!cookieHeader) {
        return { valid: false, message: 'Cookie header not found' };
    }

    const ptKeyMatch = cookieHeader.match(/pt_key=([^;]+)/);
    const ptPinMatch = cookieHeader.match(/pt_pin=([^;]+)/);

    if (!ptKeyMatch || !ptPinMatch) {
        return { valid: false, message: 'pt_key or pt_pin not found' };
    }

    let ptKey = ptKeyMatch[1];
    const ptPin = decodeURIComponent(ptPinMatch[1]);

    if (!ptKey || !ptPin || ptKey.length < 10) {
        return { valid: false, message: 'Invalid cookie format' };
    }

    if (ptKey.startsWith('fake_') || ptPin.toLowerCase() === 'guest') {
        return { valid: false, message: 'Guest cookie detected' };
    }

    // 默认保留抓到的原值——那是京东服务器刚刚接受过的完整凭证。
    // 老签到脚本若只认 AAJ 开头的经典格式，置 strip_app_open 开关去掉前缀。
    if (ptKey.startsWith(APP_OPEN_PREFIX) && stripAppOpen) {
        ptKey = ptKey.slice(APP_OPEN_PREFIX.length);
        if (ptKey.length < 10) {
            return { valid: false, message: 'Invalid cookie format' };
        }
    }

    return {
        valid: true,
        cookie: `pt_key=${ptKey};pt_pin=${ptPin};`,
        ptKey,
        ptPin
    };
}

/**
 * 获取缓存键名
 */
function getCacheKeys(ptPin) {
    return {
        cookie: `jd_cookie_cache_${ptPin}`,
        latest: `jd_cookie_latest_${ptPin}`,
        lock: `jd_cookie_syncing_${ptPin}`,
        merged: `jd_cookie_merged_${ptPin}`
    };
}

/**
 * 记录本次捕获到的最新 Cookie，供并发请求合并使用
 */
function rememberLatestCookie(ptPin, cookie) {
    const key = getCacheKeys(ptPin).latest;
    if ($.getval(key) !== cookie) {
        $.setval(cookie, key);
    }
}

/**
 * 读取最新捕获的 Cookie；还没有记录时回落到本次请求的值
 */
function getLatestCookie(ptPin, fallback) {
    return $.getval(getCacheKeys(ptPin).latest) || fallback || '';
}

/**
 * 判断是否需要同步：只看本地缓存的 Cookie 是否发生变化
 */
function shouldUpdate(ptPin, currentCookie) {
    const cachedCookie = $.getval(getCacheKeys(ptPin).cookie);

    if (!cachedCookie) {
        return { should: true, reason: 'first_sync' };
    }

    if (cachedCookie !== currentCookie) {
        return { should: true, reason: 'cookie_changed' };
    }

    return { should: false, reason: 'unchanged' };
}

/**
 * 更新缓存：只保存本次已同步的 Cookie 值
 */
function updateCache(ptPin, cookie) {
    $.setval(cookie, getCacheKeys(ptPin).cookie);
}

/**
 * 抢占同步锁，防止京东 App 启动时多个请求并发写入同一账号
 *
 * 持久化存储没有原子的 compare-and-swap，这里只能把竞态窗口从
 * 「整个网络往返（数秒）」压缩到「一次读 + 一次写（微秒级）」。
 * 锁自带 TTL，脚本被 Stash 强杀时不会永久卡死。
 */
function acquireSyncLock(ptPin) {
    const key = getCacheKeys(ptPin).lock;
    const heldAt = parseInt($.getval(key) || '0');

    if (heldAt && Date.now() - heldAt < SYNC_LOCK_TTL) {
        return false;
    }

    $.setval(String(Date.now()), key);
    return true;
}

/**
 * 释放同步锁
 */
function releaseSyncLock(ptPin) {
    $.setval('0', getCacheKeys(ptPin).lock);
}

/**
 * 记录一次抢锁失败的捕获。
 *
 * 抢锁失败的请求已经通过 rememberLatestCookie 写入了最新值，本身不需要打日志；
 * 这里只累加计数，由持锁者在结束那一轮时汇总成一行，避免并发刷屏。
 */
function recordMergedCapture(ptPin) {
    const key = getCacheKeys(ptPin).merged;
    const count = parseInt($.getval(key) || '0', 10) || 0;
    $.setval(String(count + 1), key);
}

/**
 * 取走并清零合并计数；持锁者结束时调用
 */
function takeMergedCount(ptPin) {
    const key = getCacheKeys(ptPin).merged;
    const count = parseInt($.getval(key) || '0', 10) || 0;
    if (count > 0) {
        $.setval('0', key);
    }
    return count;
}

// ============= HTTP 请求封装 =============

/**
 * 发送 HTTP 请求
 *
 * Stash 的 $httpClient 默认 5 秒超时，timeout 选项以秒为单位，
 * 因此必须把 QINGLONG_TIMEOUT_SECONDS 显式传给 Stash；JS 侧计时器只是兜底。
 * Stash 原生支持 get/post/put/delete/head/options/patch，非 GET 请求直接走对应方法。
 */
function httpRequest(options) {
    const opts = typeof options === 'string' ? { url: options } : options;
    const method = (opts.method || ('body' in opts ? 'post' : 'get')).toLowerCase();
    const requestFn = $httpClient[method];

    if (typeof requestFn !== 'function') {
        return Promise.reject(new Error(`不支持的请求方法: ${method}`));
    }

    const request = { url: opts.url, timeout: QINGLONG_TIMEOUT_SECONDS };

    if (opts.headers) {
        request.headers = opts.headers;
    }

    if (opts.body !== undefined) {
        request.body = opts.body;
    }

    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`请求超时: ${request.url}`)),
            (QINGLONG_TIMEOUT_SECONDS + REQUEST_TIMEOUT_GRACE_SECONDS) * 1000
        );

        requestFn(request, (error, response, data) => {
            clearTimeout(timer);

            if (error) {
                reject(new Error(typeof error === 'string' ? error : JSON.stringify(error)));
                return;
            }

            if (!response) {
                reject(new Error('无响应'));
                return;
            }

            resolve({
                status: response.status || response.statusCode,
                headers: response.headers,
                body: data
            });
        });
    });
}

// ============= 青龙 API 调用 =============

/**
 * 调用青龙 API 并处理响应
 */
async function callQinglongApi(config, token, endpoint, options = {}) {
    const url = `${config.qlUrl}${endpoint}`;
    const headers = {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
    };

    const requestOptions = { url, headers, ...options };

    if (options.body) {
        requestOptions.body = JSON.stringify(options.body);
    }

    const response = await httpRequest(requestOptions);
    return typeof response.body === 'string' ? JSON.parse(response.body) : response.body;
}

/**
 * 获取青龙 Token
 */
async function getQinglongToken(config) {
    // 凭证可能包含 & 或 = 等字符，必须编码后再拼进 query string
    const clientId = encodeURIComponent(config.clientId);
    const clientSecret = encodeURIComponent(config.clientSecret);
    const endpoint = `/open/auth/token?client_id=${clientId}&client_secret=${clientSecret}`;

    try {
        const body = await callQinglongApi(config, null, endpoint);

        if (body.code === 200 && body.data?.token) {
            return { success: true, token: body.data.token };
        }

        return { success: false, message: body.message || 'Failed to get token' };
    } catch (error) {
        return { success: false, message: error.message || String(error) };
    }
}

/**
 * 查询青龙环境变量列表
 */
async function getEnvList(config, token) {
    try {
        const body = await callQinglongApi(config, token, '/open/envs?searchValue=JD_COOKIE');

        if (body.code === 200 && body.data) {
            return { success: true, data: body.data };
        }

        return { success: false, message: body.message || 'Failed to get env list' };
    } catch (error) {
        return { success: false, message: error.message || String(error) };
    }
}

/**
 * 删除青龙环境变量
 */
async function deleteEnv(config, token, envId) {
    try {
        const body = await callQinglongApi(config, token, '/open/envs', {
            method: 'DELETE',
            body: [Number(envId)]
        });

        if (body.code === 200) {
            return { success: true };
        }

        return { success: false, message: body.message || 'Failed to delete env' };
    } catch (error) {
        return { success: false, message: error.message || String(error) };
    }
}

/**
 * 新增青龙环境变量
 */
async function addEnv(config, token, name, value, remarks) {
    const data = [{
        name,
        value,
        remarks: remarks || `Added by ${$.getEnv()} at ${new Date().toLocaleString()}`
    }];

    try {
        const body = await callQinglongApi(config, token, '/open/envs', { body: data });

        if (body.code === 200) {
            // data 通常是新建的环境变量数组（含 id），用于随后调用启用接口
            return { success: true, data: body.data };
        }

        // 检查重复值错误
        const isDuplicate = body.errors?.some(
            err => err.type === 'unique violation' && err.path === 'value'
        );

        if (isDuplicate) {
            return { success: true, isDuplicate: true };
        }

        return { success: false, message: body.message || 'Failed to add env' };
    } catch (error) {
        return { success: false, message: error.message || String(error) };
    }
}

// ============= 环境变量同步逻辑 =============

/**
 * 青龙环境变量 status：0 = 启用，1 = 禁用
 * 老版本可能不返回 status，此时按未启用处理，调用一次启用接口。
 */
function isEnvEnabled(env) {
    return Number(env.status) === 0;
}

/**
 * 从新增响应中提取环境变量 ID
 */
function extractEnvIds(data) {
    if (!data) {
        return [];
    }
    const list = Array.isArray(data) ? data : [data];
    return list.map(getEnvId).filter(id => id !== undefined && id !== null);
}

/**
 * 启用青龙环境变量：PUT /open/envs/enable，body 为数字 ID 数组
 */
async function enableEnvs(config, token, envIds) {
    const ids = envIds.map(Number).filter(Number.isFinite);
    if (ids.length === 0) {
        return { success: true };
    }

    try {
        const body = await callQinglongApi(config, token, '/open/envs/enable', {
            method: 'PUT',
            body: ids
        });

        if (body.code === 200) {
            return { success: true };
        }

        return { success: false, message: body.message || 'Failed to enable env' };
    } catch (error) {
        return { success: false, message: error.message || String(error) };
    }
}

/**
 * 新增环境变量并启用
 *
 * 启用失败时返回失败，让调用方保留旧变量：否则账号可能只剩一个禁用项。
 */
async function addAndEnableEnv(config, token, cookie, ptPin) {
    const addResult = await addEnv(config, token, 'JD_COOKIE', cookie, `Account: ${ptPin}`);

    if (!addResult.success || addResult.isDuplicate) {
        return addResult;
    }

    let ids = extractEnvIds(addResult.data);

    // 老版本青龙的 POST 响应可能不带 data，回查一次拿新变量 ID
    if (ids.length === 0) {
        const envListResult = await getEnvList(config, token);
        if (envListResult.success) {
            ids = findMatchingEnvs(envListResult.data, ptPin)
                .filter(env => env.value === cookie)
                .map(getEnvId)
                .filter(id => id !== undefined && id !== null);
        }
    }

    if (ids.length === 0) {
        return { success: false, message: '新增成功但未找到环境变量 ID，无法启用' };
    }

    const enableResult = await enableEnvs(config, token, ids);
    if (!enableResult.success) {
        return enableResult;
    }

    return addResult;
}

/**
 * 从环境变量中提取 pt_pin
 */
function extractPtPinFromEnv(env) {
    if (env.name !== 'JD_COOKIE' || !env.value) {
        return null;
    }
    const match = env.value.match(/pt_pin=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : null;
}

/**
 * 查找匹配指定 ptPin 的环境变量
 */
function findMatchingEnvs(envList, ptPin) {
    return envList.filter(env => extractPtPinFromEnv(env) === ptPin);
}

/**
 * 获取环境变量 ID
 */
function getEnvId(env) {
    return env._id || env.id;
}

/**
 * 删除多个环境变量（排除指定 ID）
 */
async function deleteEnvsExcept(config, token, envs, excludeId) {
    const targets = envs.filter(env => getEnvId(env) !== excludeId);
    await Promise.all(
        targets.map(env => deleteEnv(config, token, getEnvId(env)))
    );
}

/**
 * 删除所有环境变量
 */
async function deleteAllEnvs(config, token, envs) {
    const results = await Promise.all(
        envs.map(env => deleteEnv(config, token, getEnvId(env)))
    );
    const failed = envs.filter((_, i) => !results[i].success);
    return failed.length === 0;
}

/**
 * 处理已存在的环境变量
 */
async function handleExistingEnvs(config, token, existingEnvs, cookie, ptPin) {
    const exactMatch = existingEnvs.find(env => env.value === cookie);

    if (exactMatch) {
        // 值已经是目标值；如果这条变量被禁用，先启用，再清理重复
        if (!isEnvEnabled(exactMatch)) {
            const enableResult = await enableEnvs(config, token, [getEnvId(exactMatch)]);
            if (!enableResult.success) {
                return enableResult;
            }
        }

        if (existingEnvs.length > 1) {
            await deleteEnvsExcept(config, token, existingEnvs, getEnvId(exactMatch));
        }

        return { success: true, noChange: true };
    }

    // 没有值匹配：先新增并启用，再删除旧的
    // 顺序不可颠倒——先删后加时，脚本若在两步之间被终止会导致 JD_COOKIE 彻底丢失
    const addResult = await addAndEnableEnv(config, token, cookie, ptPin);

    if (!addResult.success) {
        return addResult;
    }

    // isDuplicate 表示新值已被别处占用，本次并未真正写入 JD_COOKIE，删除旧的会导致该账号无变量可用
    if (addResult.isDuplicate) {
        return addResult;
    }

    await deleteAllEnvs(config, token, existingEnvs);
    return addResult;
}

/**
 * 执行一次青龙环境变量同步（已持有 token）
 */
async function performSync(cookie, ptPin, config, token) {
    const envListResult = await getEnvList(config, token);
    if (!envListResult.success) {
        return envListResult;
    }

    const existingEnvs = findMatchingEnvs(envListResult.data, ptPin);

    if (existingEnvs.length > 0) {
        return handleExistingEnvs(config, token, existingEnvs, cookie, ptPin);
    }

    return addAndEnableEnv(config, token, cookie, ptPin);
}

/**
 * 同步 Cookie 到青龙
 *
 * 京东启动时会连发多个 startup 请求并轮换 pt_key。这里始终同步「最新捕获值」：
 * 先等启动请求稳定，锁内再读一次 latest；同步期间若又来了更新，补同步一次。
 */
async function syncToQinglong(cookie, ptPin, config = getConfig()) {
    let latest = getLatestCookie(ptPin, cookie);

    // Cookie 没变化时直接跳过，保持青龙现有值。未变化是常态——京东 App 每次启动会打几十个
    // /client.action 请求，这里静默退出，不打日志、不抢锁、不访问青龙。
    const updateCheck = shouldUpdate(ptPin, latest);
    if (!updateCheck.should) {
        return;
    }

    // 检查配置
    const configCheck = validateConfig(config);
    if (!configCheck.valid) {
        logResult(configCheck.message.split('\n')[0].replace('⚠️ ', ''));
        $.msg('JD Cookie Sync', '配置错误', configCheck.message);
        return;
    }

    // 抢占同步锁，避免并发触发时互相覆盖/删除对方刚写入的变量
    if (!acquireSyncLock(ptPin)) {
        // 已有请求在同步：最新 Cookie 已由 rememberLatestCookie 记录，这里只累加计数，
        // 由持锁者结束那一轮时汇总成一行日志
        recordMergedCapture(ptPin);
        return;
    }

    // 抢到锁即发「开始」通知。此后每一条退出路径都必须发一条结尾通知，
    // 保证「有开始必有结尾」——唯一例外是脚本被 Stash 的 120 秒超时强杀。
    $.msg('JD Cookie Sync', '🔄 同步开始', `账号: ${ptPin}\n正在同步最新 Cookie 到青龙`);

    try {
        // 给启动瞬间的 pt_key 轮换留出合并窗口
        await $.wait(SYNC_SETTLE_MS);

        latest = getLatestCookie(ptPin, cookie);
        if ($.getval(getCacheKeys(ptPin).cookie) === latest) {
            // 等待期间已由其它轮次同步完成（或最新值回落到缓存值）
            logResult('Cookie 已是最新，无需同步');
            $.msg('JD Cookie Sync', 'ℹ️ 无需更新', `账号: ${ptPin}\n等待期间已由其它请求同步完成，无需重复同步`);
            return;
        }

        // 获取 Token
        const tokenResult = await getQinglongToken(config);
        if (!tokenResult.success) {
            logResult(`获取青龙 Token 失败: ${tokenResult.message}`);
            $.msg('JD Cookie Sync', '获取 Token 失败', tokenResult.message);
            return;
        }

        let result = await performSync(latest, ptPin, config, tokenResult.token);
        if (!result.success) {
            logResult(`Cookie 同步失败: ${result.message}`);
            $.msg('JD Cookie Sync', '❌ 同步失败', result.message);
            return;
        }

        // 同步期间又捕获到新值：再补一次，确保最终留下的是最新 Cookie
        const after = getLatestCookie(ptPin, latest);
        if (after !== latest) {
            result = await performSync(after, ptPin, config, tokenResult.token);
            if (!result.success) {
                logResult(`Cookie 同步失败: ${result.message}`);
                $.msg('JD Cookie Sync', '❌ 同步失败', result.message);
                return;
            }
            latest = after;
        }

        updateCache(ptPin, latest);
        if (result.noChange) {
            logResult('Cookie 无需更新');
            $.msg('JD Cookie Sync', 'ℹ️ 无需更新', `账号: ${ptPin}\n青龙里的 Cookie 已是最新值，无需写入新值`);
        } else if (result.isDuplicate) {
            logResult('Cookie 值已存在');
            $.msg('JD Cookie Sync', 'ℹ️ 值已存在', `账号: ${ptPin}\n该 Cookie 值已被其它环境变量占用，本次未改动任何变量`);
        } else {
            logResult('Cookie 同步成功');
            $.msg('JD Cookie Sync', '✅ 同步成功', `账号: ${ptPin}\n已同步到青龙面板`);
        }
    } finally {
        // 先取走计数再释放锁：顺序颠倒会丢掉释放前一刻新到的计数
        const merged = takeMergedCount(ptPin);
        if (merged > 0) {
            logResult(`期间合并 ${merged} 次捕获`);
        }
        releaseSyncLock(ptPin);
    }
}

// ============= 主函数 =============

(async () => {
    try {
        const headers = $request.headers;

        // 只处理京东主 App 的请求（原生网络栈 JD4iPhone / App 内 H5 jdapp;），
        // 过滤浏览器与第三方客户端
        const userAgent = headers['User-Agent'] || headers['user-agent'] || '';
        if (!JD_APP_UA_RE.test(userAgent)) {
            logResult('非京东 App 请求');
            $.done({});
            return;
        }

        // 覆写参数在 UA 过滤之后读取：非京东 App 请求不会白白解析配置
        const config = getConfig();

        // 提取并验证 Cookie。京东 App 的请求里大量不带 pt_key / pt_pin（埋点、配置、
        // 资源请求等），这类请求直接静默放过，不打日志。
        const cookieResult = extractCookie(headers, config);

        if (!cookieResult.valid) {
            $.done({});
            return;
        }

        // 先记录最新捕获值：启动瞬间多个请求并发时，锁持有者会同步这里的最新值
        rememberLatestCookie(cookieResult.ptPin, cookieResult.cookie);

        // 同步到青龙
        await syncToQinglong(cookieResult.cookie, cookieResult.ptPin, config);

    } catch (error) {
        logResult(`脚本异常: ${error.message || error}`);
        $.msg('JD Cookie Sync', '脚本执行异常', String(error));
    } finally {
        $.done({});
    }
})();

// ============= Stash 环境适配器 =============

/**
 * 只封装本脚本用到的 Stash 接口：$persistentStore / $notification / $done。
 * HTTP 请求由 httpRequest() 直接调用 $httpClient，不经过这里。
 * 适配器本身不打印任何日志，保证每个请求只有 logResult() 那一行输出。
 */
function createStashEnv(name) {
    return {
        name,

        getEnv() {
            return 'Stash';
        },

        getval(key) {
            const value = $persistentStore.read(key);
            return value === undefined || value === null ? '' : value;
        },

        setval(value, key) {
            return $persistentStore.write(value, key);
        },

        msg(title, subtitle, body) {
            $notification.post(title, subtitle, body);
        },

        wait(ms) {
            return new Promise(resolve => setTimeout(resolve, ms));
        },

        done(value = {}) {
            $done(value);
        }
    };
}
