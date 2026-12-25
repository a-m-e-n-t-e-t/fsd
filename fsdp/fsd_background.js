'use strict';
import {
    FICHUB_HOST, STORE_NAME, MAX_RESUME_ATTEMPTS, FIVE_YEARS_MS, t_rec_sl, t_monitor,
    parseDate, normalize, buildFileName, splitLegacyStatus, ATTEMPT_STATUSES, computeNeedUpd,
    stripDynamicSuffix, getDB, saveMonitorState, loadMonitorState, saveQueueArr, saveRuntimeState,
    loadRuntimeState, saveFetchState, loadFetchState, saveDownloadQueue, loadDownloadQueue, loadMetrics,
    updateMetrics, saveMetrics, DEFAULT_METRICS, clearAllState, getCachedSettings, refreshSettingsCache,
    saveSettings, log, clearLog, validateDownloadedFile
} from './fsd_shared.js';

function S() { return getCachedSettings(); }

// v1.4.2: инкремент числового счётчика метрик — раньше каждый вызов разворачивался
// в «updateMetrics(m => { m.X++; return m; })» в десяти местах.
function bumpMetric(key, amount = 1) {
    return updateMetrics(m => { m[key] = (Number(m[key]) || 0) + amount; return m; });
}

// v1.4.2: правило имени сохраняемого файла — «исходное имя минус текст между
// последним "-" и ".zip"». Динамический хвост фикхаба меняется при каждой
// регенерации архива и порождал дубли « (1)», « (2)» на диске.
function fileNameFromUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
        const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
        if (!base || !/\.zip$/i.test(base)) return '';
        // chrome.downloads.download: filename — относительный путь без разделителей
        if (base.includes('/') || base.includes('\\') || base.includes('\u0000')) return '';
        return base;
    } catch (e) { return ''; }
}
function savedFileName(url_fh) {
    const raw = fileNameFromUrl(url_fh);
    if (!raw) return '';
    const cleaned = stripDynamicSuffix(raw);
    return cleaned || raw;
}

// v1.4.2: единый запуск загрузки — раньше колбэки chrome.downloads.download
// дублировались в startDownloadInternal и resumeDownload почти один в один.
function launchDownload(url, filename, onFail, onOk) {
    const opts = { url, saveAs: false, conflictAction: 'overwrite' };
    if (filename) opts.filename = filename;
    chrome.downloads.download(opts, function (downloadId) {
        if (chrome.runtime.lastError) {
            console.log('ошибка загрузки:', chrome.runtime.lastError.message);
            if (onFail) onFail();
        } else {
            bumpMetric('total_downloads_started');
            if (onOk) onOk(downloadId);
        }
    });
}

const STATUS_BATCH = 100;
const PATH_SEPARATOR_REGEX = /[\/\\]/;
const CLEAN_NUMBER_SUFFIX_REGEX = /\s*\(\d+\)/g;
const FICHUB_API_BASE = 'https://fichub.net/api/v0/epub?q=';
const API_MAX_RETRIES = 60;
const API_DEFAULT_RETRY_DELAY_SEC = 5;
const API_NETWORK_ERROR_DELAY_MS = 5000;
const API_FETCH_TIMEOUT_MS = 60 * 1000;
const API_FATAL_STATUSES = new Set([400, 401, 403, 404, 405, 410]);
const PERMANENT_DL_ERRORS = new Set(['SERVER_BAD_CONTENT', 'SERVER_FAILED', 'SERVER_UNAUTHORIZED', 'SERVER_CERT_PROBLEM', 'SERVER_FORBIDDEN', 'USER_CANCELED']);
const DATE_REGEX = /Updated:\s*(?:<[^>]+>)\s*(\d{4}-\d{2}-\d{2})/;
const STATUS_REGEX = /Status:\s*(?:<[^>]+>)*([^<\r\n]+)/i;
const STUCK_PROCESSING_THRESHOLD_MS = 5 * 60 * 1000;

const ALARM_KEEPALIVE = 'fsd_keepalive';
const ALARM_PROCESS_NEXT = 'fsd_process_next';
const ALARM_DOWNLOAD_TIMEOUT_PREFIX = 'fsd_dl_timeout_';
const ALARM_API_BACKOFF_PREFIX = 'fsd_api_backoff_';
const ALARM_RESUME_DL_PREFIX = 'fsd_resume_dl_';
const ALARM_AUTO_CHECK = 'fsd_auto_check';
const ALARM_MIN_DELAY_MS = 30000; // v1.3.7: поднят до 30с для соответствия минимуму Chrome

// v1.3.8: тихий режим для массовых однотипных событий API. При проверке
// сотен URL fichub регулярно отвечает «unable to find fic» (upstream-сбой
// скрейпинга сайта-источника) — раньше каждая такая ошибка падала в консоль
// с трейсом: сотни строк за прогон и так на каждой автопроверке. Теперь:
// в консоль — первая ошибка серии и каждая 25-я (с URL), успехи — каждый
// 25-й, полная картина — в сводке прогона (log) и метриках.
const API_EVENT_LOG_EVERY = 25;
const RETRY_LOG_EVERY = 10;
let _apiErrStreak = 0;
let _apiOkCount = 0;
let _kaIdleCount = 0;
// v1.4.6: счётчик подряд падающих загрузок и бэкофф (30с → ×2 → 10 мин макс)
let _dlFailStreak = 0;
const DL_FAIL_BASE_DELAY_MS = 30 * 1000;
const DL_FAIL_MAX_DELAY_MS = 10 * 60 * 1000;
const ALARM_DL_BACKOFF = 'fsd_dl_backoff';
let _runStats = { processed: 0, ok: 0, apiTimeout: 0, apiNotFound: 0, netErr: 0, dbUpdated: 0, dlStarted: 0, dlQueued: 0 };
function resetRunStats() {
    _apiErrStreak = 0;
    _apiOkCount = 0;
    _kaIdleCount = 0; // v1.3.9: сброс и счётчика простоев keepalive
    _runStats = { processed: 0, ok: 0, apiTimeout: 0, apiNotFound: 0, netErr: 0, dbUpdated: 0, dlStarted: 0, dlQueued: 0 };
}
function logRunSummary() {
    const s = _runStats;
    if (!s || s.processed === 0) return;
    const errTotal = s.apiTimeout + s.apiNotFound + s.netErr;
    let msg = `проверка завершена: обработано ${s.processed}, ссылок получено ${s.ok}`;
    if (s.dbUpdated > 0) msg += `, обновлено в БД ${s.dbUpdated}`;
    if (s.dlStarted > 0 || s.dlQueued > 0) {
        msg += `, загрузок ${s.dlStarted}`;
        if (s.dlQueued > 0) msg += ` (+${s.dlQueued} в очереди)`;
    }
    if (errTotal > 0) msg += `, ошибок ${errTotal} (таймаут ${s.apiTimeout}, не найдено ${s.apiNotFound}, прочее ${s.netErr})`;
    log('info', 'bg', msg);
}

let fsd_monitor = new t_monitor();
let is_processing = false;
let is_cancelled = false;
let pending_process_next = false;
let nextTimeoutId = null;
let currentlyProcessingUrl = null;
let currentlyProcessingStartedAt = 0;
// v1.3.9: поколение цикла обработки. Инкрементируется при каждом новом
// запуске process_next; «зомби»-ветка (убитая keepalive-детектором
// зависания, но дожившая свои await'ы) со старым поколением больше не
// сбрасывает флаги is_processing / currentlyProcessingUrl нового цикла
// и не плодит дубли processing-циклов.
let _processGen = 0;
let processAlarmActive = false;
let keepaliveActive = false;
const downloadResumeAttempts = new Map();
const pendingDownloadTimeouts = new Set();
const activeDownloadUrls = new Set();
let _dlQueueCache = null;
let _dlQueueUrls = new Set();

function shortDelay(ms) { return new Promise(r => setTimeout(r, ms)); }

const pendingAlarmWaits = new Map();
chrome.alarms.onAlarm.addListener((alarm) => {
    const resolve = pendingAlarmWaits.get(alarm.name);
    if (resolve) {
        pendingAlarmWaits.delete(alarm.name);
        resolve();
    }
});

function alarmDelay(name, delayMs) {
    return new Promise((resolve) => {
        // v1.4.1: коллизия имён (зомби-ветка старого цикла обработки + новый
        // цикл на той же попытке 429) раньше оставляла первый waiter висеть
        // навсегда: alarm пересоздан под новым waiter'ом, старый promise не
        // резолвился — URL «застревал» до ложного убийства KEEPALIVE
        // (ложный timeout в БД и метриках). Резолвим вытесненного waiter'а.
        const prev = pendingAlarmWaits.get(name);
        if (prev) prev();
        pendingAlarmWaits.set(name, resolve);
        chrome.alarms.create(name, { delayInMinutes: Math.max(delayMs / 60000, 0.5) });
    });
}

async function smartDelay(delayMs, alarmName) {
    if (delayMs < ALARM_MIN_DELAY_MS) {
        await shortDelay(delayMs);
        return { kind: 'timeout' };
    }
    if (is_cancelled) return { kind: 'cancelled' };
    if (!alarmName) alarmName = ALARM_API_BACKOFF_PREFIX + Math.random().toString(36).slice(2);
    await alarmDelay(alarmName, delayMs);
    if (is_cancelled) return { kind: 'cancelled' };
    return { kind: 'alarm', name: alarmName };
}

async function persistRuntimeState() {
    const state = {
        is_processing, is_cancelled, pending_process_next, currentlyProcessingUrl,
        currentlyProcessingStartedAt,
        downloadResumeAttempts: Array.from(downloadResumeAttempts.entries()),
        pendingDownloadTimeouts: Array.from(pendingDownloadTimeouts),
        activeDownloadUrls: Array.from(activeDownloadUrls),
        savedAt: Date.now(),
    };
    await saveRuntimeState(state);
}

