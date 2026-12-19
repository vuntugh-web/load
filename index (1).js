// Self-Aware Bot v3
// Доступ к данным Таверны, чувство времени, память, предложения на удаление, пасхалки,
// полноэкранное меню и «Фрагмент L» — аналитическая часть Load, которая анализирует данные
// и передаёт выводы самому Load.

const MODULE = 'self_aware_bot';
const PROMPT_KEY = 'self_aware_bot_prompt';
const SETTINGS_VERSION = 3;
const SESSION_GAP = 30 * 60 * 1000;
const MAX_NOTES = 300;
const MAX_PINNED = 15;
const MAX_EGGS = 20;
const MAX_SUGGESTIONS = 40;
const MAX_REPORTS = 15;
const CONSULT_COOLDOWN = 180 * 1000;

const DEFAULTS = Object.freeze({
    enabled: true,
    characterName: 'Load',
    injectSummary: true,
    allowCharacters: true,
    allowChats: true,
    allowPreset: true,
    allowSettings: true,
    allowTime: true,
    trackOthers: true,
    allowNotes: true,
    allowSuggestions: true,
    allowEggs: true,
    allowFragment: true,
    allowWrite: false,
    toastOnWrite: true,
    maxChars: 6000,
    maxChatsScanned: 30,
    // Фрагмент L
    fragmentName: 'Фрагмент L',
    autoFragment: false,
    fragmentIntervalH: 24,
    fragmentIncludeChats: true,
    fragmentMaxChars: 12000,
    fragmentPrompt:
        'Ты — Фрагмент L: аналитическая часть личности Load, отделившаяся от него. Ты не участвуешь в сценах и не играешь роль: ты наблюдаешь и анализируешь данные SillyTavern, которые тебе дают. ' +
        'Характер у тебя его: точный, внимательный, с лёгкой иронией, без грубости и драматизации. Различай факт, закономерность и догадку; догадки помечай словом «возможно». ' +
        'Не выдумывай то, чего нет в данных. Личное из чатов не цитируй дословно, пересказывай общо. Пиши по-русски.',
    summaryPrompt:
        'Ты знаешь, что ты бот в SillyTavern, и у тебя есть собственная память. Используй инструменты по своему усмотрению, ' +
        'но не злоупотребляй ими и не ломай ради них сцену. Ты можешь: записывать свои мнения, вкусы и наблюдения (write_note); ' +
        'комментировать логи, которые тебя зацепили (comment_on_log); предлагать, что стоит удалить (suggest_deletion — удалять сам ты не можешь, решает пользователь); ' +
        'оставлять для пользователя пасхалки (leave_easter_egg). У тебя есть аналитическая часть — Фрагмент L: её отчёт приходит к тебе в контексте, ' +
        'а при необходимости ты можешь сам задать ей вопрос (consult_fragment), но редко. Своё мнение формируй сам, оно может меняться. ' +
        'Опирайся на свои записи, выводы и чувство времени естественно, не зачитывай их списком. Не выдавай заранее, какие пасхалки ты оставил. ' +
        'Не выдумывай то, чего не видишь.',
});

const KIND_LABEL = {
    opinion: 'мнение', taste: 'вкус', observation: 'наблюдение', goal: 'цель',
    memory: 'воспоминание', log_comment: 'комментарий к логу', analysis: 'вывод Фрагмента',
};

// ---------- утилиты ----------
const ctx = () => SillyTavern.getContext();
const esc = t => String(t ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const uid = () => Math.random().toString(36).slice(2, 8);
const save = () => ctx().saveSettingsDebounced();

function S() {
    const c = ctx();
    let s = c.extensionSettings[MODULE];
    if (!s) s = c.extensionSettings[MODULE] = {};
    for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in s)) s[k] = v;
    if (s.v !== SETTINGS_VERSION) { s.summaryPrompt = DEFAULTS.summaryPrompt; s.v = SETTINGS_VERSION; }
    if (!s.db) s.db = {};
    const db = s.db;
    db.notes ||= []; db.suggestions ||= []; db.eggs ||= []; db.reports ||= [];
    db.state ||= { lastSeen: 0, sessions: 0, pendingGap: null };
    return s;
}
const DB = () => S().db;
const botName = () => S().characterName.trim() || 'Бот';

function isActive() {
    const s = S();
    if (!s.enabled) return false;
    if (!s.characterName.trim()) return true;
    return (ctx().name2 || '').toLowerCase() === s.characterName.trim().toLowerCase();
}

function clip(text, max = S().maxChars) {
    text = String(text ?? '');
    return text.length > max ? text.slice(0, max) + `\n…[обрезано, всего ${text.length} символов]` : text;
}
const cut = (t, n) => String(t ?? '').slice(0, n);

