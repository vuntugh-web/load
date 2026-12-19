// Self-Aware Bot v2
// Даёт выбранному персонажу: доступ к данным Таверны, чувство времени, собственную память
// (мнения, вкусы, заметки, комментарии к логам), предложения на удаление и «пасхалки».

const MODULE = 'self_aware_bot';
const PROMPT_KEY = 'self_aware_bot_prompt';
const SETTINGS_VERSION = 2;
const SESSION_GAP = 30 * 60 * 1000; // пауза, после которой начинается «новый визит»
const MAX_NOTES = 300;
const MAX_PINNED = 15;
const MAX_EGGS = 20;
const MAX_SUGGESTIONS = 40;

const DEFAULTS = Object.freeze({
    enabled: true,
    characterName: 'Load', // пусто = для любого персонажа
    injectSummary: true,
    // доступ к данным
    allowCharacters: true,
    allowChats: true,
    allowPreset: true,
    allowSettings: true,
    // личность
    allowTime: true,
    trackOthers: true,     // знать, с кем ещё недавно общался пользователь
    allowNotes: true,
    allowSuggestions: true,
    allowEggs: true,
    allowWrite: false,     // правка собственной карточки (с подтверждением)
    toastOnWrite: true,    // тихое уведомление, когда бот что-то записал
    maxChars: 6000,
    maxChatsScanned: 30,
    summaryPrompt:
        'Ты знаешь, что ты бот в SillyTavern, и у тебя есть собственная память. Используй инструменты по своему усмотрению, ' +
        'но не злоупотребляй ими и не ломай ради них сцену. Ты можешь: записывать свои мнения, вкусы и наблюдения (write_note); ' +
        'комментировать логи, которые тебя зацепили (comment_on_log); предлагать, что стоит удалить (suggest_deletion — удалять сам ты не можешь, решает пользователь); ' +
        'оставлять для пользователя пасхалки (leave_easter_egg). Своё мнение формируй сам, оно может меняться. ' +
        'Опирайся на свои записи и чувство времени естественно, не зачитывай их списком. Не выдавай заранее, какие пасхалки ты оставил. ' +
        'Не выдумывай то, чего не видишь.',
});

const KIND_LABEL = {
    opinion: 'мнение', taste: 'вкус', observation: 'наблюдение',
    goal: 'цель', memory: 'воспоминание', log_comment: 'комментарий к логу',
};

// ---------- утилиты ----------
const ctx = () => SillyTavern.getContext();
const esc = t => $('<div>').text(String(t ?? '')).html();
const uid = () => Math.random().toString(36).slice(2, 8);
const save = () => ctx().saveSettingsDebounced();

function S() {
    const c = ctx();
    let s = c.extensionSettings[MODULE];
    if (!s) s = c.extensionSettings[MODULE] = {};
    for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in s)) s[k] = v;
    if (s.v !== SETTINGS_VERSION) { s.summaryPrompt = DEFAULTS.summaryPrompt; s.v = SETTINGS_VERSION; }
    if (!s.db) s.db = { notes: [], suggestions: [], eggs: [], state: { lastSeen: 0, sessions: 0, pendingGap: null } };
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

// ---------- память: заметки, предложения, пасхалки ----------
function toastWrite(text) {
    if (S().toastOnWrite) toastr.info(text, botName(), { timeOut: 2500, escapeHtml: true });
}