async function restoreRuntimeState() {
    const state = await loadRuntimeState();
    if (!state) return;
    is_processing = !!state.is_processing;
    is_cancelled = !!state.is_cancelled;
    pending_process_next = !!state.pending_process_next;
    currentlyProcessingUrl = state.currentlyProcessingUrl || null;
    currentlyProcessingStartedAt = state.currentlyProcessingStartedAt || 0;
    downloadResumeAttempts.clear();
    if (Array.isArray(state.downloadResumeAttempts)) {
        for (const [k, v] of state.downloadResumeAttempts) downloadResumeAttempts.set(k, v);
    }
    pendingDownloadTimeouts.clear();
    if (Array.isArray(state.pendingDownloadTimeouts)) {
        for (const url of state.pendingDownloadTimeouts) pendingDownloadTimeouts.add(url);
    }
    activeDownloadUrls.clear();
    if (Array.isArray(state.activeDownloadUrls)) {
        for (const url of state.activeDownloadUrls) activeDownloadUrls.add(url);
    }
}

async function restoreAllState() {
    const saved = await loadMonitorState();
    if (saved) {
        fsd_monitor = t_monitor.fromJSON(saved);
        console.log('состояние восстановлено, index_sl:', fsd_monitor.index_sl, 'arr_sl.length:', fsd_monitor.arr_sl.length, 'fsd_status:', fsd_monitor.fsd_status, 'is_paused:', fsd_monitor.is_paused);
    }
    await restoreRuntimeState();
}

async function persistAllState() {
    await saveMonitorState(fsd_monitor);
    await persistRuntimeState();
}

async function startDownloadTimeout(url_s) {
    const normalizedUrl = normalize(url_s);
    if (!normalizedUrl) return;
    if (pendingDownloadTimeouts.has(normalizedUrl)) {
        await chrome.alarms.clear(ALARM_DOWNLOAD_TIMEOUT_PREFIX + normalizedUrl);
    }
    pendingDownloadTimeouts.add(normalizedUrl);
    await chrome.alarms.create(ALARM_DOWNLOAD_TIMEOUT_PREFIX + normalizedUrl, { delayInMinutes: S().DOWNLOAD_TIMEOUT_MS / 60000 });
}

async function closePendingDownload(url_s) {
    const normalizedUrl = normalize(url_s);
    if (!normalizedUrl) return;
    pendingDownloadTimeouts.delete(normalizedUrl);
    await chrome.alarms.clear(ALARM_DOWNLOAD_TIMEOUT_PREFIX + normalizedUrl);
}

async function putRecord(rec) {
    if (rec && rec.date_upd instanceof Date) rec.date_upd = rec.date_upd.toISOString();
    const db = await getDB();
    await db.put(STORE_NAME, rec);
}
async function getRecord(url_s) {
    if (!url_s || typeof url_s !== 'string') return new t_rec_sl();
    const db = await getDB();
    return (await db.get(STORE_NAME, url_s)) || new t_rec_sl();
}
async function getRecordByDownloadUrl(url_fh) {
    const db = await getDB();
    return await db.getFromIndex(STORE_NAME, 'by_url_fh', url_fh);
}
async function countRecord() {
    const db = await getDB();
    return await db.count(STORE_NAME);
}

function sendStatus() {
    (async () => {
        try {
            const metrics = await loadMetrics();
            const downloadQueue = await getDownloadQueue();
            chrome.runtime.sendMessage({
                type_mess: 'a_status',
                statusPayload: {
                    arr_sl_len: fsd_monitor.arr_sl.length, arr_tab_len: 0, index_sl: fsd_monitor.index_sl,
                    c_u_s: fsd_monitor.c_u_s, c_e_s: fsd_monitor.c_e_s, fsd_status: fsd_monitor.fsd_status,
                    url_op: fsd_monitor.url_op, s_c: fsd_monitor.s_c, is_paused: fsd_monitor.is_paused,
                    active_downloads: activeDownloadUrls.size, download_queue_len: downloadQueue.length,
                    sw_restarts: metrics.sw_restarts, last_sw_start: metrics.last_sw_start,
                    total_urls_processed: metrics.total_urls_processed, total_urls_timeout: metrics.total_urls_timeout,
                    total_urls_not_found: metrics.total_urls_not_found, total_downloads_completed: metrics.total_downloads_completed,
                    total_invalid_files: metrics.total_invalid_files,
                },
            }).catch(() => {});
        } catch (e) { console.warn('sendStatus error:', e); }
    })();
    manageKeepalive();
}

function audit_fields(v) { if (v === undefined || v === null) return ''; return v; }
const RECORD_FIELDS = ['url_s', 'name', 's_status', 's_att', 't_att', 'date_upd', 'url_fh', 'file_p', 'id_f', 'need_upd'];

function recordsDiffer(a, b) {
    return RECORD_FIELDS.some(f => a[f] !== b[f]);
}

function fixUrl(url) {
    if (!url || typeof url !== 'string') return '';
    url = url.split('?')[0];
    if (url.startsWith('http://') || url.startsWith('https://')) {
        try {
            const parsed = new URL(url);
            if (parsed.hostname !== FICHUB_HOST) return ''; // v1.3.7: защита от произвольных доменов
            return url;
        } catch (e) { return ''; }
    }
    if (url.startsWith('/')) return 'https://' + FICHUB_HOST + url;
    return 'https://' + FICHUB_HOST + '/' + url;
}

function extractUrls(res) {
    const urls = {};
    if (res.html_url && res.html_url.length) urls.html = fixUrl(res.html_url);
    if (!res.urls) return urls;
    const types = ['html'];
    for (let i = 0; i < types.length; ++i) {
        if (res.urls[types[i]]) urls[types[i]] = fixUrl(res.urls[types[i]]);
    }
    return urls;
}

async function fetchEpubApi(url_s) {
    let state = await loadFetchState(url_s);
    if (!state) {
        state = { attempt: 0, backoff_429_ms: S().API_429_BASE_DELAY_MS, started_at: Date.now() };
    } else {
        console.log('fetchEpubApi: возобновление с попытки', state.attempt, 'для', url_s, '(backoff_429 =', state.backoff_429_ms, 'мс)');
    }
    // v1.4.2: хелперы против дублирования — раньше паттерн «attempt++, сохранить
    // состояние, пауза, continue» повторялся пять раз, а «отмена + сброс состояния»
    // — трижды
    const saveAndRetry = async (delayMs) => {
        state.attempt++;
        await saveFetchState(url_s, state);
        await shortDelay(delayMs);
    };
    const cancelledResult = async () => {
        await saveFetchState(url_s, null);
        return { ok: false, status: 'cancelled' };
    };
    while (state.attempt < API_MAX_RETRIES) {
        if (is_cancelled) return await cancelledResult();
        // v1.3.9: heartbeat — детектор зависания (KEEPALIVE) меряет время с
        // последней попытки, а не с начала обработки URL. Легитимные длинные
        // серии ретраев (до 60 попыток, 429-бэкофф до 120с) больше не убиваются
        // как «застрявшие» и не порождают параллельных циклов обработки.
        if (currentlyProcessingUrl === url_s) currentlyProcessingStartedAt = Date.now();
        let resp;
        try {
            resp = await fetch(FICHUB_API_BASE + encodeURIComponent(url_s), { signal: AbortSignal.timeout(API_FETCH_TIMEOUT_MS) });
        } catch (e) {
            if (state.attempt % RETRY_LOG_EVERY === 0) console.warn('fetchEpubApi: сетевая ошибка, попытка', state.attempt + 1, e);
            await saveAndRetry(API_NETWORK_ERROR_DELAY_MS);
            continue;
        }
        if (resp.status === 429) {
            await bumpMetric('total_429_received');
            const retryAfterHeader = resp.headers.get('Retry-After');
            let delayMs = retryAfterHeader ? (Number(retryAfterHeader) * 1000) || state.backoff_429_ms : state.backoff_429_ms;
            console.warn('fetchEpubApi: HTTP 429, ждём', (delayMs / 1000).toFixed(1), 'сек, попытка', state.attempt + 1);
            if (is_cancelled) return await cancelledResult();
            state.attempt++;
            state.backoff_429_ms = Math.min(state.backoff_429_ms * 2, S().API_429_MAX_DELAY_MS);
            await saveFetchState(url_s, state);
            const delayRes = await smartDelay(delayMs, ALARM_API_BACKOFF_PREFIX + '429_' + state.attempt);
            if (delayRes.kind === 'cancelled') return await cancelledResult();
            continue;
        }
        if (API_FATAL_STATUSES.has(resp.status)) {
            console.warn('fetchEpubApi: HTTP', resp.status, '— постоянная ошибка, ретраи не нужны');
            await saveFetchState(url_s, null);
            return { ok: false, status: 'not_found' };
        }
        if (!resp.ok) {
            if (state.attempt % RETRY_LOG_EVERY === 0) console.warn('fetchEpubApi: HTTP', resp.status, 'попытка', state.attempt + 1);
            await saveAndRetry(API_NETWORK_ERROR_DELAY_MS);
            continue;
        }
        let res;
        try { res = await resp.json(); } catch (e) {
            if (state.attempt % RETRY_LOG_EVERY === 0) console.warn('fetchEpubApi: ответ не JSON, попытка', state.attempt + 1);
            await saveAndRetry(API_NETWORK_ERROR_DELAY_MS);
            continue;
        }
        if (!res) {
            if (state.attempt % RETRY_LOG_EVERY === 0) console.warn('fetchEpubApi: пустой ответ');
            await saveAndRetry(API_NETWORK_ERROR_DELAY_MS);
            continue;
        }
        if ('retry_after' in res) {
            const delaySec = Number(res.retry_after) || API_DEFAULT_RETRY_DELAY_SEC;
            console.log('fetchEpubApi: retry_after', delaySec, 'сек, попытка', state.attempt + 1, 'error:', res.error || res.err || 0);
            if (is_cancelled) return await cancelledResult();
            state.attempt++;
            await saveFetchState(url_s, state);
            const delayRes2 = await smartDelay(delaySec * 1000, ALARM_API_BACKOFF_PREFIX + 'retry_' + state.attempt);
            if (delayRes2.kind === 'cancelled') return await cancelledResult();
            continue;
        }
        const hasError = ('error' in res && res.error != 0) || ('err' in res && res.err != 0);
        if (hasError) {
            const upstreamFail = res.upstream === true;
            const status = upstreamFail ? 'timeout' : 'not_found';
            _apiErrStreak++;
            if (_apiErrStreak === 1 || _apiErrStreak % API_EVENT_LOG_EVERY === 0) {
                console.warn('fetchEpubApi: ошибка', res.msg || res.error, '| upstream:', upstreamFail, '| ret:', res.ret,
                    '→', status, '| url:', url_s, _apiErrStreak > 1 ? '| подряд: ' + _apiErrStreak : '');
            }
            await saveFetchState(url_s, null);
            return { ok: false, status, res };
        }
        const urls = extractUrls(res);
        if (Object.keys(urls).length > 0) {
            let s_status = '';
            let r_date = new Date(0);
            if (res.meta) {
                if (typeof res.meta.status === 'string' && res.meta.status.trim() !== '') s_status = res.meta.status.trim();
                if (res.meta.updated) {
                    const d = parseDate(res.meta.updated);
                    if (d.getTime() !== 0) r_date = d;
                }
            }
            if (s_status === '' && r_date.getTime() === 0) {
                const infoText = res.info || '';
                const m = infoText.match(DATE_REGEX);
                if (m && m[1]) {
                    const parts = m[1].split('-');
                    if (parts.length === 3 && parts.every(p => /^\d+$/.test(p))) {
                        r_date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
                    }
                }
                const m2 = infoText.match(STATUS_REGEX);
                if (m2 && m2[1]) s_status = m2[1].replace(/<[^>]+>/g, '').trim();
            }
            _apiErrStreak = 0; // v1.4.2: hash_f не читается — динамический, вызывает ложные срабатывания
            _apiOkCount++;
            if (_apiOkCount === 1 || _apiOkCount % API_EVENT_LOG_EVERY === 0) {
                console.log('fetchEpubApi: успех', _apiOkCount > 1 ? '(' + _apiOkCount + ')' : '', 'url_fh =', urls.html);
            }
            await saveFetchState(url_s, null);
            return { ok: true, url_fh: urls.html || '', urls, s_status, date_upd: r_date.toISOString() };
        }
        if (state.attempt % RETRY_LOG_EVERY === 0) console.log('fetchEpubApi: нет ссылок, попытка', state.attempt + 1);
        state.attempt++;
        await saveFetchState(url_s, state);
        await shortDelay(S().API_REQUEST_DELAY_MS);
    }
    await saveFetchState(url_s, null);
    return { ok: false, status: 'timeout' };
}