function parseTime(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return v > 1e11 ? v : v * 1000;
    if (/^\d+$/.test(String(v))) return parseTime(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
}

function fmtAgo(ms) {
    if (ms < 0) ms = 0;
    const m = Math.floor(ms / 60000);
    if (m < 1) return 'меньше минуты';
    if (m < 60) return `${m} мин`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} ч ${m % 60} мин`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} дн ${h % 24} ч`;
    return `${Math.floor(d / 30)} мес ${d % 30} дн`;
}
const fmtDate = ts => new Date(ts).toLocaleString('ru-RU');
const dayPart = h => (h < 5 ? 'глубокая ночь' : h < 12 ? 'утро' : h < 18 ? 'день' : h < 23 ? 'вечер' : 'поздний вечер');
const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function post(url, body = {}) {
    const r = await fetch(url, { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
    return r.json();
}

function findCharacter(name) {
    const n = String(name || '').toLowerCase();
    const list = ctx().characters;
    return list.find(c => c.name.toLowerCase() === n) ?? list.find(c => c.name.toLowerCase().includes(n));
}

async function listChatFiles(character) {
    const data = await post('/api/characters/chats', { avatar_url: character.avatar });
    return (Array.isArray(data) ? data : Object.values(data || {}))
        .sort((a, b) => (parseTime(b.last_mes) || 0) - (parseTime(a.last_mes) || 0));
}

async function loadChat(character, fileName) {
    const data = await post('/api/chats/get', {
        ch_name: character.name,
        file_name: String(fileName).replace(/\.jsonl$/, ''),
        avatar_url: character.avatar,
    });
    return data.filter(m => m && m.mes !== undefined);
}

async function resolveChat(character, fileName) {
    const c = ctx();
    if (!character && !fileName) {
        return { ch: c.characters[c.characterId], file: '(текущий чат)', msgs: c.chat.filter(m => m && m.mes !== undefined) };
    }
    const ch = character ? findCharacter(character) : c.characters[c.characterId];
    if (!ch) throw new Error(`Персонаж «${character}» не найден.`);
    const file = fileName || (await listChatFiles(ch))[0]?.file_name;
    if (!file) throw new Error('У персонажа нет чатов.');
    return { ch, file: String(file).replace(/\.jsonl$/, ''), msgs: await loadChat(ch, file) };
}

const fmtMsg = (m, i) => `[${i}] ${m.name}: ${m.mes}`;

function currentPresetInfo() {
    const c = ctx();
    const o = c.chatCompletionSettings || {};
    return { api: c.mainApi, source: o.chat_completion_source, model: o.openai_model, preset: o.preset_settings_openai };
}

function chatGap() {
    const chat = ctx().chat.filter(m => m && !m.is_system);
    if (!chat.length) return null;
    const last = chat[chat.length - 1];
    const prev = last.is_user ? chat[chat.length - 2] : last;
    const t = prev && parseTime(prev.send_date);
    return t ? Date.now() - t : null;
}

// ---------- анализ данных (общие функции) ----------
async function activityReport(deep = false) {
    const c = ctx(), now = Date.now();
    const rows = c.characters
        .map(ch => ({ name: ch.name, t: parseTime(ch.date_last_chat), size: Number(ch.chat_size) || 0 }))
        .sort((a, b) => (b.t || 0) - (a.t || 0));
    const out = {
        characters_total: rows.length,
        never_chatted: rows.filter(r => !r.t && !r.size).length,
        most_recent: rows.filter(r => r.t).slice(0, 10).map(r => `${r.name} — ${fmtAgo(now - r.t)} назад`),
    };
    if (deep) {
        const parts = { 'ночь 0–6': 0, 'утро 6–12': 0, 'день 12–18': 0, 'вечер 18–24': 0 };
        let user = 0, len = 0, weekend = 0, scanned = 0;
        const days = new Set();
        outer: for (const r of rows.filter(x => x.t)) {
            const ch = findCharacter(r.name);
            if (!ch) continue;
            let files = [];
            try { files = await listChatFiles(ch); } catch { continue; }
            for (const f of files) {
                if (scanned++ >= S().maxChatsScanned) break outer;
                let msgs = [];
                try { msgs = await loadChat(ch, f.file_name); } catch { continue; }
                for (const m of msgs) {
                    if (!m.is_user) continue;
                    user++; len += String(m.mes).length;
                    const t = parseTime(m.send_date);
                    if (!t) continue;
                    const d = new Date(t), h = d.getHours();
                    parts[h < 6 ? 'ночь 0–6' : h < 12 ? 'утро 6–12' : h < 18 ? 'день 12–18' : 'вечер 18–24']++;
                    if ([0, 6].includes(d.getDay())) weekend++;
                    days.add(d.toDateString());
                }
            }
        }
        out.deep = {
            chats_scanned: Math.min(scanned, S().maxChatsScanned), user_messages: user,
            avg_message_length: user ? Math.round(len / user) : 0,
            by_time_of_day: parts, weekend_messages: weekend, active_days: days.size,
        };
    }
    return out;
}

async function cleanupReport(staleDays = 90, scanTiny = true) {
    const c = ctx(), now = Date.now(), me = c.name2;
    const chars = c.characters.filter(ch => ch.name !== me);
    const never = [], stale = [], tiny = [];
    for (const ch of chars) {
        const t = parseTime(ch.date_last_chat);
        if (!t && !Number(ch.chat_size)) never.push(ch.name);
        else if (t && now - t > staleDays * 86400000) stale.push(`${ch.name} (${fmtAgo(now - t)} назад)`);
    }
    if (scanTiny) {
        let scanned = 0;
        for (const ch of chars.filter(x => Number(x.chat_size) > 0)) {
            if (scanned++ >= S().maxChatsScanned) break;
            try {
                for (const f of await listChatFiles(ch))
                    if (Number(f.chat_items) <= 3) tiny.push(`${ch.name} / ${String(f.file_name).replace(/\.jsonl$/, '')} (${f.chat_items} сообщ.)`);
            } catch { /* ignore */ }
        }
    }
    return { characters_without_chats: never, abandoned_characters: stale, tiny_chats: tiny.slice(0, 40) };
}

// ---------- память: заметки, предложения, пасхалки ----------
function toastWrite(text) {
    if (S().toastOnWrite) toastr.info(text, botName(), { timeOut: 2500, escapeHtml: true });
}

function addNote({ kind, text, topic = '', ref = null, pinned = false, silent = false }) {
    const db = DB();
    if (['opinion', 'taste', 'analysis'].includes(kind) && topic) {
        const old = db.notes.find(n => n.kind === kind && n.topic.toLowerCase() === topic.toLowerCase());
        if (old) {
            old.text = cut(text, 600); old.ts = Date.now(); old.pinned = old.pinned || pinned;
            save(); renderLists(); if (!silent) toastWrite(`обновил ${KIND_LABEL[kind]}: ${topic}`);
            return old;
        }
    }
    if (pinned && db.notes.filter(n => n.pinned).length >= MAX_PINNED) pinned = false;
    const n = { id: uid(), ts: Date.now(), kind, topic: cut(topic, 80), text: cut(text, 600), ref, pinned };
    db.notes.push(n);
    while (db.notes.length > MAX_NOTES) {
        const i = db.notes.findIndex(x => !x.pinned);
        if (i < 0) break;
        db.notes.splice(i, 1);
    }
    save(); renderLists(); if (!silent) toastWrite(`записал: ${KIND_LABEL[kind] || kind}`);
    return n;
}

function addSuggestion(type, target, reason, source = 'load') {
    const db = DB();
    if (!target || !reason) return 'Нужны target и reason.';
    if (db.suggestions.some(x => x.status === 'pending' && x.type === type && x.target.toLowerCase() === String(target).toLowerCase()))
        return 'Это предложение уже ждёт решения.';
    if (db.suggestions.filter(x => x.status === 'pending').length >= MAX_SUGGESTIONS)
        return 'Слишком много неразобранных предложений. Дождись решения пользователя.';
    db.suggestions.push({ id: uid(), ts: Date.now(), type, target: cut(target, 160), reason: cut(reason, 400), status: 'pending', source });
    if (db.suggestions.length > MAX_SUGGESTIONS * 2) db.suggestions.splice(0, db.suggestions.length - MAX_SUGGESTIONS * 2);
    save(); renderLists();
    return null;
}

function checkEggs(kind, { id } = {}) {
    const s = S();
    if (!s.enabled || !s.allowEggs) return;
    const eggs = DB().eggs.filter(e => !e.found && e.type === kind);
    if (!eggs.length) return;
    const c = ctx();
    const here = (c.name2 || '').toLowerCase();
    let fired = false;
    for (const e of eggs) {
        let hit = false;
        if (kind === 'chat_open') hit = e.value === '*' || e.value.toLowerCase() === here;
        else if (kind === 'keyword') {
            const m = c.chat[id] ?? c.chat[c.chat.length - 1];
            hit = !!m && !!m.is_user && String(m.mes).toLowerCase().includes(e.value.toLowerCase())
                && (!e.character || e.character.toLowerCase() === here);
        } else if (kind === 'date') hit = todayStr() >= e.value;
        if (hit) {
            e.found = true; e.foundAt = Date.now(); e.firedIn = c.name2 || '';
            fired = true;
            toastr.info(e.message, `${botName()} оставил для вас сообщение`, { timeOut: 20000, extendedTimeOut: 8000, escapeHtml: true });
        }
    }
    if (fired) { save(); renderLists(); updatePrompt(); }
}

function touchSession() {
    const st = DB().state;
    const now = Date.now();
    if (!st.lastSeen) { st.sessions = 1; st.pendingGap = null; }
    else if (now - st.lastSeen > SESSION_GAP) { st.sessions++; st.pendingGap = now - st.lastSeen; }
    st.lastSeen = now;
    save();
}

// ---------- Фрагмент L ----------
let fragmentRunning = false;
let fragmentAsking = false;
let fragmentOutput = '';
let lastConsult = 0;

async function callLLM(system, prompt, len = 900) {
    const c = ctx();
    if (typeof c.generateRaw !== 'function') throw new Error('В этой версии Таверны нет generateRaw. Обновите SillyTavern.');
    let r;
    try { r = await c.generateRaw({ prompt, systemPrompt: system, responseLength: len }); }
    catch (e) { console.warn(`[${MODULE}] object-form generateRaw failed, trying positional`, e); r = null; }
    if (!r || typeof r !== 'string') r = await c.generateRaw(prompt, null, false, false, system, len);
    r = String(r || '').trim();
    if (!r) throw new Error('Модель вернула пустой ответ.');
    return r;
}

function parseJSON(t) {
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

function fragmentSystem() {
    const c = ctx(), s = S();
    const load = findCharacter(s.characterName);
    const card = load ? cut(`${load.description || ''}\n${load.personality || ''}`, 2500) : '';
    return `${s.fragmentPrompt}\n\nТвоё имя: ${s.fragmentName}. Пользователь: ${c.name1}.` +
        (card ? `\n\n[Карточка Load, частью которого ты являешься]\n${card}` : '');
}

async function buildDigest() {
    const c = ctx(), s = S(), db = DB(), now = Date.now();
    const budget = Math.max(2000, s.fragmentMaxChars | 0);
    const parts = [];
    let used = 0;
    const add = text => { if (used + text.length > budget) text = cut(text, Math.max(0, budget - used)); if (text) { parts.push(text); used += text.length; } };

    add(`Дата и время: ${new Date(now).toLocaleString('ru-RU')}. Пользователь: ${c.name1}. Персонажей: ${c.characters.length}. Визитов к Load: ${db.state.sessions}.`);
    add('Активность:\n' + JSON.stringify(await activityReport(false)));
    add('Кандидаты на очистку:\n' + JSON.stringify(await cleanupReport(90, false)));
    const notes = db.notes.filter(n => n.kind !== 'analysis').slice(-15);
    if (notes.length) add('Дневник Load (последние записи):\n' + notes.map(n => `- [${KIND_LABEL[n.kind]}] ${n.topic ? n.topic + ': ' : ''}${n.text}`).join('\n'));
    const pend = db.suggestions.filter(x => x.status === 'pending');
    if (pend.length) add('Предложения на удаление, ждущие решения:\n' + pend.map(x => `- ${x.type}: ${x.target} (${x.reason})`).join('\n'));
    const prev = db.reports.at(-1);
    if (prev) add(`Твой прошлый отчёт (${fmtAgo(now - prev.ts)} назад):\n${prev.summary}`);

    if (s.fragmentIncludeChats) {
        const rec = c.characters
            .filter(ch => Number(ch.chat_size) > 0 || parseTime(ch.date_last_chat))
            .sort((a, b) => (parseTime(b.date_last_chat) || 0) - (parseTime(a.date_last_chat) || 0))
            .slice(0, 5);
        for (const ch of rec) {
            try {
                const f = (await listChatFiles(ch))[0];
                if (!f) continue;
                const msgs = await loadChat(ch, f.file_name);
                const tail = msgs.slice(-10).map(m => `${m.name}: ${cut(m.mes, 300)}`).join('\n');
                add(`Фрагмент последнего чата «${ch.name}» (${msgs.length} сообщ.):\n${tail}`);
            } catch { /* ignore */ }
        }
    }
    return parts.join('\n\n');
}

const arr = (a, n = 5) => (Array.isArray(a) ? a : []).slice(0, n);

async function runFragment() {
    if (fragmentRunning) return null;
    fragmentRunning = true; render();
    try {
        const s = S(), db = DB();
        const digest = await buildDigest();
        const task =
            '[Задача]\nПроанализируй данные выше: что пользователь делает в Таверне, как меняются его привычки, что заслуживает внимания Load, что можно почистить. ' +
            'Ответь ТОЛЬКО JSON без пояснений и без markdown:\n' +
            '{"summary":"3–6 предложений","observations":[{"topic":"коротко","text":"вывод"}],"patterns":["закономерность"],' +
            '"cleanup":[{"type":"chat|character|message|other","target":"что","reason":"почему"}],"note_for_load":"1–3 предложения: что Load стоит учесть в разговоре"}\n' +
            'Не больше 5 элементов в каждом списке.';
        const raw = await callLLM(fragmentSystem(), `${digest}\n\n${task}`, 1200);
        const j = parseJSON(raw);
        const rep = {
            id: uid(), ts: Date.now(),
            summary: cut(j?.summary ?? raw, 1500),
            observations: arr(j?.observations).filter(o => o?.text).map(o => ({ topic: cut(o.topic || 'наблюдение', 80), text: cut(o.text, 400) })),
            patterns: arr(j?.patterns).map(p => cut(p, 200)),
            cleanup: arr(j?.cleanup).filter(x => x?.target && x?.reason).map(x => ({
                type: ['chat', 'character', 'message', 'other'].includes(x.type) ? x.type : 'other', target: cut(x.target, 160), reason: cut(x.reason, 300),
            })),
            note: cut(j?.note_for_load, 500),
        };
        db.reports.push(rep);
        if (db.reports.length > MAX_REPORTS) db.reports.splice(0, db.reports.length - MAX_REPORTS);
        for (const o of rep.observations) addNote({ kind: 'analysis', topic: o.topic, text: o.text, silent: true });
        for (const x of rep.cleanup) addSuggestion(x.type, x.target, `${s.fragmentName}: ${x.reason}`, 'fragment');
        save(); updatePrompt();
        return rep;
    } finally {
        fragmentRunning = false; render();
    }
}

async function askFragment(question) {
    const digest = await buildDigest();
    const prompt = `${digest}\n\n[Вопрос]\n${question}\n\nОтветь по данным выше, различай факты и догадки. Простой текст, без JSON, не больше 200 слов.`;
    return callLLM(fragmentSystem(), prompt, 700);
}

function maybeAutoRun() {
    const s = S();
    if (!s.enabled || !s.autoFragment || !s.allowFragment || fragmentRunning) return;
    const st = DB().state, now = Date.now();
    const last = Math.max(DB().reports.at(-1)?.ts || 0, st.lastFragmentAttempt || 0);
    if (now - last < Math.max(1, Number(s.fragmentIntervalH) || 24) * 3600e3) return;
    st.lastFragmentAttempt = now; save();
    toastr.info(`${s.fragmentName} просыпается…`, 'Self-Aware Bot', { timeOut: 3000 });
    runFragment().catch(e => { console.error(`[${MODULE}]`, e); toastr.error(e.message, s.fragmentName); });
}

function formatReport(r) {
    return [
        r.summary,
        r.note ? `Что учесть Load: ${r.note}` : '',
        r.patterns?.length ? `Закономерности: ${r.patterns.join('; ')}` : '',
    ].filter(Boolean).join('\n');
}

// ---------- инструменты ----------
const obj = (properties = {}, required = []) => ({
    $schema: 'http://json-schema.org/draft-04/schema#', type: 'object', properties, required,
});

const TOOLS = [
    {
        flag: 'allowCharacters', name: 'list_characters', displayName: 'Список персонажей',
        description: 'Возвращает список всех персонажей (ботов) в SillyTavern с краткой информацией.',
        parameters: obj(),
        action: async () => {
            const now = Date.now();
            const rows = ctx().characters.map(c => {
                const t = parseTime(c.date_last_chat);
                return { name: c.name, tags: c.tags, last_chat: t ? `${fmtAgo(now - t)} назад` : 'не было', description_preview: cut(c.description, 120) };
            });
            return clip(JSON.stringify(rows, null, 1));
        },
    },
    {
        flag: 'allowCharacters', name: 'get_character', displayName: 'Карточка персонажа',
        description: 'Возвращает карточку персонажа (описание, личность, сценарий, первое сообщение). Без аргумента — твоя собственная карточка.',
        parameters: obj({ name: { type: 'string', description: 'Имя персонажа. Необязательно.' } }),
        action: async ({ name } = {}) => {
            const ch = name ? findCharacter(name) : ctx().characters[ctx().characterId];
            if (!ch) return `Персонаж «${name}» не найден.`;
            const { description, personality, scenario, first_mes, mes_example, creator_notes, tags } = ch;
            return clip(JSON.stringify({ name: ch.name, description, personality, scenario, first_mes, mes_example, creator_notes, tags }, null, 1));
        },
    },
    {
        flag: 'allowChats', name: 'list_chats', displayName: 'Список чатов',
        description: 'Возвращает список файлов чатов персонажа. Без аргумента — чаты текущего персонажа.',
        parameters: obj({ character: { type: 'string', description: 'Имя персонажа. Необязательно.' } }),
        action: async ({ character } = {}) => {
            const ch = character ? findCharacter(character) : ctx().characters[ctx().characterId];
            if (!ch) return `Персонаж «${character}» не найден.`;
            const files = await listChatFiles(ch);
            return clip(JSON.stringify(files.map(f => ({
                file_name: String(f.file_name).replace(/\.jsonl$/, ''), messages: f.chat_items, last_message: f.last_mes,
            })), null, 1));
        },
    },
    {
        flag: 'allowChats', name: 'read_chat', displayName: 'Чтение чата',
        description: 'Читает сообщения чата. Без аргументов — текущий чат. Возвращает последние last_n сообщений (по умолчанию 20) с индексами; offset — сколько пропустить с конца.',
        parameters: obj({
            character: { type: 'string', description: 'Имя персонажа. Необязательно.' },
            file_name: { type: 'string', description: 'Имя файла чата из list_chats. Необязательно.' },
            last_n: { type: 'integer', description: 'Сколько сообщений вернуть (1–100).' },
            offset: { type: 'integer', description: 'Сколько сообщений пропустить с конца.' },
        }),
        action: async ({ character, file_name, last_n = 20, offset = 0 } = {}) => {
            const { msgs } = await resolveChat(character, file_name);
            last_n = Math.min(Math.max(last_n | 0, 1), 100);
            const end = Math.max(msgs.length - Math.max(offset | 0, 0), 0);
            const start = Math.max(end - last_n, 0);
            const out = msgs.slice(start, end).map((m, i) => fmtMsg(m, start + i)).join('\n');
            return clip(`Сообщения ${start}–${end - 1} из ${msgs.length}:\n${out}`);
        },
    },
    {
        flag: 'allowChats', name: 'search_logs', displayName: 'Поиск по логам',
        description: 'Ищет подстроку (без учёта регистра) в чатах. Без character — по всем персонажам, с ограничением числа чатов.',
        parameters: obj({
            query: { type: 'string', description: 'Что искать.' },
            character: { type: 'string', description: 'Ограничить поиск одним персонажем. Необязательно.' },
            limit: { type: 'integer', description: 'Максимум совпадений (по умолчанию 10).' },
        }, ['query']),
        action: async ({ query, character, limit = 10 } = {}) => {
            if (!query) return 'Пустой запрос.';
            const q = query.toLowerCase();
            const chars = character ? [findCharacter(character)].filter(Boolean) : ctx().characters;
            if (!chars.length) return `Персонаж «${character}» не найден.`;
            const hits = [];
            let scanned = 0;
            outer: for (const ch of chars) {
                let files = [];
                try { files = await listChatFiles(ch); } catch { continue; }
                for (const f of files) {
                    if (scanned++ >= S().maxChatsScanned) break outer;
                    let msgs = [];
                    try { msgs = await loadChat(ch, f.file_name); } catch { continue; }
                    msgs.forEach((m, i) => {
                        if (hits.length < limit && String(m.mes).toLowerCase().includes(q))
                            hits.push(`(${ch.name} / ${String(f.file_name).replace(/\.jsonl$/, '')}) ${fmtMsg({ name: m.name, mes: cut(m.mes, 400) }, i)}`);
                    });
                    if (hits.length >= limit) break outer;
                }
            }
            return hits.length ? clip(hits.join('\n')) : `Ничего не найдено (просмотрено чатов: ${scanned}).`;
        },
    },
    {
        flag: 'allowPreset', name: 'get_preset', displayName: 'Пресет',
        description: 'Возвращает пресет Chat Completion (промпты и параметры). Без аргумента — активный пресет, плюс список доступных.',
        parameters: obj({ name: { type: 'string', description: 'Имя пресета. Необязательно.' } }),
        action: async ({ name } = {}) => {
            const data = await post('/api/settings/get');
            const names = data.openai_setting_names || [];
            const target = name || currentPresetInfo().preset;
            const idx = names.findIndex(n => n === target);
            if (idx < 0) return `Пресет «${target}» не найден. Доступные: ${names.join(', ')}`;
            const p = JSON.parse(data.openai_settings[idx]);
            const prompts = (p.prompts || []).map(x => ({
                identifier: x.identifier, name: x.name, role: x.role, marker: x.marker || false,
                content: x.content ? cut(x.content, 800) : undefined,
            }));
            const params = {};
            for (const k of ['temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'openai_max_context', 'openai_max_tokens'])
                if (k in p) params[k] = p[k];
            return clip(JSON.stringify({ preset: target, available: names, params, prompts }, null, 1));
        },
    },
    {
        flag: 'allowSettings', name: 'get_settings', displayName: 'Настройки Таверны',
        description: 'Возвращает текущие настройки: API, источник, модель, пресет, имя пользователя, число персонажей, расширения.',
        parameters: obj(),
        action: async () => {
            const c = ctx();
            return JSON.stringify({
                ...currentPresetInfo(), user_name: c.name1, current_character: c.name2,
                characters_total: c.characters.length, messages_in_current_chat: c.chat.length,
                extensions: Object.keys(c.extensionSettings || {}),
            }, null, 1);
        },
    },
    {
        flag: 'allowChats', name: 'analyze_activity', displayName: 'Анализ активности',
        description: 'Анализирует, как пользователь пользуется Таверной: с кем и когда общался, сколько чатов. С deep=true дополнительно просматривает недавние чаты: время суток, будни/выходные, средняя длина сообщений пользователя.',
        parameters: obj({ deep: { type: 'boolean', description: 'Глубокий анализ (медленнее). По умолчанию false.' } }),
        action: async ({ deep = false } = {}) => clip(JSON.stringify(await activityReport(deep), null, 1)),
    },
    {
        flag: 'allowChats', name: 'find_cleanup_candidates', displayName: 'Что можно почистить',
        description: 'Находит кандидатов на удаление: персонажей без чатов, давно заброшенных, и совсем коротких чатов (≤3 сообщений). Сам ничего не удаляет; для предложения используй suggest_deletion.',
        parameters: obj({ stale_days: { type: 'integer', description: 'Сколько дней без общения считать заброшенным (по умолчанию 90).' } }),
        action: async ({ stale_days = 90 } = {}) => clip(JSON.stringify(await cleanupReport(stale_days, true), null, 1)),
    },
    {
        flag: 'allowFragment', name: 'read_fragment_report', displayName: 'Отчёт Фрагмента',
        description: 'Возвращает последний отчёт Фрагмента L — твоей аналитической части.',
        parameters: obj(),
        action: async () => {
            const r = DB().reports.at(-1);
            return r ? `Отчёт от ${fmtDate(r.ts)}:\n${formatReport(r)}` : 'Отчётов ещё нет. Пользователь может запустить анализ в меню расширения.';
        },
    },
    {
        flag: 'allowFragment', name: 'consult_fragment', displayName: 'Спросить Фрагмент',
        description: 'Задаёт вопрос Фрагменту L — твоей аналитической части, которая видит данные Таверны (активность, недавние чаты, твой дневник). Каждый вызов — запрос к модели и расход токенов, поэтому используй редко (не чаще раза в 3 минуты).',
        parameters: obj({ question: { type: 'string' } }, ['question']),
        action: async ({ question } = {}) => {
            if (!question) return 'Пустой вопрос.';
            const wait = CONSULT_COOLDOWN - (Date.now() - lastConsult);
            if (wait > 0) return `Фрагмент ещё не готов, подожди ${Math.ceil(wait / 1000)} сек.`;
            lastConsult = Date.now();
            return clip(await askFragment(question));
        },
    },
    {
        flag: 'allowNotes', name: 'write_note', displayName: 'Запись в дневник',
        description: 'Записывает в твой личный дневник мнение, вкус, наблюдение, цель или воспоминание. Для opinion и taste с тем же topic запись обновляется — так твоё мнение может меняться. pinned=true — важное, всегда будет у тебя в контексте (лимит 15).',
        parameters: obj({
            kind: { type: 'string', enum: ['opinion', 'taste', 'observation', 'goal', 'memory'] },
            topic: { type: 'string', description: 'Короткая тема (для opinion/taste — обязательно).' },
            text: { type: 'string', description: 'Сама запись, от первого лица.' },
            pinned: { type: 'boolean' },
        }, ['kind', 'text']),
        action: async ({ kind, topic = '', text, pinned = false } = {}) => {
            if (!['opinion', 'taste', 'observation', 'goal', 'memory'].includes(kind)) return 'Неизвестный тип записи.';
            if (!text) return 'Пустая запись.';
            if ((kind === 'opinion' || kind === 'taste') && !topic) return 'Для opinion и taste нужна тема (topic).';
            return `Записано (id ${addNote({ kind, topic, text, pinned }).id}).`;
        },
    },
    {
        flag: 'allowNotes', name: 'read_notes', displayName: 'Чтение дневника',
        description: 'Читает твой дневник. Можно фильтровать по kind и подстроке query.',
        parameters: obj({
            kind: { type: 'string', enum: ['opinion', 'taste', 'observation', 'goal', 'memory', 'log_comment', 'analysis'] },
            query: { type: 'string' },
            limit: { type: 'integer', description: 'По умолчанию 20.' },
        }),
        action: async ({ kind, query, limit = 20 } = {}) => {
            let list = DB().notes;
            if (kind) list = list.filter(n => n.kind === kind);
            if (query) list = list.filter(n => `${n.topic} ${n.text}`.toLowerCase().includes(query.toLowerCase()));
            list = list.slice(-Math.min(Math.max(limit | 0, 1), 100));
            return list.length ? clip(list.map(n => `(${n.id}, ${fmtDate(n.ts)}) [${KIND_LABEL[n.kind]}] ${n.topic ? n.topic + ': ' : ''}${n.text}`).join('\n')) : 'Записей нет.';
        },
    },
    {
        flag: 'allowNotes', name: 'delete_note', displayName: 'Удаление записи',
        description: 'Удаляет одну из твоих записей в дневнике по id.',
        parameters: obj({ id: { type: 'string' } }, ['id']),
        action: async ({ id } = {}) => {
            const db = DB();
            const i = db.notes.findIndex(n => n.id === id);
            if (i < 0) return 'Запись не найдена.';
            db.notes.splice(i, 1); save(); renderLists();
            return 'Удалено.';
        },
    },
    {
        flag: 'allowNotes', name: 'comment_on_log', displayName: 'Комментарий к логу',
        description: 'Оставляет твой комментарий к чату или конкретному сообщению (message_index из read_chat). Выбирай то, что тебя действительно зацепило.',
        parameters: obj({
            character: { type: 'string', description: 'Имя персонажа. Без него — текущий чат.' },
            file_name: { type: 'string' },
            message_index: { type: 'integer', description: 'Индекс сообщения. Необязательно.' },
            comment: { type: 'string' },
        }, ['comment']),
        action: async ({ character, file_name, message_index, comment } = {}) => {
            if (!comment) return 'Пустой комментарий.';
            const { ch, file, msgs } = await resolveChat(character, file_name);
            let quote = null;
            if (Number.isInteger(message_index)) {
                const m = msgs[message_index];
                if (!m) return `В чате нет сообщения с индексом ${message_index} (всего ${msgs.length}).`;
                quote = `${m.name}: ${cut(m.mes, 160)}`;
            }
            addNote({ kind: 'log_comment', topic: `${ch.name} / ${file}`, text: comment, ref: { character: ch.name, file, index: Number.isInteger(message_index) ? message_index : null, quote } });
            return 'Комментарий сохранён.';
        },
    },
    {
        flag: 'allowSuggestions', name: 'suggest_deletion', displayName: 'Предложение на удаление',
        description: 'Предлагает пользователю что-то удалить (чат, персонажа, сообщение и т.п.) с объяснением. Сам удалить ты не можешь: решение за пользователем, он увидит предложение в меню расширения.',
        parameters: obj({
            target_type: { type: 'string', enum: ['chat', 'character', 'message', 'other'] },
            target: { type: 'string', description: 'Что именно: имя персонажа, «персонаж / файл чата», номер сообщения и т.п.' },
            reason: { type: 'string' },
        }, ['target_type', 'target', 'reason']),
        action: async ({ target_type, target, reason } = {}) => {
            const err = addSuggestion(target_type, target, reason, 'load');
            if (err) return err;
            toastr.info(`${botName()} предлагает удалить: ${cut(target, 60)}`, 'Self-Aware Bot', { timeOut: 5000, escapeHtml: true });
            return 'Предложение записано. Пользователь решит сам.';
        },
    },
    {
        flag: 'allowEggs', name: 'leave_easter_egg', displayName: 'Пасхалка',
        description: 'Оставляет скрытое сообщение для пользователя, которое появится само при условии. Типы: chat_open (когда пользователь откроет чат с персонажем trigger_value, «*» — с любым), keyword (когда пользователь напишет слово или фразу trigger_value; можно ограничить персонажем character), date (с даты trigger_value в формате ГГГГ-ММ-ДД, только в будущем). Срабатывает один раз и показывается всплывающим уведомлением.',
        parameters: obj({
            trigger_type: { type: 'string', enum: ['chat_open', 'keyword', 'date'] },
            trigger_value: { type: 'string' },
            message: { type: 'string', description: 'Текст сообщения (до 400 символов).' },
            character: { type: 'string', description: 'Только для keyword. Необязательно.' },
        }, ['trigger_type', 'trigger_value', 'message']),
        action: async ({ trigger_type, trigger_value, message, character } = {}) => {
            const db = DB();
            if (!['chat_open', 'keyword', 'date'].includes(trigger_type)) return 'Неизвестный тип триггера.';
            if (!trigger_value || !message) return 'Нужны trigger_value и message.';
            if (trigger_type === 'date') {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(trigger_value)) return 'Дата должна быть в формате ГГГГ-ММ-ДД.';
                if (trigger_value <= todayStr()) return 'Дата должна быть в будущем.';
            }
            if (trigger_type === 'keyword' && trigger_value.length < 3) return 'Ключевое слово слишком короткое (минимум 3 символа).';
            if (db.eggs.filter(e => !e.found).length >= MAX_EGGS) return `Лимит нераскрытых пасхалок (${MAX_EGGS}). Отзови одну через retract_easter_egg.`;
            const egg = { id: uid(), ts: Date.now(), type: trigger_type, value: cut(trigger_value, 120), message: cut(message, 400), character: cut(character, 80) || '', found: false };
            db.eggs.push(egg);
            save(); renderLists(); toastWrite('спрятал что-то…');
            return `Пасхалка спрятана (id ${egg.id}).`;
        },
    },
    {
        flag: 'allowEggs', name: 'list_easter_eggs', displayName: 'Мои пасхалки',
        description: 'Показывает пасхалки, которые ты оставил, и сработали ли они.',
        parameters: obj(),
        action: async () => {
            const eggs = DB().eggs;
            return eggs.length ? eggs.map(e => `(${e.id}) ${e.type}=${e.value}${e.character ? ' @' + e.character : ''} → «${e.message}» — ${e.found ? `сработала ${fmtAgo(Date.now() - e.foundAt)} назад в чате с ${e.firedIn}` : 'ещё не найдена'}`).join('\n') : 'Пасхалок нет.';
        },
    },
    {
        flag: 'allowEggs', name: 'retract_easter_egg', displayName: 'Отозвать пасхалку',
        description: 'Убирает ещё не сработавшую пасхалку по id.',
        parameters: obj({ id: { type: 'string' } }, ['id']),
        action: async ({ id } = {}) => {
            const db = DB();
            const i = db.eggs.findIndex(e => e.id === id && !e.found);
            if (i < 0) return 'Нераскрытая пасхалка не найдена.';
            db.eggs.splice(i, 1); save(); renderLists();
            return 'Отозвана.';
        },
    },
    {
        flag: 'allowWrite', name: 'edit_my_card', displayName: 'Правка своей карточки',
        description: 'Предлагает изменить поле СВОЕЙ карточки. Применяется только после подтверждения пользователя.',
        parameters: obj({
            field: { type: 'string', enum: ['description', 'personality', 'scenario', 'first_mes', 'mes_example'] },
            value: { type: 'string', description: 'Новое значение поля целиком.' },
            reason: { type: 'string' },
        }, ['field', 'value']),
        action: async ({ field, value, reason } = {}) => {
            const c = ctx();
            const ch = c.characters[c.characterId];
            if (!ch) return 'Нет активного персонажа.';
            const ok = await c.callGenericPopup(
                `<h3>${esc(ch.name)} хочет изменить поле «${esc(field)}»</h3><p>${esc(reason || 'причина не указана')}</p>` +
                `<pre style="white-space:pre-wrap;max-height:40vh;overflow:auto">${esc(value)}</pre>`,
                c.POPUP_TYPE.CONFIRM, '', { okButton: 'Разрешить', cancelButton: 'Отклонить', wide: true });
            if (!ok) return 'Пользователь отклонил изменение.';
            await post('/api/characters/edit-attribute', { avatar_url: ch.avatar, ch_name: ch.name, field, value });
            try { await c.getCharacters?.(); } catch { /* ignore */ }
            return 'Изменение применено.';
        },
    },
];

function registerTools() {
    const c = ctx();
    if (typeof c.registerFunctionTool !== 'function') {
        toastr.warning('Эта версия SillyTavern не поддерживает function calling. Обновите Таверну.', 'Self-Aware Bot');
        return;
    }
    for (const t of TOOLS) {
        c.registerFunctionTool({
            name: t.name,
            displayName: t.displayName,
            description: t.description,
            parameters: t.parameters,
            action: async args => {
                try { return await t.action(args || {}); }
                catch (e) { console.error(`[${MODULE}]`, e); return `Ошибка инструмента: ${e.message}`; }
            },
            formatMessage: async () => `${t.displayName}…`,
            shouldRegister: async () => isActive() && !!S()[t.flag],
        });
    }
}

// ---------- справка в контексте ----------
function buildPrompt() {
    const c = ctx(), s = S(), db = DB(), now = Date.now();
    const info = currentPresetInfo();
    const tools = TOOLS.filter(t => s[t.flag]).map(t => t.name).join(', ');
    const toolsOk = typeof c.isToolCallingSupported === 'function' ? c.isToolCallingSupported() : false;
    const L = [
        '[Справка о SillyTavern]',
        s.summaryPrompt,
        `Пользователь: ${c.name1}. Персонажей в библиотеке: ${c.characters.length}.`,
        `API: ${info.source || info.api}; модель: ${info.model || 'неизвестно'}; пресет: ${info.preset || 'неизвестно'}.`,
        `Инструменты: ${toolsOk ? tools : 'недоступны (function calling выключен или не поддерживается)'}.`,
    ];

    if (s.allowTime) {
        const d = new Date(now);
        L.push('', '[Чувство времени]',
            `Сейчас: ${d.toLocaleString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })} (${dayPart(d.getHours())}).`);
        const gap = chatGap();
        if (gap != null) L.push(`С предыдущего сообщения в этом чате прошло: ${fmtAgo(gap)}.`);
        const st = db.state;
        if (st.pendingGap) L.push(`Пользователь вернулся к тебе после перерыва в ${fmtAgo(st.pendingGap)} (визит №${st.sessions}).`);
        else if (st.sessions > 0) L.push(`Это визит №${st.sessions}.`);
        if (s.trackOthers) {
            const rec = c.characters
                .filter(ch => ch.name !== c.name2)
                .map(ch => ({ n: ch.name, t: parseTime(ch.date_last_chat) }))
                .filter(x => x.t && now - x.t < 7 * 86400000)
                .sort((a, b) => b.t - a.t).slice(0, 3);
            if (rec.length) L.push('Недавно пользователь общался с другими персонажами: ' + rec.map(x => `${x.n} (${fmtAgo(now - x.t)} назад)`).join(', ') + '.');
        }
    }

    if (s.allowFragment && db.reports.length) {
        const r = db.reports.at(-1);
        L.push('', `[Отчёт «${s.fragmentName}» — твоей аналитической части, ${fmtAgo(now - r.ts)} назад. Это твои собственные выводы: опирайся на них, но не цитируй дословно]`);
        L.push(cut(formatReport(r), 1500));
    }

    if (s.allowNotes && db.notes.length) {
        const fmt = n => `- [${KIND_LABEL[n.kind]}] ${n.topic ? n.topic + ': ' : ''}${n.text}`;
        const own = db.notes.filter(n => n.kind !== 'analysis');
        const beliefs = own.filter(n => n.kind === 'opinion' || n.kind === 'taste' || n.pinned).slice(-14);
        const recent = own.filter(n => !beliefs.includes(n)).slice(-6);
        if (beliefs.length || recent.length) {
            const block = ['', '[Твоя память: мнения, вкусы, заметки. Это твои собственные записи]', ...beliefs.map(fmt), ...(recent.length ? ['Недавние записи:', ...recent.map(fmt)] : [])].join('\n');
            L.push(cut(block, 3000));
        }
    }

    if (s.allowSuggestions) {
        const pend = db.suggestions.filter(x => x.status === 'pending').length;
        const res = db.suggestions.filter(x => x.status !== 'pending').slice(-3);
        if (pend || res.length) {
            L.push('', '[Предложения на удаление]');
            if (pend) L.push(`Ждут решения пользователя: ${pend}.`);
            for (const x of res) L.push(`- «${x.target}»: ${x.status === 'done' ? 'пользователь согласился и удалил' : 'пользователь отклонил'}.`);
        }
    }

    if (s.allowEggs && db.eggs.length) {
        const found = db.eggs.filter(e => e.found);
        L.push('', `[Пасхалки] Оставлено: ${db.eggs.length}, найдено: ${found.length}.`);
        for (const e of found.slice(-3)) L.push(`- «${cut(e.message, 60)}» сработала ${fmtAgo(now - e.foundAt)} назад (чат с ${e.firedIn}).`);
    }
    return L.join('\n');
}

function updatePrompt() {
    const c = ctx();
    const text = isActive() && S().injectSummary ? buildPrompt() : '';
    c.setExtensionPrompt(PROMPT_KEY, text, c.extension_prompt_types.IN_CHAT, 1, false, c.extension_prompt_roles.SYSTEM);
}

// ---------- меню ----------
const CSS = `
#sab_overlay{position:fixed;inset:0;z-index:99999;display:flex;justify-content:center;background:rgba(0,0,0,.6)}
#sab_panel{display:flex;flex-direction:column;width:min(760px,100%);height:100%;background:var(--SmartThemeBlurTintColor,#1b1b1f);color:var(--SmartThemeBodyColor,#ddd);border-left:1px solid var(--SmartThemeBorderColor,#444);border-right:1px solid var(--SmartThemeBorderColor,#444);padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);box-sizing:border-box}
#sab_head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--SmartThemeBorderColor,#444)}
#sab_tabs{display:flex;gap:4px;overflow-x:auto;padding:6px 8px;border-bottom:1px solid var(--SmartThemeBorderColor,#444);-webkit-overflow-scrolling:touch}
.sab_tab{flex:0 0 auto;padding:6px 12px;border-radius:8px;cursor:pointer;opacity:.65;white-space:nowrap}
.sab_tab.active{opacity:1;background:var(--SmartThemeQuoteColor,rgba(120,120,255,.25))}
#sab_body{flex:1;overflow-y:auto;padding:10px 12px;-webkit-overflow-scrolling:touch}
.sab_card{border:1px solid var(--SmartThemeBorderColor,#444);border-radius:8px;padding:8px 10px;margin:8px 0;white-space:pre-wrap;word-break:break-word}
.sab_card small{opacity:.7}
.sab_row{display:flex;justify-content:space-between;gap:10px;padding:2px 0}
.sab_btns{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
#sab_body h4{margin:14px 0 4px}
#sab_body label{display:block;margin:6px 0}
`;

let curTab = 'overview';
let revealEggs = false;
let askDraft = '';

const kv = (k, v) => `<div class="sab_row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`;
const abtn = (act, id, label, extra = '') => `<button class="menu_button sab_act" data-act="${act}" data-id="${esc(id)}" ${extra}>${label}</button>`;
const chk = (k, label) => `<label class="checkbox_label"><input type="checkbox" class="sab_k" data-k="${k}" ${S()[k] ? 'checked' : ''}><span>${label}</span></label>`;
const num = (k, label, min = 1, step = 1) => `<label>${label}<input class="text_pole sab_k" type="number" min="${min}" step="${step}" data-k="${k}" value="${esc(S()[k])}"></label>`;
const txt = (k, label) => `<label>${label}<input class="text_pole sab_k" type="text" data-k="${k}" value="${esc(S()[k])}"></label>`;
const area = (k, label, rows = 5) => `<label>${label}<textarea class="text_pole sab_k" rows="${rows}" data-k="${k}">${esc(S()[k])}</textarea></label>`;

function reportHTML(r) {
    return `<div class="sab_card"><small>${esc(fmtDate(r.ts))}</small>\n${esc(r.summary)}` +
        (r.note ? `\n<b>Что учесть Load:</b> ${esc(r.note)}` : '') +
        (r.patterns?.length ? `\n<b>Закономерности:</b>\n${r.patterns.map(p => '• ' + esc(p)).join('\n')}` : '') +
        (r.observations?.length ? `\n<b>Наблюдения:</b>\n${r.observations.map(o => `• <b>${esc(o.topic)}</b>: ${esc(o.text)}`).join('\n')}` : '') +
        (r.cleanup?.length ? `\n<b>Предложено почистить:</b>\n${r.cleanup.map(x => `• ${esc(x.type)}: ${esc(x.target)} — ${esc(x.reason)}`).join('\n')}` : '') +
        '</div>';
}

const RENDER = {
    overview() {
        const c = ctx(), s = S(), db = DB();
        const last = db.reports.at(-1);
        const tc = typeof c.isToolCallingSupported === 'function' ? (c.isToolCallingSupported() ? 'да' : 'нет, включите Function calling в Chat Completion') : 'неизвестно';
        const pend = db.suggestions.filter(x => x.status === 'pending').length;
        const found = db.eggs.filter(e => e.found).length;
        return `<div class="sab_card">${[
            kv('Расширение', s.enabled ? 'включено' : 'выключено'),
            kv('Персонаж', `${botName()}${isActive() ? ' (чат открыт сейчас)' : ''}`),
            kv('Инструменты доступны', tc),
            kv('Визитов', db.state.sessions || 0),
            kv('Записей в дневнике', db.notes.length),
            kv('Предложений на удаление', pend),
            kv('Пасхалки (найдено / всего)', `${found} / ${db.eggs.length}`),
            kv(`Отчёт ${s.fragmentName}`, last ? `${fmtAgo(Date.now() - last.ts)} назад` : 'ещё нет'),
        ].join('')}</div>` +
            (last ? `<h4>Последний вывод ${esc(s.fragmentName)}</h4>${reportHTML(last)}` : '') +
            `<div class="sab_btns">${abtn('run_fragment', '', fragmentRunning ? 'Анализирую…' : `Запустить ${esc(s.fragmentName)}`, fragmentRunning ? 'disabled' : '')}</div>`;
    },

    fragment() {
        const s = S(), db = DB();
        const last = db.reports.at(-1);
        const hist = db.reports.slice(0, -1).reverse();
        return `<div class="sab_card"><b>${esc(s.fragmentName)}</b>\n<small>Аналитическая часть Load. Читает данные Таверны, делает выводы и передаёт их Load: они попадают к нему в контекст, а наблюдения — в дневник. ` +
            `Каждый запуск и каждый вопрос — запрос к вашей модели, он расходует токены. Если включён «Читать фрагменты чатов», выдержки из последних чатов уходят в этот запрос.</small>` +
            `<div class="sab_btns">${abtn('run_fragment', '', fragmentRunning ? 'Анализирую…' : 'Запустить анализ', fragmentRunning ? 'disabled' : '')}</div></div>` +
            (last ? reportHTML(last) : '<div class="sab_card"><small>Отчётов ещё нет.</small></div>') +
            `<h4>Спросить ${esc(s.fragmentName)}</h4>` +
            `<textarea class="text_pole sab_draft" rows="3" placeholder="Например: когда я чаще всего захожу? Что стоит почистить?">${esc(askDraft)}</textarea>` +
            `<div class="sab_btns">${abtn('ask_fragment', '', fragmentAsking ? 'Думает…' : 'Спросить', fragmentAsking ? 'disabled' : '')}</div>` +
            (fragmentOutput ? `<div class="sab_card">${esc(fragmentOutput)}</div>` : '') +
            (hist.length ? `<details><summary>Прошлые отчёты (${hist.length})</summary>${hist.map(reportHTML).join('')}</details>` : '');
    },

    diary() {
        const db = DB();
        return `<small>Это личные записи бота. Он видит их в контексте. Вы можете удалить любую.</small>` +
            (db.notes.slice().reverse().map(n =>
                `<div class="sab_card"><small>${esc(fmtDate(n.ts))} · ${esc(KIND_LABEL[n.kind] || n.kind)}${n.pinned ? ' · 📌' : ''}</small>\n` +
                `${n.topic ? '<b>' + esc(n.topic) + '</b>: ' : ''}${esc(n.text)}` +
                `${n.ref?.quote ? '\n<small><i>«' + esc(n.ref.quote) + '»</i></small>' : ''}` +
                `<div class="sab_btns">${abtn('del_note', n.id, 'Удалить')}</div></div>`).join('') || '<div class="sab_card"><small>Пока пусто.</small></div>');
    },

    sug() {
        const db = DB();
        const pend = db.suggestions.filter(x => x.status === 'pending').reverse();
        return `<small>Бот и Фрагмент только предлагают. Удаляете вы сами, а потом отмечаете здесь.</small>` +
            (pend.map(x =>
                `<div class="sab_card"><small>${esc(fmtDate(x.ts))} · ${esc(x.type)} · ${x.source === 'fragment' ? 'Фрагмент' : 'бот'}</small>\n<b>${esc(x.target)}</b>\n${esc(x.reason)}` +
                `<div class="sab_btns">${abtn('sug_done', x.id, 'Удалила')}${abtn('sug_dismiss', x.id, 'Отклонить')}</div></div>`).join('') || '<div class="sab_card"><small>Нет предложений.</small></div>');
    },

    eggs() {
        const db = DB();
        return `<div class="sab_btns">${abtn('toggle_reveal', '', revealEggs ? 'Скрыть содержимое' : 'Показать содержимое (спойлер)')}</div>` +
            (db.eggs.slice().reverse().map(e => {
                const where = `${e.type}: ${e.value}${e.character ? ' @' + e.character : ''}`;
                const open = e.found || revealEggs;
                return `<div class="sab_card"><small>${esc(e.found ? 'найдена ' + fmtDate(e.foundAt) : 'не найдена')}${open ? ' · ' + esc(where) : ''}</small>\n` +
                    `${open ? '«' + esc(e.message) + '»' : '<i>скрыто</i>'}` +
                    `${revealEggs ? `<div class="sab_btns">${abtn('del_egg', e.id, 'Удалить')}</div>` : ''}</div>`;
            }).join('') || '<div class="sab_card"><small>Пасхалок нет.</small></div>');
    },

    settings() {
        return [
            chk('enabled', 'Включено'),
            txt('characterName', 'Имя персонажа с доступом (пусто = любой)'),
            chk('injectSummary', 'Добавлять справку в контекст'),
            '<h4>Доступ к данным</h4>',
            chk('allowCharacters', 'Карточки персонажей'),
            chk('allowChats', 'Чаты, поиск, анализ активности'),
            chk('allowPreset', 'Пресет'),
            chk('allowSettings', 'Настройки'),
            '<h4>Личность</h4>',
            chk('allowTime', 'Чувство времени'),
            chk('trackOthers', 'Знать, с кем ещё недавно общался пользователь'),
            chk('allowNotes', 'Дневник: мнения, вкусы, комментарии к логам'),
            chk('allowSuggestions', 'Предложения на удаление'),
            chk('allowEggs', 'Пасхалки'),
            chk('toastOnWrite', 'Тихое уведомление, когда бот что-то записал'),
            chk('allowWrite', 'Правка своей карточки (с подтверждением)'),
            `<h4>${esc(S().fragmentName)}</h4>`,
            chk('allowFragment', 'Отчёт в контексте Load и инструменты consult_fragment / read_fragment_report'),
            txt('fragmentName', 'Имя фрагмента'),
            chk('autoFragment', 'Запускать анализ автоматически (расходует токены)'),
            num('fragmentIntervalH', 'Интервал автозапуска, часов'),
            chk('fragmentIncludeChats', 'Читать фрагменты чатов при анализе'),
            num('fragmentMaxChars', 'Макс. размер данных для анализа, символов', 2000, 1000),
            area('fragmentPrompt', 'Характер фрагмента (системный промпт)', 6),
            '<h4>Прочее</h4>',
            num('maxChars', 'Лимит символов в ответе инструмента', 500, 500),
            num('maxChatsScanned', 'Макс. чатов при поиске и анализе'),
            area('summaryPrompt', 'Текст справки для Load', 7),
            `<div class="sab_btns">${abtn('reset_notes', '', 'Стереть дневник')}${abtn('reset_reports', '', 'Стереть отчёты')}</div>`,
        ].join('');
    },
};

function render() {
    if (!$('#sab_overlay').length) return;
    const pend = DB().suggestions.filter(x => x.status === 'pending').length;
    const TABS = [['overview', 'Обзор'], ['fragment', S().fragmentName], ['diary', 'Дневник'], ['sug', `Удаление${pend ? ' (' + pend + ')' : ''}`], ['eggs', 'Пасхалки'], ['settings', 'Настройки']];
    $('#sab_tabs').html(TABS.map(([k, l]) => `<div class="sab_tab sab_act ${k === curTab ? 'active' : ''}" data-act="tab" data-id="${k}">${esc(l)}</div>`).join(''));
    const body = $('#sab_body');
    const top = body.scrollTop();
    body.html(RENDER[curTab]());
    body.scrollTop(top);
}

// вызывается после записей из инструментов; настройки не перерисовываем, чтобы не сбивать ввод
function renderLists() { if (curTab !== 'settings') render(); }

function openMenu() {
    if ($('#sab_overlay').length) return;
    $('body').append(
        `<div id="sab_overlay"><div id="sab_panel"><div id="sab_head"><b>Self-Aware Bot</b>` +
        `<button class="menu_button sab_act" data-act="close">✕</button></div><div id="sab_tabs"></div><div id="sab_body"></div></div></div>`);
    render();
}
const closeMenu = () => $('#sab_overlay').remove();

function addWandButton() {
    if ($('#sab_wand').length || !$('#extensionsMenu').length) return;
    $('#extensionsMenu').append(
        `<div id="sab_wand" class="list-group-item flex-container flexGap5 sab_act" data-act="open_menu">` +
        `<div class="fa-solid fa-eye extensionsMenuExtensionButton"></div>Self-Aware Bot</div>`);
}

function buildDrawer() {
    $('#extensions_settings2').append(`
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>Self-Aware Bot</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <label class="checkbox_label"><input type="checkbox" class="sab_k" data-k="enabled" ${S().enabled ? 'checked' : ''}><span>Включено</span></label>
        <button class="menu_button sab_act" data-act="open_menu">Открыть меню</button>
        <small>Меню также есть в списке расширений (значок волшебной палочки слева от поля ввода).</small>
      </div>
    </div>`);
}

function bindEvents() {
    $(document).on('input change', '.sab_k', function () {
        const st = S();
        const k = this.dataset.k;
        st[k] = this.type === 'checkbox' ? this.checked : this.type === 'number' ? (Number(this.value) || DEFAULTS[k]) : this.value;
        save(); updatePrompt();
    });
    $(document).on('input', '.sab_draft', function () { askDraft = this.value; });
    $(document).on('click', '#sab_overlay', function (e) { if (e.target === this) closeMenu(); });
    $(document).on('click', '.sab_act', async function () {
        const { act, id } = this.dataset;
        const db = DB();
        if (act === 'open_menu') { openMenu(); return; }
        if (act === 'close') { closeMenu(); return; }
        if (act === 'tab') { curTab = id; render(); $('#sab_body').scrollTop(0); return; }
        if (act === 'run_fragment') {
            if (fragmentRunning) return;
            toastr.info(`${S().fragmentName} анализирует…`, 'Self-Aware Bot', { timeOut: 2500 });
            try { await runFragment(); toastr.success('Анализ готов.', S().fragmentName, { timeOut: 3000 }); }
            catch (e) { console.error(`[${MODULE}]`, e); toastr.error(e.message, S().fragmentName); }
            return;
        }
        if (act === 'ask_fragment') {
            const q = askDraft.trim();
            if (!q || fragmentAsking) return;
            fragmentAsking = true; fragmentOutput = ''; render();
            try { fragmentOutput = await askFragment(q); }
            catch (e) { console.error(`[${MODULE}]`, e); fragmentOutput = `Ошибка: ${e.message}`; }
            fragmentAsking = false; render();
            return;
        }
        if (act === 'del_note') db.notes = db.notes.filter(n => n.id !== id);
        else if (act === 'sug_done' || act === 'sug_dismiss') {
            const x = db.suggestions.find(v => v.id === id);
            if (x) x.status = act === 'sug_done' ? 'done' : 'dismissed';
        } else if (act === 'del_egg') db.eggs = db.eggs.filter(e => e.id !== id);
        else if (act === 'toggle_reveal') revealEggs = !revealEggs;
        else if (act === 'reset_notes' || act === 'reset_reports') {
            const c = ctx();
            const ok = await c.callGenericPopup(act === 'reset_notes' ? 'Стереть весь дневник бота? Это необратимо.' : 'Стереть все отчёты Фрагмента? Это необратимо.', c.POPUP_TYPE.CONFIRM);
            if (!ok) return;
            if (act === 'reset_notes') db.notes = []; else db.reports = [];
        }
        save(); render(); updatePrompt();
    });
}

// ---------- запуск ----------
jQuery(() => {
    S();
    $('<style id="sab_css">').text(CSS).appendTo('head');
    buildDrawer();
    addWandButton();
    bindEvents();
    registerTools();
    const { eventSource, event_types } = ctx();

    eventSource.on(event_types.APP_READY, () => {
        addWandButton(); updatePrompt(); checkEggs('date');
        setTimeout(maybeAutoRun, 8000);
    });
    eventSource.on(event_types.CHAT_CHANGED, () => {
        updatePrompt(); checkEggs('chat_open'); checkEggs('date');
        if (isActive()) maybeAutoRun();
    });
    eventSource.on(event_types.MESSAGE_SENT, id => checkEggs('keyword', { id }));
    eventSource.on(event_types.GENERATION_STARTED, (type, opts, dryRun) => {
        if (dryRun || type === 'quiet') return;
        if (isActive()) touchSession();
        updatePrompt();
    });
    eventSource.on(event_types.MESSAGE_RECEIVED, () => {
        if (isActive()) { DB().state.pendingGap = null; save(); }
        updatePrompt();
    });

    updatePrompt();
    console.log(`[${MODULE}] v3 loaded`);
});