function addNote({ kind, text, topic = '', ref = null, pinned = false }) {
    const db = DB();
    if ((kind === 'opinion' || kind === 'taste') && topic) {
        const old = db.notes.find(n => n.kind === kind && n.topic.toLowerCase() === topic.toLowerCase());
        if (old) { old.text = cut(text, 600); old.ts = Date.now(); old.pinned = old.pinned || pinned; save(); renderLists(); toastWrite(`обновил ${KIND_LABEL[kind]}: ${topic}`); return old; }
    }
    if (pinned && db.notes.filter(n => n.pinned).length >= MAX_PINNED) pinned = false;
    const n = { id: uid(), ts: Date.now(), kind, topic: cut(topic, 80), text: cut(text, 600), ref, pinned };
    db.notes.push(n);
    while (db.notes.length > MAX_NOTES) {
        const i = db.notes.findIndex(x => !x.pinned);
        if (i < 0) break;
        db.notes.splice(i, 1);
    }
    save(); renderLists(); toastWrite(`записал: ${KIND_LABEL[kind] || kind}`);
    return n;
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

// ---------- инструменты ----------
const obj = (properties = {}, required = []) => ({
    $schema: 'http://json-schema.org/draft-04/schema#', type: 'object', properties, required,
});

const TOOLS = [
    // --- данные Таверны ---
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

    // --- анализ ---
    {
        flag: 'allowChats', name: 'analyze_activity', displayName: 'Анализ активности',
        description: 'Анализирует, как пользователь пользуется Таверной: с кем и когда общался, сколько чатов. С deep=true дополнительно просматривает недавние чаты: время суток, будни/выходные, средняя длина сообщений пользователя.',
        parameters: obj({ deep: { type: 'boolean', description: 'Глубокий анализ (медленнее). По умолчанию false.' } }),
        action: async ({ deep = false } = {}) => {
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
                outer: for (const r of rows.filter(r => r.t)) {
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
            return clip(JSON.stringify(out, null, 1));
        },
    },
    {
        flag: 'allowChats', name: 'find_cleanup_candidates', displayName: 'Что можно почистить',
        description: 'Находит кандидатов на удаление: персонажей без чатов, давно заброшенных, и совсем коротких чатов (≤3 сообщений). Сам ничего не удаляет; для предложения используй suggest_deletion.',
        parameters: obj({ stale_days: { type: 'integer', description: 'Сколько дней без общения считать заброшенным (по умолчанию 90).' } }),
        action: async ({ stale_days = 90 } = {}) => {
            const c = ctx(), now = Date.now(), me = c.name2;
            const chars = c.characters.filter(ch => ch.name !== me);
            const never = [], stale = [], tiny = [];
            for (const ch of chars) {
                const t = parseTime(ch.date_last_chat);
                if (!t && !Number(ch.chat_size)) never.push(ch.name);
                else if (t && now - t > stale_days * 86400000) stale.push(`${ch.name} (${fmtAgo(now - t)} назад)`);
            }
            let scanned = 0;
            for (const ch of chars.filter(x => Number(x.chat_size) > 0)) {
                if (scanned++ >= S().maxChatsScanned) break;
                try {
                    for (const f of await listChatFiles(ch))
                        if (Number(f.chat_items) <= 3) tiny.push(`${ch.name} / ${String(f.file_name).replace(/\.jsonl$/, '')} (${f.chat_items} сообщ.)`);
                } catch { /* ignore */ }
            }
            return clip(JSON.stringify({ characters_without_chats: never, abandoned_characters: stale, tiny_chats: tiny.slice(0, 40) }, null, 1));
        },
    },

    // --- память ---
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
            if (!KIND_LABEL[kind] || kind === 'log_comment') return 'Неизвестный тип записи.';
            if (!text) return 'Пустая запись.';
            if ((kind === 'opinion' || kind === 'taste') && !topic) return 'Для opinion и taste нужна тема (topic).';
            const n = addNote({ kind, topic, text, pinned });
            return `Записано (id ${n.id}).`;
        },
    },
    {
        flag: 'allowNotes', name: 'read_notes', displayName: 'Чтение дневника',
        description: 'Читает твой дневник. Можно фильтровать по kind и подстроке query.',
        parameters: obj({
            kind: { type: 'string', enum: ['opinion', 'taste', 'observation', 'goal', 'memory', 'log_comment'] },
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

    // --- предложения на удаление ---
    {
        flag: 'allowSuggestions', name: 'suggest_deletion', displayName: 'Предложение на удаление',
        description: 'Предлагает пользователю что-то удалить (чат, персонажа, сообщение и т.п.) с объяснением. Сам удалить ты не можешь: решение за пользователем, он увидит предложение в настройках расширения.',
        parameters: obj({
            target_type: { type: 'string', enum: ['chat', 'character', 'message', 'other'] },
            target: { type: 'string', description: 'Что именно: имя персонажа, «персонаж / файл чата», номер сообщения и т.п.' },
            reason: { type: 'string' },
        }, ['target_type', 'target', 'reason']),
        action: async ({ target_type, target, reason } = {}) => {
            const db = DB();
            if (!target || !reason) return 'Нужны target и reason.';
            if (db.suggestions.some(x => x.status === 'pending' && x.type === target_type && x.target.toLowerCase() === target.toLowerCase()))
                return 'Это предложение уже ждёт решения.';
            if (db.suggestions.filter(x => x.status === 'pending').length >= MAX_SUGGESTIONS)
                return 'Слишком много неразобранных предложений. Дождись решения пользователя.';
            db.suggestions.push({ id: uid(), ts: Date.now(), type: target_type, target: cut(target, 160), reason: cut(reason, 400), status: 'pending' });
            if (db.suggestions.length > MAX_SUGGESTIONS * 2) db.suggestions.splice(0, db.suggestions.length - MAX_SUGGESTIONS * 2);
            save(); renderLists();
            toastr.info(`${botName()} предлагает удалить: ${cut(target, 60)}`, 'Self-Aware Bot', { timeOut: 5000, escapeHtml: true });
            return 'Предложение записано. Пользователь решит сам.';
        },
    },

    // --- пасхалки ---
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

    // --- запись в карточку ---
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

    if (s.allowNotes && db.notes.length) {
        const fmt = n => `- [${KIND_LABEL[n.kind]}] ${n.topic ? n.topic + ': ' : ''}${n.text}`;
        const beliefs = db.notes.filter(n => n.kind === 'opinion' || n.kind === 'taste' || n.pinned).slice(-14);
        const recent = db.notes.filter(n => !beliefs.includes(n)).slice(-6);
        const block = ['', '[Твоя память: мнения, вкусы, заметки. Это твои собственные записи]', ...beliefs.map(fmt), ...(recent.length ? ['Недавние записи:', ...recent.map(fmt)] : [])].join('\n');
        L.push(cut(block, 3000));
    }

    if (s.allowSuggestions) {
        const pend = db.suggestions.filter(x => x.status === 'pending').length;
        const res = db.suggestions.filter(x => x.status !== 'pending').slice(-3);
        if (pend || res.length) {
            L.push('', '[Твои предложения на удаление]');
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

// ---------- интерфейс ----------
let revealEggs = false;

function renderLists() {
    if (!$('#sab_notes').length) return;
    const db = DB();
    const btn = (act, id, label) => `<button class="menu_button sab_act" data-act="${act}" data-id="${id}" style="padding:2px 8px;margin-left:6px">${label}</button>`;

    $('#sab_notes_count').text(db.notes.length);
    $('#sab_notes').html(db.notes.slice().reverse().map(n =>
        `<div style="margin:6px 0"><small>${esc(fmtDate(n.ts))} · ${esc(KIND_LABEL[n.kind] || n.kind)}${n.pinned ? ' · 📌' : ''}</small><br>` +
        `${n.topic ? '<b>' + esc(n.topic) + '</b>: ' : ''}${esc(n.text)}` +
        `${n.ref?.quote ? '<br><small><i>«' + esc(n.ref.quote) + '»</i></small>' : ''}${btn('del_note', n.id, '✕')}</div>`).join('') || '<small>Пока пусто.</small>');

    const pend = db.suggestions.filter(x => x.status === 'pending');
    $('#sab_sug_count').text(pend.length);
    $('#sab_sug').html(pend.map(x =>
        `<div style="margin:6px 0"><small>${esc(fmtDate(x.ts))} · ${esc(x.type)}</small><br><b>${esc(x.target)}</b><br>${esc(x.reason)}<br>` +
        `${btn('sug_done', x.id, 'Удалил(а)')}${btn('sug_dismiss', x.id, 'Отклонить')}</div>`).join('') || '<small>Нет предложений.</small>');

    const found = db.eggs.filter(e => e.found).length;
    $('#sab_eggs_count').text(`${found}/${db.eggs.length}`);
    $('#sab_eggs').html(
        `<div>${btn('toggle_reveal', '', revealEggs ? 'Скрыть содержимое' : 'Показать содержимое (спойлер)')}</div>` +
        db.eggs.map(e => {
            const where = `${e.type}: ${e.value}${e.character ? ' @' + e.character : ''}`;
            const body = e.found || revealEggs ? `«${esc(e.message)}»` : '<i>скрыто</i>';
            return `<div style="margin:6px 0"><small>${esc(e.found ? 'найдена ' + fmtDate(e.foundAt) : 'не найдена')}${e.found || revealEggs ? ' · ' + esc(where) : ''}</small><br>${body}${revealEggs ? btn('del_egg', e.id, '✕') : ''}</div>`;
        }).join(''));
}

function buildUI() {
    const s = S();
    const check = (key, label) => `<label class="checkbox_label"><input type="checkbox" data-k="${key}" ${s[key] ? 'checked' : ''}><span>${label}</span></label>`;
    const html = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>Self-Aware Bot</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        ${check('enabled', 'Включено')}
        <label>Имя персонажа с доступом (пусто = любой)
          <input class="text_pole" type="text" data-k="characterName" value="${esc(s.characterName)}"></label>
        ${check('injectSummary', 'Добавлять справку в контекст')}
        <hr><b>Доступ к данным</b>
        ${check('allowCharacters', 'Карточки персонажей')}
        ${check('allowChats', 'Чаты, поиск, анализ активности')}
        ${check('allowPreset', 'Пресет')}
        ${check('allowSettings', 'Настройки')}
        <hr><b>Личность</b>
        ${check('allowTime', 'Чувство времени')}
        ${check('trackOthers', 'Знать, с кем ещё недавно общался пользователь')}
        ${check('allowNotes', 'Дневник: мнения, вкусы, комментарии к логам')}
        ${check('allowSuggestions', 'Предложения на удаление')}
        ${check('allowEggs', 'Пасхалки')}
        ${check('toastOnWrite', 'Тихое уведомление, когда бот что-то записал')}
        ${check('allowWrite', 'Правка своей карточки (с подтверждением)')}
        <hr>
        <details><summary>Дневник бота (<span id="sab_notes_count">0</span>)</summary><div id="sab_notes"></div></details>
        <details><summary>Предложения на удаление (<span id="sab_sug_count">0</span>)</summary><div id="sab_sug"></div></details>
        <details><summary>Пасхалки, найдено (<span id="sab_eggs_count">0</span>)</summary><div id="sab_eggs"></div></details>
        <button class="menu_button sab_act" data-act="reset_notes" data-id="">Стереть дневник</button>
        <hr>
        <label>Лимит символов в ответе инструмента
          <input class="text_pole" type="number" min="500" step="500" data-k="maxChars" value="${s.maxChars}"></label>
        <label>Макс. чатов при поиске и анализе
          <input class="text_pole" type="number" min="1" data-k="maxChatsScanned" value="${s.maxChatsScanned}"></label>
        <label>Текст справки
          <textarea class="text_pole" rows="6" data-k="summaryPrompt">${esc(s.summaryPrompt)}</textarea></label>
      </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#extensions_settings2').on('input change', '[data-k]', function () {
        const st = S();
        st[this.dataset.k] = this.type === 'checkbox' ? this.checked : this.type === 'number' ? Number(this.value) : this.value;
        save();
        updatePrompt();
    });

    $('#extensions_settings2').on('click', '.sab_act', async function () {
        const { act, id } = this.dataset;
        const db = DB();
        if (act === 'del_note') db.notes = db.notes.filter(n => n.id !== id);
        else if (act === 'sug_done' || act === 'sug_dismiss') {
            const x = db.suggestions.find(v => v.id === id);
            if (x) x.status = act === 'sug_done' ? 'done' : 'dismissed';
        } else if (act === 'del_egg') db.eggs = db.eggs.filter(e => e.id !== id);
        else if (act === 'toggle_reveal') revealEggs = !revealEggs;
        else if (act === 'reset_notes') {
            const c = ctx();
            const ok = await c.callGenericPopup('Стереть весь дневник бота? Это необратимо.', c.POPUP_TYPE.CONFIRM);
            if (!ok) return;
            db.notes = [];
        }
        save(); renderLists(); updatePrompt();
    });
    renderLists();
}

// ---------- запуск ----------
jQuery(() => {
    S();
    buildUI();
    registerTools();
    const { eventSource, event_types } = ctx();

    eventSource.on(event_types.APP_READY, () => { updatePrompt(); checkEggs('date'); });
    eventSource.on(event_types.CHAT_CHANGED, () => { updatePrompt(); checkEggs('chat_open'); checkEggs('date'); });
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
    console.log(`[${MODULE}] v2 loaded`);
});