// v1.3.7: хелпер для пометки ошибки без затирания даты и статуса
async function markErrorRecord(url_s, isNotFound) {
    const db = await getDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    let rec = await tx.store.get(url_s);
    if (!rec) {
        rec = new t_rec_sl();
        rec.url_s = normalize(url_s);
    }
    // v1.4.0: ошибка обращения — домен попытки (s_att), статус истории
    // (s_status) больше не затирается ничем; file_p-защита не нужна —
    // нечему конфликтовать. Если в записи ещё живёт смешанный
    // legacy-статус — расщепляем (инвариант: БД не хранит смешанные)
    rec.s_status = splitLegacyStatus(rec.s_status || '').s_status;
    rec.s_att = isNotFound ? 'not_found' : 'timeout';
    rec.t_att = Date.now();
    rec.need_upd = true;
    await tx.store.put(rec);
    await tx.done;
}

async function processUrl(url_s) {
    currentlyProcessingUrl = url_s;
    currentlyProcessingStartedAt = Date.now();
    await persistRuntimeState();
    fsd_monitor.url_op = url_s;
    sendStatus();
    try {
        const result = await fetchEpubApi(url_s);
        if (is_cancelled) return;
        if (!result.ok) {
            fsd_monitor.c_e_s++;
            _runStats.processed++;
            if (result.status === 'timeout') { _runStats.apiTimeout++; await bumpMetric('total_urls_timeout'); }
            else if (result.status === 'not_found') { _runStats.apiNotFound++; await bumpMetric('total_urls_not_found'); }
            else _runStats.netErr++;
            await markErrorRecord(url_s, result.status === 'not_found');
        } else {
            _runStats.processed++;
            _runStats.ok++;
            await add_sl({
                url_s: url_s, url_fh: result.url_fh, s_status: result.s_status,
                date_upd: result.date_upd, file_p: '', id_f: '',
                s_att: 'ok', t_att: Date.now(), // v1.4.0: успешный ответ API — факт попытки
            }, false);
        }
        await updateMetrics(m => {
            m.total_urls_processed++;
            const dur = currentlyProcessingStartedAt ? (Date.now() - currentlyProcessingStartedAt) : 0;
            m.processing_time_ms_total += dur;
            m.processing_count++;
            if (!Array.isArray(m.recent_processing_times_ms)) m.recent_processing_times_ms = [];
            m.recent_processing_times_ms.push(dur);
            return m;
        });
    } catch (e) {
        if (is_cancelled) return;
        console.error('processUrl error:', e);
        fsd_monitor.c_e_s++;
        _runStats.processed++;
        _runStats.netErr++;
        await markErrorRecord(url_s, false);
        await bumpMetric('total_urls_timeout');
    }
    // v1.3.9: зомби-ветка не затирает URL, который к этому моменту начал
    // обрабатывать новый цикл (после kill детектором зависания)
    if (currentlyProcessingUrl === url_s) {
        currentlyProcessingUrl = null;
        currentlyProcessingStartedAt = 0;
    }
    await persistRuntimeState();
    if (fsd_monitor.flag_dwd) return;
    await shortDelay(S().API_REQUEST_DELAY_MS);
    scheduleNext();
}

async function fix(arr_file_p = []) {
    const db = await getDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const keyChanges = [], fieldChanges = [];
    let del_file_p = 0;
    const filePCounts = new Map();
    const entries = [];
    // v1.3.9: список пользователя нормализуется тем же правилом « (N)» —
    // файл «ff_1 (1).zip» на диске матчится с «ff_1.zip» в БД
    const arrFilePSet = arr_file_p.length > 0
        ? new Set(arr_file_p.map(n => String(n || '').replace(CLEAN_NUMBER_SUFFIX_REGEX, '')))
        : null;
    
    for await (const cursor of tx.store) {
        if (!cursor.value) continue;
        const original = cursor.value;
        const oldKey = cursor.primaryKey;
        const record_sl = new t_rec_sl();
        record_sl.url_s = audit_fields(original.url_s);
        if (record_sl.url_s !== '') record_sl.url_s = normalize(record_sl.url_s);
        record_sl.name = audit_fields(original.name);
        const s_name = buildFileName(record_sl.url_s);
        if (record_sl.name !== s_name) record_sl.name = s_name;
        record_sl.date_upd = parseDate(original.date_upd).toISOString();
        // v1.4.0: расщепление смешанного статуса вместо resolveStatus —
        // 'old' больше не существует как хранимый статус (развёрнут в
        // 'ongoing' + дата), статусы попытки едут в s_att
        const legacy = splitLegacyStatus(audit_fields(original.s_status));
        record_sl.s_status = legacy.s_status;
        record_sl.s_att = ATTEMPT_STATUSES.has(original.s_att) ? original.s_att : legacy.s_att;
        record_sl.t_att = Number(original.t_att) > 0 ? Number(original.t_att) : 0;
        record_sl.url_fh = audit_fields(original.url_fh);
        record_sl.file_p = audit_fields(original.file_p);
        if (record_sl.file_p !== '') {
            const baseName = record_sl.file_p.split(PATH_SEPARATOR_REGEX).pop();
            if (baseName !== record_sl.file_p) record_sl.file_p = baseName;
        }
        // v1.3.9: чистка суффикса ДО сравнения со списком пользователя.
        // Раньше сравнение шло по «ff_1 (1).zip», а чистка выполнялась после:
        // файл незаслуженно обнулялся, история перекачивалась и Chrome
        // (overwrite при занятом имени) плодил дубли « (2)», « (3)»...
        const cleanedName = record_sl.file_p.replace(CLEAN_NUMBER_SUFFIX_REGEX, '');
        if (cleanedName !== record_sl.file_p) record_sl.file_p = cleanedName;
        if (arrFilePSet) {
            if (record_sl.file_p !== '' && !arrFilePSet.has(record_sl.file_p)) {
                record_sl.file_p = '';
                del_file_p++;
            }
        }
        record_sl.id_f = original.id_f || '';
        // v1.4.0: инвариант «файл есть ⟹ попытка успешна» (как в миграции)
        if (record_sl.s_att === '' && record_sl.file_p !== '') record_sl.s_att = 'ok';
        record_sl.need_upd = typeof original.need_upd === 'boolean' ? original.need_upd : computeNeedUpd(record_sl.s_att, record_sl.s_status, record_sl.date_upd);
        
        if (record_sl.file_p !== '') filePCounts.set(record_sl.file_p, (filePCounts.get(record_sl.file_p) || 0) + 1);
        entries.push({ oldKey, record: record_sl, original });
    }
    
    for (const { oldKey, record: record_sl, original } of entries) {
        if (record_sl.file_p !== '' && (filePCounts.get(record_sl.file_p) || 0) > 1) {
            record_sl.file_p = '';
            del_file_p++;
        }
        const upd_key = oldKey !== record_sl.url_s;
        if (upd_key) keyChanges.push({ oldKey, record: record_sl });
        else if (recordsDiffer(record_sl, original)) fieldChanges.push(record_sl);
    }
    
    // v1.4.1: ошибки записи больше не глотаются молча — потеря данных должна
    // оставлять след в консоли (квота, abort транзакции и т.п.)
    for (const record of fieldChanges) tx.store.put(record).catch(e => console.error('fix: ошибка записи:', record.url_s, e));
    for (const change of keyChanges) {
        try {
            const exist_new = await tx.store.get(change.record.url_s);
            if (exist_new) {
                const merged = new t_rec_sl();
                merged.url_s = change.record.url_s;
                const d_old = parseDate(change.record.date_upd);
                const d_new = parseDate(exist_new.date_upd);
                merged.date_upd = (d_old > d_new ? d_old : d_new).toISOString();
                merged.name = change.record.name || exist_new.name;
                merged.s_status = change.record.s_status || exist_new.s_status;
                // v1.4.0: домен попытки — приоритет непустому значению,
                // t_att — самый свежий
                merged.s_att = change.record.s_att || exist_new.s_att || '';
                merged.t_att = Math.max(Number(change.record.t_att) || 0, Number(exist_new.t_att) || 0);
                merged.url_fh = change.record.url_fh || exist_new.url_fh;
                merged.file_p = change.record.file_p || exist_new.file_p;
                merged.id_f = change.record.id_f || exist_new.id_f;
                merged.need_upd = change.record.need_upd || exist_new.need_upd || false;
                await tx.store.put(merged);
                await tx.store.delete(change.oldKey);
            } else {
                await tx.store.put(change.record);
                await tx.store.delete(change.oldKey);
            }
        } catch (e) { console.error('fix: ошибка обновления ключа:', change.oldKey, e); }
    }
    await tx.done;
    fsd_monitor.s_c = await countRecord();
    console.log('fix: готово. обновлено полей:', fieldChanges.length, 'ключей:', keyChanges.length, 'дубликатов file_p очищено:', del_file_p);
}

async function create_arr_sl(regim) {
    const db = await getDB();
    const array_sl = [];
    const tx = db.transaction(STORE_NAME, 'readonly');
    const index = tx.store.index('by_date_upd');
    for await (const cursor of index) {
        const v = cursor.value;
        if (!v) continue;
        if (regim === 0) {
            array_sl.push(v.url_s);
        } else if (regim === 1) {
            // v1.4.0: фильтр «Загрузить» — по домену попытки (s_att):
            // нет ссылки фикхуба; файл не скачан (кроме диагноза invalid —
            // повторный запрос ничего не изменит); помечено к перепроверке
            const needsUpdate = !v.url_fh || (!v.file_p && (v.s_att || '') !== 'invalid') || v.need_upd === true;
            if (needsUpdate) array_sl.push(v.url_s);
        }
        if (array_sl.length % STATUS_BATCH === 0) {
            fsd_monitor.fsd_status = 'load ' + array_sl.length;
            sendStatus();
        }
    }
    await tx.done;
    console.log('create_arr_sl: выбрано записей:', array_sl.length);
    return array_sl;
}

async function startQueue(array_sl) {
    // v1.3.9: повторный запуск во время активного прогона отклоняется —
    // раньше он перезаписывал очередь и сбрасывал index_sl, теряя хвост
    if (fsd_monitor.fsd_status === 'work' && !fsd_monitor.is_paused) {
        log('warn', 'bg', 'startQueue отклонён: прогон уже идёт');
        return;
    }
    resetRunStats(); // v1.3.8: статистика прогона — с чистого листа
    is_cancelled = false;
    fsd_monitor.is_paused = false;
    fsd_monitor.arr_sl = array_sl;
    fsd_monitor.fsd_status = 'work';
    fsd_monitor.index_sl = -1;
    currentlyProcessingUrl = null;
    currentlyProcessingStartedAt = 0;
    is_processing = false;
    pending_process_next = false;
    await saveQueueArr(array_sl);
    await persistAllState();
    ensureProcessNextAlarm();
    sendStatus();
    process_next();
}

async function process_next() {
    if (fsd_monitor.is_paused) {
        console.log('process_next: пауза активна, ожидаем resume');
        is_processing = false;
        await persistAllState();
        return;
    }
    if (is_processing) {
        pending_process_next = true;
        await persistRuntimeState();
        return;
    }
    is_processing = true;
    pending_process_next = false;
    const gen = ++_processGen; // v1.3.9: фиксируем поколение цикла
    clearScheduleNext();
    try {
        if (!fsd_monitor.arr_sl || fsd_monitor.arr_sl.length === 0) {
            fsd_monitor.fsd_status = 'free';
            fsd_monitor.index_sl = -1;
            sendStatus();
            return;
        }
        fsd_monitor.index_sl++;
        if (fsd_monitor.index_sl < fsd_monitor.arr_sl.length) {
            sendStatus();
            await processUrl(fsd_monitor.arr_sl[fsd_monitor.index_sl]);
        } else {
            fsd_monitor.fsd_status = 'free';
            fsd_monitor.index_sl = -1;
            fsd_monitor.arr_sl = [];
            await saveQueueArr([]);
            sendStatus();
            if (!is_cancelled) logRunSummary(); // v1.3.8: сводка вместо сотен строк ошибок
            console.log('обработка завершена');
        }
    } catch (e) {
        console.error('process_next error:', e);
    } finally {
        // v1.3.9: устаревшее поколение (зомби-ветка, убитая детектором
        // зависания или stop) не трогает флаги нового цикла обработки
        if (gen !== _processGen) return;
        is_processing = false;
        currentlyProcessingUrl = null;
        currentlyProcessingStartedAt = 0;
        await persistAllState();
        if (pending_process_next && !fsd_monitor.is_paused) {
            pending_process_next = false;
            await persistRuntimeState();
            process_next();
        }
    }
}

function scheduleNext() {
    if (fsd_monitor.flag_dwd || fsd_monitor.is_paused) return;
    if (nextTimeoutId) clearTimeout(nextTimeoutId);
    nextTimeoutId = setTimeout(() => {
        nextTimeoutId = null;
        process_next();
    }, S().PROCESS_NEXT_DELAY_MS);
}

function ensureProcessNextAlarm() {
    if (processAlarmActive) return;
    processAlarmActive = true;
    chrome.alarms.create(ALARM_PROCESS_NEXT, { delayInMinutes: 0.5 });
}

function clearScheduleNext() {
    if (nextTimeoutId) { clearTimeout(nextTimeoutId); nextTimeoutId = null; }
    processAlarmActive = false;
    chrome.alarms.clear(ALARM_PROCESS_NEXT).catch(() => {});
}

function finishDownloadStep() {
    if (fsd_monitor.flag_dwd) {
        fsd_monitor.flag_dwd = false;
        pumpDownloadQueue();
        process_next();
    }
}

async function getDownloadQueue() {
    if (_dlQueueCache) return _dlQueueCache;
    _dlQueueCache = await loadDownloadQueue();
    _dlQueueUrls = new Set(_dlQueueCache.map(item => item.url_s));
    return _dlQueueCache;
}

const DL_QUEUE_FLUSH_DELAY_MS = 1000;
let _dlQueueFlushTimer = null;
async function flushDownloadQueue() {
    if (_dlQueueFlushTimer) { clearTimeout(_dlQueueFlushTimer); _dlQueueFlushTimer = null; }
    if (_dlQueueCache) await saveDownloadQueue(_dlQueueCache);
}

async function enqueueDownload(url_s, url_fh) {
    const queue = await getDownloadQueue();
    if (_dlQueueUrls.has(url_s)) return;
    _dlQueueUrls.add(url_s);
    queue.push({ url_s, url_fh, enqueued_at: Date.now() });
    // v1.3.9: отложенный сброс очереди на диск — раньше запись жила только
    // в памяти до случайного flush и терялась при смерти service worker
    if (!_dlQueueFlushTimer) {
        _dlQueueFlushTimer = setTimeout(() => { _dlQueueFlushTimer = null; flushDownloadQueue(); }, DL_QUEUE_FLUSH_DELAY_MS);
    }
}

async function pumpDownloadQueue() {
    if (fsd_monitor.is_paused) { await flushDownloadQueue(); return; }
    const queue = await getDownloadQueue();
    let started = 0;
    while (queue.length > 0 && activeDownloadUrls.size < S().MAX_CONCURRENT_DOWNLOADS) {
        const item = queue.shift();
        _dlQueueUrls.delete(item.url_s);
        started++;
        await startDownloadInternal(item.url_s, item.url_fh, { persist: false });
    }
    await flushDownloadQueue();
    if (started > 0) await persistRuntimeState();
}

async function startDownloadInternal(url_s, url_fh, opts) {
    if (activeDownloadUrls.has(url_fh)) {
        console.log('startDownloadInternal: уже активна, пропуск:', url_fh);
        return;
    }
    activeDownloadUrls.add(url_fh);
    await startDownloadTimeout(url_s);
    if (!opts || opts.persist !== false) await persistRuntimeState();
    // v1.4.6: имя из URL работает только для прямых .zip-ссылок; кэш-ссылка
    // (fichub.net/cache/html/<id>) расширения в пути не имеет, поэтому
    // savedFileName вернёт '' и чистку имени делает onDeterminingFilename
    // через cleanFichubName
    launchDownload(url_fh, savedFileName(url_fh), async () => {
        activeDownloadUrls.delete(url_fh);
        closePendingDownload(url_s);
        persistRuntimeState();
        if (activeDownloadUrls.size === 0) {
            fsd_monitor.flag_dwd = false;
            scheduleNext();
        }
        pumpDownloadQueue();
    }, (downloadId) => {
        console.log('загрузка началась, id:', downloadId);
    });
}

async function add_sl(exp_rec, noDownload = false) {
    const record_sl = new t_rec_sl();
    record_sl.url_s = normalize(exp_rec.url_s || '');
    if (record_sl.url_s === '') {
        console.warn('add_sl: пустой URL, пропуск');
        fsd_monitor.flag_dwd = activeDownloadUrls.size > 0; // v1.3.9
        return;
    }
    const parsed_date = parseDate(exp_rec.date_upd);
    record_sl.date_upd = parsed_date.toISOString();
    // v1.4.0: s_status — только домен истории (сырой статус фикхаба).
    // Смешанные статусы из старых версий/бэкапов расщепляются:
    // 'timeout'/'not_found'/'invalid' едут в s_att, 'old' разворачивается
    // в 'ongoing' (дата обновления и так хранится в записи)
    const legacy = splitLegacyStatus(exp_rec.s_status || '');
    record_sl.s_status = legacy.s_status;
    record_sl.s_att = ATTEMPT_STATUSES.has(exp_rec.s_att) ? exp_rec.s_att : legacy.s_att;
    record_sl.t_att = Number(exp_rec.t_att) > 0 ? Number(exp_rec.t_att) : 0;
    record_sl.url_fh = exp_rec.url_fh || '';
    record_sl.name = buildFileName(record_sl.url_s);
    record_sl.file_p = exp_rec.file_p || '';
    record_sl.id_f = exp_rec.id_f || '';
    // предварительный расчёт (для reasons); финальный — перед put,
    // после того как ветки ниже могли изменить поля
    record_sl.need_upd = computeNeedUpd(record_sl.s_att, record_sl.s_status, record_sl.date_upd);

    const db = await getDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const exist_rec = (await tx.store.get(record_sl.url_s)) || new t_rec_sl();
    const exist_date = parseDate(exist_rec.date_upd);
    
    // v1.4.2: причины обновления — ТОЛЬКО новая дата обновления и пустые поля
    // в записи. Работа с hash_f убрана: хеш фикхаба динамический (регенерация
    // zip) и вызывал ложные срабатывания — «обновления» и перекачки без новых
    // глав. Изменения статуса/попытки без новых данных ловит ветка «touch» ниже.
    const reasons = [];
    if (parsed_date > exist_date) reasons.push('новая дата');
    if (record_sl.url_fh !== '' && exist_rec.url_fh === '') reasons.push('заполнен url_fh');
    if (record_sl.s_status !== '' && exist_rec.s_status === '') reasons.push('заполнен s_status');
    if (exist_rec.file_p === '') reasons.push('нет file_p');

    const needsUpdate = reasons.length > 0;
    if (needsUpdate) {
        _runStats.dbUpdated++; // v1.3.9: в сводку прогона вместо консольного шума
        log('debug', 'bg', 'add_sl: обновление ' + record_sl.url_s + ' — ' + reasons.join(', '));
    }
    
    if (!needsUpdate) {
        // «touch» — существенных изменений нет, но живая проверка фиксирует
        // факт попытки (s_att/t_att/need_upd) для UI и будущих политик; без
        // счётчика dbUpdated и без шума в логе
        if (record_sl.t_att > 0 && record_sl.t_att > (Number(exist_rec.t_att) || 0)) {
            exist_rec.s_att = record_sl.s_att;
            exist_rec.t_att = record_sl.t_att;
            exist_rec.need_upd = record_sl.need_upd;
            await tx.store.put(exist_rec);
        }
        await tx.done;
        // v1.3.9: не сбрасывать флаг загрузки, запущенной другим путём
        // (раньше add_url во время активной загрузки обнулял flag_dwd и
        // останавливал конвейер до keepalive)
        fsd_monitor.flag_dwd = activeDownloadUrls.size > 0;
        return;
    }
    
    // v1.4.2: раньше здесь было 5 веток с почти одинаковым кодом (new date /
    // new url / hashChanged / new status / new file) — осталось 2
    let needDownload = false;
    if (noDownload && exist_date.getTime() === 0) {
        console.log('upd db');
    } else if (parsed_date > exist_date) {
        if (!noDownload) { record_sl.file_p = ''; record_sl.id_f = ''; needDownload = true; }
        console.log('new date');
    } else {
        record_sl.file_p = exist_rec.file_p || record_sl.file_p; record_sl.id_f = exist_rec.id_f || record_sl.id_f;
        needDownload = !noDownload && (exist_rec.file_p === '');
        console.log(needDownload ? 'new file' : 'без перекачки');
    }
    // v1.4.0: инвариант «файл есть ⟹ попытка успешна» (как в миграции):
    // legacy-вход без s_att, но с восстановленным файлом — попытка была успешной
    if (record_sl.s_att === '' && record_sl.file_p !== '') record_sl.s_att = 'ok';
    // v1.4.0: финальный пересчёт — ветки выше могли изменить file_p/s_att;
    // need_upd всегда согласован с фактически записываемым состоянием
    record_sl.need_upd = computeNeedUpd(record_sl.s_att, record_sl.s_status, record_sl.date_upd);
    
    await tx.store.put(record_sl);
    await tx.done;
    
    if (record_sl.url_fh !== '' && needDownload) {
        if (activeDownloadUrls.size >= S().MAX_CONCURRENT_DOWNLOADS) {
            _runStats.dlQueued++; // v1.3.9: в сводку, не в консоль
            await enqueueDownload(record_sl.url_s, record_sl.url_fh);
        } else {
            _runStats.dlStarted++; // v1.3.9
            await startDownloadInternal(record_sl.url_s, record_sl.url_fh);
        }
        fsd_monitor.flag_dwd = true;
    } else {
        // v1.3.9: флаг живёт, пока есть активные загрузки
        fsd_monitor.flag_dwd = activeDownloadUrls.size > 0;
    }
}

async function handleDownloadComplete(delta, dwd) {
    const downloadItem = dwd[0];
    downloadResumeAttempts.delete(delta.id);
    activeDownloadUrls.delete(downloadItem.url);

    let rec = null;
    let invalid = false;
    // v1.3.9: чтение и запись записи в одной транзакции — read-modify-write
    // больше не гоняется с add_sl; пустой filename не затирает известный file_p
    const db = await getDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    rec = await tx.store.index('by_url_fh').get(downloadItem.url);
    if (rec) {
        const expectHtml = !!(rec.url_fh && rec.url_fh.includes('/cache/html/'));
        const validation = validateDownloadedFile(downloadItem, S(), { expectHtml });
        if (!validation.valid) {
            log('warn', 'bg', 'валидация не пройдена для ' + rec.url_s + ': ' + validation.reason, validation);
            // v1.4.0: невалидный файл — домен попытки (s_att='invalid'),
            // статус истории не трогаем; файл-мусор удалён ниже — обнуляем
            // ссылки на него
            rec.s_att = 'invalid';
            rec.t_att = Date.now();
            rec.file_p = '';
            rec.id_f = '';
            rec.need_upd = false; // v1.3.7: invalid не должен переспрашиваться
            invalid = true;
        } else {
            const baseName = (downloadItem.filename || '').split(PATH_SEPARATOR_REGEX).pop();
            // v1.3.9: пустой filename не затирает file_p
            // v1.4.6: имя вычищается детерминированно — из серверного имени
            // отрезается хвост -<cacheId>, где cacheId — последний сегмент
            // url_fh (fichub.net/cache/html/<id>). Ровно то же имя, что
            // onDeterminingFilename пишет на диск, поэтому file_p совпадает
            // с файлом в «Загрузках»
            if (baseName) {
                const cleaned = cleanFichubName(baseName, downloadItem.url);
                rec.file_p = cleaned || baseName;
            }
            rec.id_f = delta.id;
            // v1.4.0: успешная загрузка — попытка ok; need_upd согласован
            // (раньше после invalid→ok флаг навсегда оставался false)
            rec.s_att = 'ok';
            rec.t_att = Date.now();
            rec.need_upd = computeNeedUpd('ok', rec.s_status, rec.date_upd);
        }
        await tx.store.put(rec);
    }
    await tx.done;

    if (rec) {
        await closePendingDownload(rec.url_s);
        if (invalid) {
            try { await chrome.downloads.removeFile(delta.id); } catch (e) { log('debug', 'bg', 'не удалось удалить невалидный файл', e); }
            try { await chrome.downloads.erase({ id: delta.id }); } catch (e) { log('debug', 'bg', 'не удалось удалить запись из истории загрузок', e); }
            fsd_monitor.c_e_s++;
            await bumpMetric('total_invalid_files');
        } else {
            fsd_monitor.c_u_s++;
            _dlFailStreak = 0; // v1.4.6: успешная загрузка сбрасывает бэкофф
            await bumpMetric('total_downloads_completed');
            log('info', 'bg', 'загрузка завершена: ' + (rec.file_p || rec.url_s));
        }
    }
    await persistRuntimeState();
    finishDownloadStep();
}

async function handleDownloadInterrupted(delta, dwd) {
    const attempts = (downloadResumeAttempts.get(delta.id) || 0) + 1;
    downloadResumeAttempts.set(delta.id, attempts);
    await bumpMetric('total_downloads_interrupted');
    await bumpMetric('total_resume_attempts');
    await persistRuntimeState();
    
    const errorCode = delta.error && delta.error.current;
    const permanentError = errorCode && PERMANENT_DL_ERRORS.has(errorCode);
    const notFoundError = errorCode === 'FILE_NOT_FOUND';
    
    if (permanentError || notFoundError || attempts > MAX_RESUME_ATTEMPTS) {
        console.error(permanentError || notFoundError ? 'постоянная ошибка загрузки (' + errorCode + '), resume не нужен:' : 'превышен лимит resume для:', delta.id);
        downloadResumeAttempts.delete(delta.id);
        activeDownloadUrls.delete(dwd[0].url);
        const rec = await getRecordByDownloadUrl(dwd[0].url);
        if (rec) {
            // v1.4.0: ошибка загрузки — домен попытки; статус истории цел
            rec.s_att = notFoundError ? 'not_found' : 'timeout';
            rec.t_att = Date.now();
            rec.need_upd = true; // v1.3.7: ошибка загрузки — перепроверить
            await putRecord(rec);
            await closePendingDownload(rec.url_s);
        }
        await bumpMetric(notFoundError ? 'total_urls_not_found' : 'total_urls_timeout');
        try { await chrome.downloads.erase({ id: delta.id }); } catch (e) { log('debug', 'bg', 'не удалось удалить запись из истории загрузок', e); }
        await persistRuntimeState();
        // v1.4.6: бэкофф по подряд падающим загрузкам — раньше следующий URL
        // стартовал мгновенно и тоже падал (шторм SERVER_FAILED при 429 на
        // стороне кэша фикхаба). Пауза растёт: 30с, 60с, 120с … до 10 мин;
        // успешная загрузка сбрасывает счётчик. Пауза через alarm — в MV3
        // setTimeout живёт недольше service worker'а
        _dlFailStreak++;
        const dlDelayMs = Math.min(DL_FAIL_BASE_DELAY_MS * Math.pow(2, _dlFailStreak - 1), DL_FAIL_MAX_DELAY_MS);
        if (_dlFailStreak >= 2) {
            console.warn('ошибок загрузки подряд:', _dlFailStreak, '— пауза', Math.round(dlDelayMs / 1000), 'сек перед продолжением');
            (async () => {
                await alarmDelay(ALARM_DL_BACKOFF, dlDelayMs);
                finishDownloadStep();
            })();
        } else {
            finishDownloadStep();
        }
        return;
    }
    
    console.log('перезапуск загрузки, попытка', attempts, 'id:', delta.id);
    await chrome.alarms.create(ALARM_RESUME_DL_PREFIX + delta.id, { delayInMinutes: 0.5 });
}

async function resumeDownload(downloadId) {
    try { await chrome.downloads.cancel(downloadId); } catch (e) { /* уже завершена/отменена */ }
    const dwd = await chrome.downloads.search({ id: downloadId });
    if (!Array.isArray(dwd) || dwd.length === 0) return;
    const url = dwd[0].url;
    const attempts = downloadResumeAttempts.get(downloadId) || 1;
    const rec = await getRecordByDownloadUrl(url);
    downloadResumeAttempts.delete(downloadId);
    activeDownloadUrls.delete(url);
    
    if (!rec || !rec.url_fh) { finishDownloadStep(); return; }
    
    await startDownloadTimeout(rec.url_s); // v1.3.7: свежий watchdog
    // v1.4.3: повторная загрузка тоже сохраняется под чистым именем —
    // раньше шла мимо launchDownload и порождала дубли « (N)» на диске
    launchDownload(rec.url_fh, savedFileName(rec.url_fh), () => {
        finishDownloadStep();
    }, (newDownloadId) => {
        rec.id_f = newDownloadId;
        putRecord(rec).catch(e => console.error('updateRecord:', e));
        downloadResumeAttempts.set(newDownloadId, attempts);
        activeDownloadUrls.add(rec.url_fh);
        persistRuntimeState();
    });
}

// v1.4.6: детерминированная зачистка динамического хвоста фикхаба. Хвост
// в серверном имени всегда равен последнему сегменту url_fh:
// fichub.net/cache/html/qkov262v → Evangelion_Reprise-...-qkov262v.zip →
// Evangelion_Reprise-....zip. Раньше savedFileName() требовал ".zip" в пути
// url_fh, а кэш-ссылка расширения не имеет — параметр filename никогда не
// передавался, и Chrome сохранял файл с серверным именем и хвостом.
function cleanFichubName(suggestedName, url) {
    if (!suggestedName || typeof suggestedName !== 'string') return '';
    let cacheId = '';
    try {
        const segs = new URL(url).pathname.split('/').filter(Boolean);
        cacheId = segs.length ? decodeURIComponent(segs[segs.length - 1]) : '';
    } catch (e) { return suggestedName; }
    if (!cacheId || !/\.zip$/i.test(suggestedName)) return suggestedName;
    const base = suggestedName.slice(0, -4);
    const tail = '-' + cacheId;
    if (base.length > tail.length && base.toLowerCase().endsWith(tail.toLowerCase())) {
        return base.slice(0, base.length - tail.length) + '.zip';
    }
    console.log('onDeterminingFilename: хвост не совпал с id кэша, имя оставлено:', suggestedName);
    return suggestedName;
}

// v1.4.6: слушатель обязан регистрироваться синхронно на верхнем уровне
// service worker — при пробуждении SW выживают только синхронные слушатели.
// Переопределяет имя ДО записи файла на диск, независимо от Content-Disposition.
if (chrome.downloads.onDeterminingFilename) {
    chrome.downloads.onDeterminingFilename.addListener(function (downloadItem, suggest) {
        try {
            if (!downloadItem || !downloadItem.url || new URL(downloadItem.url).hostname !== FICHUB_HOST) return;
            const suggested = (downloadItem.filename || '').split(PATH_SEPARATOR_REGEX).pop();
            const cleaned = cleanFichubName(suggested, downloadItem.url);
            if (cleaned && cleaned !== suggested) {
                suggest({ filename: cleaned, conflictAction: 'overwrite' });
            }
        } catch (e) { /* имя не изменено — сработает стандартное сохранение */ }
    });
}

chrome.downloads.onChanged.addListener(async function (delta) {
    if (!delta.state) return;
    const dwd = await chrome.downloads.search({ id: delta.id });
    if (!Array.isArray(dwd) || dwd.length === 0) return;
    try {
        const host = new URL(dwd[0].url).hostname;
        if (host !== FICHUB_HOST) return;
        if (delta.state.current === 'complete') await handleDownloadComplete(delta, dwd);
        else if (delta.state.current === 'interrupted') await handleDownloadInterrupted(delta, dwd);
    } catch (e) { console.log('не удалось разобрать URL:', e); }
});

async function reattachPendingDownloads() {
    try {
        const downloads = await chrome.downloads.search({ state: 'in_progress' });
        let reattached = 0;
        for (const d of downloads) {
            try {
                const host = new URL(d.url).hostname;
                if (host !== FICHUB_HOST) continue;
                const rec = await getRecordByDownloadUrl(d.url);
                if (!rec || !rec.url_s) continue;
                const normalizedUrl = normalize(rec.url_s);
                if (pendingDownloadTimeouts.has(normalizedUrl)) {
                    await chrome.alarms.clear(ALARM_DOWNLOAD_TIMEOUT_PREFIX + normalizedUrl);
                } else {
                    pendingDownloadTimeouts.add(normalizedUrl);
                }
                activeDownloadUrls.add(d.url);
                // v1.3.7: исправлен NaN при вычислении elapsed
                const elapsed = d.startTime ? (Date.now() - new Date(d.startTime).getTime()) : 0;
                const remaining = Math.max(S().DOWNLOAD_TIMEOUT_MS - elapsed, 60000);
                await chrome.alarms.create(ALARM_DOWNLOAD_TIMEOUT_PREFIX + normalizedUrl, { delayInMinutes: Math.max(remaining / 60000, 1) });
                reattached++;
            } catch (e) { /* skip invalid downloads */ }
        }
        if (reattached > 0) {
            console.log('reattachPendingDownloads: переподключено загрузок:', reattached);
            await persistRuntimeState();
        }
    } catch (e) { console.warn('reattachPendingDownloads error:', e); }
}

async function resumeProcessingIfNeeded() {
    if (currentlyProcessingUrl) {
        console.warn('resumeProcessingIfNeeded: SW прерван при обработке URL, помечаем как timeout:', currentlyProcessingUrl);
        try {
            await markErrorRecord(currentlyProcessingUrl, false);
            await saveFetchState(currentlyProcessingUrl, null);
        } catch (e) { console.error('resumeProcessingIfNeeded: ошибка пометки timeout:', e); }
        currentlyProcessingUrl = null;
        currentlyProcessingStartedAt = 0;
        is_processing = false;
        fsd_monitor.flag_dwd = false;
        await bumpMetric('total_urls_timeout');
    }
    await reattachPendingDownloads();
    const alarms = await chrome.alarms.getAll();
    await Promise.all(alarms.filter(a => a.name.startsWith(ALARM_API_BACKOFF_PREFIX)).map(a => chrome.alarms.clear(a.name)));
    
    if (is_cancelled || fsd_monitor.is_paused) return;
    
    if (fsd_monitor.fsd_status === 'work' && fsd_monitor.arr_sl && fsd_monitor.arr_sl.length > 0) {
        is_processing = false;
        pending_process_next = false;
        console.log('resumeProcessingIfNeeded: возобновление обработки, index_sl=', fsd_monitor.index_sl, 'из', fsd_monitor.arr_sl.length - 1);
        ensureProcessNextAlarm();
        process_next();
    } else if (fsd_monitor.flag_dwd) {
        console.log('resumeProcessingIfNeeded: ожидаем завершения активной загрузки');
    } else {
        console.log('resumeProcessingIfNeeded: активной обработки нет');
    }
    await pumpDownloadQueue();
}

async function runAutoCheck() {
    const settings = S();
    if (!settings.AUTO_CHECK_ENABLED || fsd_monitor.fsd_status === 'work' || is_processing || fsd_monitor.is_paused) return;
    try {
        const db = await getDB();
        const array_sl = [];
        const tx = db.transaction(STORE_NAME, 'readonly');
        const index = tx.store.index('by_date_upd');
        // v1.4.0: инверсия исправлена и починен сам курсор. Цель
        // автопроверки — новые главы АКТИВНЫХ ongoing-историй. Раньше
        // (v1.3.7–v1.3.9) нижняя граница читалась как верхняя И вызов
        // index.lowerBound(...) не существует в обёртке idb — автопроверка
        // падала с TypeError при каждом срабатывании и не работала никогда.
        // Теперь: полный проход индекса с фильтром свежести на месте.
        const cutoffMs = Date.now() - FIVE_YEARS_MS;
        for await (const cursor of index) {
            const v = cursor.value;
            if (!v) continue;
            if (v.s_status !== 'ongoing') continue;
            // дата неизвестна или старше 5 лет — заброшена, не теребим
            // каждые 24ч; её перепроверит ручная «Загрузить»/«проверить все»
            const upd = parseDate(v.date_upd);
            if (Number(upd) === 0 || Number(upd) < cutoffMs) continue;
            // мёртвые ссылки и битые файлы — тоже не автопроверка
            const att = v.s_att || '';
            if (att === 'not_found' || att === 'invalid') continue;
            array_sl.push(v.url_s);
        }
        await tx.done;
        log('info', 'bg', 'auto-check: выбрано активных ongoing-историй: ' + array_sl.length);
        if (array_sl.length === 0) return;
        await startQueue(array_sl);
    } catch (e) { log('error', 'bg', 'auto-check: ошибка', e); }
}

async function setupAutoCheckAlarm() {
    await chrome.alarms.clear(ALARM_AUTO_CHECK);
    const settings = S();
    if (!settings.AUTO_CHECK_ENABLED) return;
    const hours = settings.AUTO_CHECK_INTERVAL_HOURS || 24;
    if (hours <= 0) return;
    const periodMinutes = hours * 60;
    await chrome.alarms.create(ALARM_AUTO_CHECK, { periodInMinutes: Math.max(periodMinutes, 1) });
    log('info', 'bg', 'auto-check: alarm установлен, interval=' + hours + 'ч');
}

function hasActiveWork() { return fsd_monitor.fsd_status === 'work' || activeDownloadUrls.size > 0; }

async function manageKeepalive() {
    try {
        if (hasActiveWork()) {
            if (!keepaliveActive) {
                keepaliveActive = true;
                await chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: Math.max(S().KEEPALIVE_PERIOD_MIN, 0.5) });
            }
        } else if (keepaliveActive) {
            keepaliveActive = false;
            await chrome.alarms.clear(ALARM_KEEPALIVE);
        }
    } catch (e) { console.warn('manageKeepalive error:', e); }
}

const DATES_ISO_MIGRATED_KEY = 'fsd_dates_iso_migrated';
async function normalizeDatesIfNeeded() {
    try {
        // v1.3.9: полный скан БД при каждом пробуждении SW не нужен —
        // все записиные пути уже пишут ISO; миграция выполняется один раз
        const flag = await chrome.storage.local.get(DATES_ISO_MIGRATED_KEY);
        if (flag[DATES_ISO_MIGRATED_KEY]) return;
        const db = await getDB();
        const tx = db.transaction(STORE_NAME, 'readwrite');
        let converted = 0;
        for await (const cursor of tx.store) {
            const v = cursor.value;
            if (v && v.date_upd instanceof Date) {
                v.date_upd = v.date_upd.toISOString();
                await cursor.update(v);
                converted++;
            }
        }
        await tx.done;
        await chrome.storage.local.set({ [DATES_ISO_MIGRATED_KEY]: true });
        if (converted > 0) console.log('миграция date_upd → ISO: преобразовано записей:', converted);
    } catch (e) { console.warn('миграция date_upd error:', e); }
}

// v1.4.0: одноразовая миграция разделения доменов статуса. До v1.4.0
// s_status смешивал статус истории и статус попытки; теперь:
//   - 'timeout'/'not_found'/'invalid' переезжают в s_att (s_status → ''),
//     история не считается потерянной — её вернёт следующий успешный ответ
//     API (need_upd это гарантирует)
//   - эвристика 'old' разворачивается в 'ongoing': «заброшенность» больше
//     не хранимое состояние, а вывод из date_upd на лету
//   - записям с file_p и без статуса попытки присваивается s_att='ok'
//     (файл на диске есть — попытка была успешной)
const STATUS_SPLIT_MIGRATED_KEY = 'fsd_status_split_migrated';
async function migrateStatusSplitIfNeeded() {
    try {
        const flag = await chrome.storage.local.get(STATUS_SPLIT_MIGRATED_KEY);
        if (flag[STATUS_SPLIT_MIGRATED_KEY]) return;
        const db = await getDB();
        const tx = db.transaction(STORE_NAME, 'readwrite');
        let converted = 0;
        for await (const cursor of tx.store) {
            const v = cursor.value;
            if (!v) continue;
            const legacy = splitLegacyStatus(v.s_status || '');
            let s_status = legacy.s_status;
            let s_att = ATTEMPT_STATUSES.has(v.s_att) ? v.s_att : legacy.s_att;
            if (s_att === '' && v.file_p !== '') s_att = 'ok';
            // need_upd — функция от домена попытки: расщепление обязано
            // пересчитать флаг (например, свежая ongoing с need_upd=false
            // иначе навсегда выпала бы из «Загрузить» и автопроверки)
            const need_upd = computeNeedUpd(s_att, s_status, v.date_upd);
            let changed = s_status !== (v.s_status || '') || s_att !== (v.s_att || '')
                || v.need_upd !== need_upd;
            if (v.t_att === undefined) changed = true;
            if (changed) {
                v.s_status = s_status;
                v.s_att = s_att;
                if (typeof v.t_att !== 'number' || !Number.isFinite(v.t_att)) v.t_att = 0;
                v.need_upd = need_upd;
                await cursor.update(v);
                converted++;
            }
        }
        await tx.done;
        await chrome.storage.local.set({ [STATUS_SPLIT_MIGRATED_KEY]: true });
        if (converted > 0) log('info', 'bg', 'миграция v1.4.0: разделение статусов (история/попытка), записей: ' + converted);
    } catch (e) { console.warn('migrateStatusSplit error:', e); }
}

const NEED_UPD_MIGRATED_KEY = 'fsd_need_upd_migrated';
async function migrateNeedUpdIfNeeded() {
    try {
        const res = await chrome.storage.local.get(NEED_UPD_MIGRATED_KEY);
        if (res[NEED_UPD_MIGRATED_KEY]) return;
        const db = await getDB();
        const tx = db.transaction(STORE_NAME, 'readwrite');
        let updated = 0;
        for await (const cursor of tx.store) {
            const v = cursor.value;
            if (v && typeof v.need_upd !== 'boolean') {
                v.need_upd = computeNeedUpd(v.s_att, v.s_status, v.date_upd);
                await cursor.update(v);
                updated++;
            }
        }
        await tx.done;
        await chrome.storage.local.set({ [NEED_UPD_MIGRATED_KEY]: true });
        console.log('migrateNeedUpd: обновлено записей:', updated);
    } catch (e) { console.warn('migrateNeedUpd error:', e); }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === ALARM_KEEPALIVE) {
        if (!hasActiveWork()) { await manageKeepalive(); return; }
        // v1.3.9: порог зависания не короче максимального 429-бэкоффа —
        // легитимное ожидание не считается «застреванием» (в связке с
        // heartbeat в fetchEpubApi)
        const stuckThresholdMs = Math.max(STUCK_PROCESSING_THRESHOLD_MS, S().API_429_MAX_DELAY_MS + 60000);
        if (currentlyProcessingUrl && currentlyProcessingStartedAt && (Date.now() - currentlyProcessingStartedAt) > stuckThresholdMs) {
            console.warn('KEEPALIVE: обнаружена застрявшая обработка, помечаем как timeout:', currentlyProcessingUrl);
            try {
                await markErrorRecord(currentlyProcessingUrl, false);
                await saveFetchState(currentlyProcessingUrl, null);
            } catch (e) { console.error('KEEPALIVE: ошибка пометки timeout:', e); }
            currentlyProcessingUrl = null;
            currentlyProcessingStartedAt = 0;
            is_processing = false;
            fsd_monitor.flag_dwd = false;
            await bumpMetric('total_urls_timeout');
            await persistRuntimeState();
            if (!fsd_monitor.is_paused) process_next();
        }
        if (!is_processing && !is_cancelled && !fsd_monitor.is_paused && !fsd_monitor.flag_dwd && fsd_monitor.fsd_status === 'work' && fsd_monitor.arr_sl && fsd_monitor.arr_sl.length > 0 && fsd_monitor.index_sl < fsd_monitor.arr_sl.length - 1) {
            _kaIdleCount++; // v1.3.8: лог — первое срабатывание и каждое 10-е
            if (_kaIdleCount === 1 || _kaIdleCount % 10 === 0) console.log('KEEPALIVE: обнаружен простой обработки, продолжаем (срабатываний:', _kaIdleCount + ')');
            process_next();
        }
        await pumpDownloadQueue();
        return;
    }
    if (alarm.name === ALARM_PROCESS_NEXT) {
        processAlarmActive = false;
        if (!nextTimeoutId && !is_processing && !fsd_monitor.flag_dwd && !fsd_monitor.is_paused) {
            console.log('ALARM PROCESS_NEXT: backup-возобновление обработки');
            process_next();
        }
        if (fsd_monitor.fsd_status === 'work' && !fsd_monitor.is_paused) ensureProcessNextAlarm();
        return;
    }
    if (alarm.name === ALARM_AUTO_CHECK) {
        log('info', 'bg', 'auto-check: запуск фоновой проверки ongoing-историй');
        runAutoCheck();
        return;
    }
    if (alarm.name.startsWith(ALARM_RESUME_DL_PREFIX)) {
        const id = Number(alarm.name.slice(ALARM_RESUME_DL_PREFIX.length));
        if (Number.isFinite(id)) await resumeDownload(id);
        return;
    }
    if (alarm.name.startsWith(ALARM_DOWNLOAD_TIMEOUT_PREFIX)) {
        const url = alarm.name.slice(ALARM_DOWNLOAD_TIMEOUT_PREFIX.length);
        if (pendingDownloadTimeouts.has(url)) {
            console.warn('таймаут загрузки (alarm):', url);
            pendingDownloadTimeouts.delete(url);
            try {
                const rec = await getRecord(url);
                if (rec && rec.url_fh) {
                    activeDownloadUrls.delete(rec.url_fh);
                    const stalled = await chrome.downloads.search({ url: rec.url_fh, state: 'in_progress' });
                    for (const d of stalled) {
                        downloadResumeAttempts.delete(d.id);
                        try { await chrome.downloads.cancel(d.id); } catch (e) { /* уже неактивна */ }
                        try { await chrome.downloads.erase({ id: d.id }); } catch (e) { /* не критично */ }
                    }
                }
            } catch (e) { console.warn('таймаут: не удалось расчистить зависшие загрузки:', e); }
            await persistRuntimeState();
            finishDownloadStep();
        }
        return;
    }
});

chrome.runtime.onMessage.addListener(function (mess, sender, sendResponse) {
    if (!mess || !mess.type_mess) return false;
    if (mess.type_mess === 'get_settings') {
        sendResponse({ ok: true, settings: S() });
        return false;
    }
    (async function () {
        try {
            switch (mess.type_mess) {
                case 'q_status': sendStatus(); break;
                case 'run': await startQueue(await create_arr_sl(mess.regim)); break;
                case 'add_url': await handleAddUrl(mess); break;
                case 'add_urls': await handleAddUrls(mess); break;
                case 'pause':
                    fsd_monitor.is_paused = true;
                    clearScheduleNext();
                    await persistAllState();
                    sendStatus();
                    break;
                case 'resume':
                    fsd_monitor.is_paused = false;
                    await persistAllState();
                    sendStatus();
                    ensureProcessNextAlarm();
                    if (!is_processing) process_next();
                    await pumpDownloadQueue();
                    break;
                case 'stop':
                    is_cancelled = true;
                    _processGen++; // v1.3.9: все висящие ветки обработки — устаревшие
                    if (_dlQueueFlushTimer) { clearTimeout(_dlQueueFlushTimer); _dlQueueFlushTimer = null; }
                    _kaIdleCount = 0; // v1.3.9
                    // v1.3.7: разрешаем все висящие ожидания, чтобы fetchEpubApi мог завершиться
                    for (const [name, resolve] of pendingAlarmWaits.entries()) {
                        resolve({ kind: 'cancelled' });
                        pendingAlarmWaits.delete(name);
                    }
                    fsd_monitor = new t_monitor();
                    is_processing = false;
                    pending_process_next = false;
                    currentlyProcessingUrl = null;
                    currentlyProcessingStartedAt = 0;
                    downloadResumeAttempts.clear();
                    pendingDownloadTimeouts.clear();
                    activeDownloadUrls.clear();
                    _dlQueueCache = null;
                    _dlQueueUrls.clear();
                    clearScheduleNext();
                    keepaliveActive = false;
                    {
                        const alarms = await chrome.alarms.getAll();
                        await Promise.all(alarms.filter(a => a.name.startsWith('fsd_')).map(a => chrome.alarms.clear(a.name)));
                    }
                    await clearAllState();
                    sendStatus();
                    break;
                case 'fix':
                    // v1.3.9: fix работает по снапшоту БД и гонялся с активными
                    // загрузками, затирая свежие file_p — теперь только в простое
                    if (fsd_monitor.fsd_status === 'work' || is_processing || activeDownloadUrls.size > 0) {
                        log('warn', 'bg', 'fix отклонён: сначала дождитесь завершения обработки и загрузок');
                        break;
                    }
                    await fix(mess.arr_file_p);
                    sendStatus();
                    break;
                case 'read story':
                    chrome.tabs.create({ url: chrome.runtime.getURL('visual.html'), active: false });
                    break;
                case 'save_sl': case 'save_dl': case 'JSON_file': case 'csv_file': {
                    const msgType = { save_sl: 'sl_file', save_dl: 'dl_file', JSON_file: 'JSON_file', csv_file: 'csv_file' }[mess.type_mess];
                    chrome.tabs.create({ url: chrome.runtime.getURL('save.html'), active: false }, function (tab) {
                        chrome.tabs.onUpdated.addListener(function listener(tabId, info) {
                            if (tabId === tab.id && info.status === 'complete') {
                                chrome.tabs.onUpdated.removeListener(listener);
                                chrome.tabs.sendMessage(tab.id, { type_mess: msgType });
                            }
                        });
                    });
                    break;
                }
                case 'reset_metrics':
                    await saveMetrics({ ...DEFAULT_METRICS });
                    sendStatus();
                    log('info', 'bg', 'метрики сброшены');
                    break;
                case 'update_settings':
                    if (mess.settings && typeof mess.settings === 'object') {
                        // v1.3.9: настройки уже сохранены страницей options — повторный
                        // saveSettings убран (была двойная запись и два события
                        // storage.onChanged); здесь только кэш и пересоздание alarms
                        await refreshSettingsCache();
                        await setupAutoCheckAlarm();
                        keepaliveActive = false;
                        await manageKeepalive();
                        sendStatus();
                        log('info', 'bg', 'настройки обновлены');
                    }
                    break;
                case 'clear_log':
                    await clearLog();
                    log('info', 'bg', 'лог очищен пользователем');
                    break;
                case 'trigger_auto_check':
                    log('info', 'bg', 'auto-check: ручной запуск');
                    runAutoCheck();
                    break;
                default: console.log('неизвестное сообщение:', mess.type_mess); break;
            }
        } catch (e) {
            console.error('Ошибка в обработчике сообщений:', e);
            log('error', 'bg', 'onMessage error', e);
            fsd_monitor.flag_dwd = false;
            scheduleNext();
        }
        sendStatus();
    })();
    return false;
});

// v1.4.3: общий хвост handleAddUrl/handleAddUrls — счётчик записей,
// сброс очереди, сохранение состояния и продолжение конвейера
async function finalizeAdd() {
    fsd_monitor.s_c = await countRecord();
    await flushDownloadQueue();
    await persistAllState();
    scheduleNext();
}

async function handleAddUrl(mess) {
    let exp = mess.exp_rec;
    if (!exp || !exp.url_s) {
        if (mess.url_s && mess.url_s !== '') {
            exp = { url_s: mess.url_s, url_fh: mess.url_f || '', s_status: mess.s_status || '', date_upd: mess.date_upd || new Date(0).toISOString() };
        } else {
            console.warn('add_url: нет данных');
            fsd_monitor.flag_dwd = false;
            await persistRuntimeState();
            scheduleNext();
            return;
        }
    }
    await add_sl(exp, mess.noDownload || false);
    await finalizeAdd();
}

async function handleAddUrls(mess) {
    const arr = Array.isArray(mess.arr) ? mess.arr : [];
    let processed = 0;
    for (const exp of arr) {
        if (!exp || !exp.url_s) continue;
        await add_sl(exp, mess.noDownload || false);
        processed++;
    }
    log('info', 'bg', 'add_urls: обработано записей: ' + processed);
    await finalizeAdd();
}

chrome.runtime.onStartup.addListener(async () => { console.log('onStartup: браузер запущен, инициализация SW'); await init(); });
chrome.runtime.onInstalled.addListener(async (details) => {
    console.log('onInstalled:', details.reason);
    // v1.4.0: resetInvalidStatuses убран — он сбрасывал диагноз invalid при
    // КАЖДОМ обновлении расширения; теперь invalid живёт в s_att и не
    // переспрашивается, пока пользователь не запустит «проверить все»
    await init();
});

let initialized = false;
async function init() {
    if (initialized) return;
    initialized = true;
    try {
        await refreshSettingsCache();
        log('info', 'bg', 'SW init start, settings loaded');
        await restoreAllState();
        await setupAutoCheckAlarm();
        await normalizeDatesIfNeeded();
        await migrateStatusSplitIfNeeded(); // v1.4.0: до пересчёта need_upd — split даёт s_att
        await migrateNeedUpdIfNeeded(); // v1.3.7
        await updateMetrics(m => { m.sw_restarts++; m.last_sw_start = Date.now(); return m; });
        await resumeProcessingIfNeeded();
        await manageKeepalive();
        log('info', 'bg', 'SW инициализирован');
    } catch (e) {
        log('error', 'bg', 'SW init error', e);
        console.error('SW init error:', e);
    }
}
init();