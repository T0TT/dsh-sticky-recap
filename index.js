/**
 * Host half of dsh-sticky-recap ("小纸条").
 *
 * One job: keep a short "where did this task stop, what is the next move" line
 * for a session, ready before the user switches back to it.
 *
 * Five rules shape the code:
 *
 * 1. A line is generated once per **completed turn**, and only for a turn that
 *    completed. `lastTurnEndSeq()` returns -1 while a newer turn is in flight,
 *    so a page that polls mid-answer is served the previous line instead of
 *    paying for a summary of a half-written reply.
 * 2. The result is persisted next to the profile, keyed by that seq, so a DSH
 *    restart does not re-buy every conversation's summary. A cold read is a
 *    cache hit whenever the session has not moved on.
 * 3. Nothing is written into the session log. A plugin may not append a new
 *    event type (an unknown stored type makes the Session refuse to reopen),
 *    so the line lives here as a derived cache and is regenerated from the log
 *    if the cache is ever lost.
 * 4. The settings the Plugins page edits live in `settings.json` in this
 *    plugin's own data directory, next to the cache. The API keys belong there
 *    and not in the profile yml, and the browser only ever learns whether a key
 *    is set — never the key itself.
 * 5. Own models are a **queue**: providers in settings order, each provider's
 *    models in list order. A model that fails is skipped for a cooldown, so a
 *    provider that ran out of quota rolls over to the next one by itself.
 *    Usage counters are in memory and reset with the host, like the ghost-text
 *    plugin's.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'sticky-recap';
export const inject = ['llm', 'sessions'];

/** Route the browser half reads the cached line from. */
const ROUTE = '/api/sticky-recap';
/** Explicit "write the line for the newest turn" route. */
const GENERATE_ROUTE = '/api/sticky-recap/generate';
/** Outline/history route: list, plan a backfill, or run one batch. */
const HISTORY_ROUTE = '/api/sticky-recap/history';
/** One turn's full text, read on demand when a raw row is expanded. */
const TURN_ROUTE = '/api/sticky-recap/turn';

/** Per-conversation display state: open, folded (hidden, still written) or muted. */
const PREFS_ROUTE = '/api/sticky-recap/prefs';

/** User-written notes: independent of recap generation and model context. */
const MEMO_ROUTE = '/api/sticky-recap/memo';
/** One read-only snapshot per finder open; filtering stays in the client. */
const MEMO_SEARCH_ROUTE = '/api/sticky-recap/memo-search';

/** The settings page's read-only conversation board. */
const BOARD_ROUTE = '/api/sticky-recap/board';

/** The three per-conversation states; `open` is the default and is never stored. */
const SESSION_MODES = new Set(['open', 'folded', 'muted']);

/** How many per-conversation states the file keeps. */
const PREFS_LIMIT = 1000;

/** Route the settings card reads and writes through. */
const SETTINGS_ROUTE = '/api/sticky-recap/settings';

/** Route the settings card's "test connection" button posts to. */
const TEST_ROUTE = '/api/sticky-recap/test';

/** Route the settings card's diagnostics panel reads. */
const STATS_ROUTE = '/api/sticky-recap/stats';

/** Route the settings card's speed test posts to. */
const BENCH_ROUTE = '/api/sticky-recap/bench';

/** Route the settings card's clear buttons post to. */
const CLEAR_ROUTE = '/api/sticky-recap/clear';

/** Generation knobs that stay in the row config (cordis.patch.yml). */
const DEFAULTS = {
	turns: 2,
	maxInputChars: 4000,
	maxOutputTokens: 600,
	timeoutMs: 45000,
};

/** Ready-made providers; the card offers the same ids. */
const PRESETS = {
	modelscope: {
		name: '魔搭 ModelScope',
		baseUrl: 'https://api-inference.modelscope.cn/v1',
		models: ['Qwen/Qwen3.5-35B-A3B', 'Qwen/Qwen3.8-Flash-Next', 'nex-agi/Nex-N2.5-mini', 'Qwen/Qwen3.5-27B'],
	},
	siliconflow: {
		name: '硅基流动 SiliconFlow',
		baseUrl: 'https://api.siliconflow.cn/v1',
		models: ['Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-V4-Flash', 'Qwen/Qwen3.6-35B-A3B'],
	},
	deepseek: {
		name: 'DeepSeek',
		baseUrl: 'https://api.deepseek.com',
		models: ['deepseek-flash'],
	},
	custom: { name: '自定义', baseUrl: '', models: [] },
};

const PRESET_IDS = new Set(Object.keys(PRESETS));

/** Font sizes the line may use, in pixels. */
const FONT_SIZES = new Set(['small', 'normal', 'large']);

/** Longest accepted line, in code points; longer model output is clipped. */
const MAX_LINE = 80;

/** How many sessions keep a cached line. */
const CACHE_LIMIT = 200;

/** Longest backfill batch the card may ask for, in turns. */
const BATCH_LIMIT = 8;

/** Characters of one turn a backfill call may carry, and the whole call's budget. */
const BATCH_TURN_CHARS = 700;
const BATCH_CHARS = 12000;

/** How many note lines the history file keeps across every session. */
const HISTORY_LIMIT = 20000;

/** How long a batch of cache writes may wait before hitting the disk. */
const SAVE_DELAY_MS = 1200;

/** How many providers / models per provider the card may keep. */
const MAX_PROVIDERS = 8;
const MAX_MODELS = 8;

/** How many calls the diagnostics keep; the panel scrolls through them. */
const RECENT_LIMIT = 200;

/** How long a model that failed is skipped before it is tried again. */
const FAILURE_COOLDOWN_MS = 10 * 60_000;

/** The probe the "test connection" and speed test buttons run. */
const PROBE_SYSTEM = 'You are a connectivity probe. Reply with exactly the word OK and nothing else.';

/** One fresh install starts with the ModelScope provider, key still empty. */
const SEED_PROVIDER = {
	id: 'modelscope',
	preset: 'modelscope',
	name: '魔搭 ModelScope',
	baseUrl: PRESETS.modelscope.baseUrl,
	models: [PRESETS.modelscope.models[0]],
};

/**
 * Everything the settings card owns: on/off, the own-model queue, how much
 * conversation is handed over, and how the line looks. Keys are write-only over
 * HTTP and live in `apiKeys`, keyed by provider id.
 */
const SETTINGS_DEFAULTS = {
	enabled: true,
	source: 'session',
	providers: [],
	apiKeys: {},
	mode: 'progress',
	maxChars: 30,
	opacity: 1,
	fontSize: 'normal',
	showLabel: true,
	showMemoLabel: true,
	batchSize: 3,
	pricePerCall: 0,
	// A conversation the scheduler has delivered into starts muted: nobody is
	// waiting to read its note while the task runs unattended. The switch keeps
	// that a preference, not a hard rule.
	scheduledMuted: true,
};

/** The three shapes the line can take; the settings card picks one. */
const LINE_MODES = new Set(['progress', 'both', 'intent']);

/**
 * What each mode asks the model for: the job in one clause, the extra rules,
 * and one example so the shape is unambiguous. `progress` is the original
 * behaviour and stays the default.
 */
const LINE_MODE_TEXT = {
	progress: {
		focus: 'where the task stopped and what the next move is',
		rules: [
			'- State first, then the next move. If the task is waiting for the user, say exactly what it waits for.',
			'- If the last turn only answered a question and nothing is pending, say what was settled.',
		],
		example: '已定小纸条方案，等你说开始动手。/ 改完设置页，还差你确认图标',
	},
	both: {
		focus: 'what they actually asked for, and then where the task stopped',
		rules: [
			'- Two clauses on one line, separated by "；" (or "; " in other languages).',
			'- First clause: what the user was actually asking for, in their own terms — compress their whole message, however roundabout, into that one clause.',
			'- Second clause: where the task stopped and what the next move is.',
		],
		example: '你要的是长消息先复述；草稿已给，等你确认。',
	},
	intent: {
		focus: 'what they actually asked for',
		rules: [
			'- Say only what the user was asking for, in their own terms. No progress, no next step, no "已…".',
			'- Compress a long, roundabout message down to its actual request.',
		],
		example: '你要的是长消息先复述，别直接答。',
	},
};

/** The system prompt the line is written with, given the mode and the cap. */
function linePrompt(mode, maxChars) {
	const shape = LINE_MODE_TEXT[mode] ?? LINE_MODE_TEXT.progress;
	const cap = Number.isFinite(maxChars) ? maxChars : 30;
	const words = Math.max(6, Math.round(cap / 2.5));
	return [
		'You write the one-line "resume note" for a coding-assistant session, in the language the conversation is written in.',
		`The user runs several conversations at once and jumps between them. When they come back to this one, this single line must tell them ${shape.focus}.`,
		'Rules:',
		`- One line only. At most ${cap} Chinese characters, or about ${words} words in other languages.`,
		'- Second person, plain speech. Address the user as "你" (or "you"). Never write "本对话", "用户", "the assistant", or "the session".',
		...shape.rules,
		'- No lists, no quotes, no markdown, no headings, no explanation before or after.',
		`Examples: ${shape.example}`,
		'Output only that line.',
	].join('\n');
}

/** The prompt a backfill call uses: several numbered turns, one line each. */
function batchPrompt(mode, maxChars, count) {
	const shape = LINE_MODE_TEXT[mode] ?? LINE_MODE_TEXT.progress;
	const cap = Number.isFinite(maxChars) ? maxChars : 30;
	const words = Math.max(6, Math.round(cap / 2.5));
	return [
		'You write the one-line "resume notes" for a coding-assistant session, in the language the conversation is written in.',
		`The user scrolls back through several turns of one conversation and needs, for each turn, what it was about and ${shape.focus}.`,
		`For every numbered turn you are given, write ONE line. Return exactly ${count} lines, in turn order.`,
		'Start each line with its turn number, a dot and a space — for example "3. 已改…". Write nothing before or after the lines.',
		'Rules for every line:',
		`- At most ${cap} Chinese characters, or about ${words} words in other languages.`,
		'- Second person, plain speech. Address the user as "你" (or "you"). Never write "本对话", "用户", "the assistant", or "the session".',
		...shape.rules,
		'- No lists, no quotes, no markdown, no headings.',
	].join('\n');
}

/** Split a numbered batch answer into per-turn lines; unparsed turns are reported back. */
function parseBatchLines(text, wanted) {
	const byTurn = new Map();
	for (const raw of String(text ?? '').split(/\r?\n/u)) {
		const line = raw.trim().replace(/^[-*•]\s*/u, '');
		const match = /^(\d+)\s*[.、)．:：]\s*(.*)$/u.exec(line);
		if (match === null) continue;
		const turn = Number(match[1]);
		if (!wanted.includes(turn)) continue;
		const cleaned = cleanLine(match[2]);
		if (cleaned !== '') byTurn.set(turn, cleaned);
	}
	const lines = wanted.map((turn) => ({ turn, text: byTurn.get(turn) ?? '' }));
	return { lines, missing: lines.filter((item) => item.text === '').map((item) => item.turn) };
}

/** Merge the row config over the defaults, ignoring non-object values. */
function readConfig(raw) {
	const config = { ...DEFAULTS };
	if (raw === null || typeof raw !== 'object') return config;
	for (const key of Object.keys(DEFAULTS)) {
		const value = raw[key];
		if (value === undefined || value === null) continue;
		if (typeof value === typeof DEFAULTS[key]) config[key] = value;
	}
	config.turns = Math.min(Math.max(Math.trunc(Number(config.turns)) || 2, 1), 6);
	config.maxInputChars = Math.max(Math.trunc(Number(config.maxInputChars)) || 4000, 500);
	config.maxOutputTokens = Math.max(Math.trunc(Number(config.maxOutputTokens)) || 600, 64);
	config.timeoutMs = Math.max(Math.trunc(Number(config.timeoutMs)) || 45000, 5000);
	return config;
}

/** One provider's fields, trimmed and capped; undefined when unusable. */
function sanitizeProvider(raw, index) {
	if (raw === null || typeof raw !== 'object') return undefined;
	const preset = PRESET_IDS.has(raw.preset) ? raw.preset : 'custom';
	const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
	const models = Array.isArray(raw.models)
		? raw.models
			.filter((model) => typeof model === 'string' && model.trim() !== '')
			.map((model) => model.trim())
			.filter((model, at, all) => all.indexOf(model) === at)
			.slice(0, MAX_MODELS)
		: [];
	const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(raw.id) ? raw.id : `p${index}`;
	const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : PRESETS[preset].name;
	return { id, preset, name, baseUrl, models };
}

/** Turn the pre-queue settings shape into the queue shape. */
function legacyProviders(raw) {
	const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
	const model = typeof raw.model === 'string' ? raw.model.trim() : '';
	if (baseUrl === '' && model === '') return [];
	const provider = {
		id: 'modelscope',
		preset: PRESET_IDS.has(raw.preset) ? raw.preset : 'custom',
		name: '',
		baseUrl,
		models: model === '' ? [] : [model],
	};
	return [{ ...sanitizeProvider(provider, 0), name: provider.name === '' ? PRESETS[provider.preset].name : provider.name }];
}

/** Read one stored provider list, or empty when there is none. */
function readProviders(raw) {
	const list = Array.isArray(raw.providers) ? raw.providers : legacyProviders(raw);
	const providers = [];
	const seen = new Set();
	for (const [index, candidate] of list.entries()) {
		const provider = sanitizeProvider(candidate, index);
		if (provider === undefined) continue;
		if (seen.has(provider.id)) provider.id = `${provider.id}-${index}`;
		seen.add(provider.id);
		providers.push(provider);
		if (providers.length >= MAX_PROVIDERS) break;
	}
	return providers;
}

/** Read the per-provider keys, dropping malformed entries. */
function readKeys(raw, providers) {
	const keys = {};
	const ids = new Set(providers.map((provider) => provider.id));
	const source = raw !== null && typeof raw === 'object' && raw.apiKeys !== null && typeof raw.apiKeys === 'object' ? raw.apiKeys : {};
	for (const [id, key] of Object.entries(source)) {
		if (!ids.has(id)) continue;
		if (typeof key !== 'string') continue;
		const text = key.trim();
		if (text === '' || keyProblem(text) !== undefined) continue;
		keys[id] = text;
	}
	// The pre-queue shape kept one key beside one address.
	if (Object.keys(keys).length === 0 && providers.length === 1 && typeof raw?.apiKey === 'string' && raw.apiKey.trim() !== '') {
		const text = raw.apiKey.trim();
		if (keyProblem(text) === undefined) keys[providers[0].id] = text;
	}
	return keys;
}

/** Validate a stored settings object; anything unusable falls back to a default. */
function readSettings(raw, fallbackTurns) {
	const settings = {
		...SETTINGS_DEFAULTS,
		providers: [{ ...SEED_PROVIDER, models: [...SEED_PROVIDER.models] }],
		apiKeys: {},
		turns: fallbackTurns,
	};
	if (raw === null || typeof raw !== 'object') return settings;
	if (typeof raw.enabled === 'boolean') settings.enabled = raw.enabled;
	if (raw.source === 'own' || raw.source === 'session') settings.source = raw.source;
	const providers = readProviders(raw);
	if (providers.length > 0) settings.providers = providers;
	settings.apiKeys = readKeys(raw, settings.providers);
	if (typeof raw.showLabel === 'boolean') settings.showLabel = raw.showLabel;
	if (typeof raw.showMemoLabel === 'boolean') settings.showMemoLabel = raw.showMemoLabel;
	if (typeof raw.scheduledMuted === 'boolean') settings.scheduledMuted = raw.scheduledMuted;
	if (LINE_MODES.has(raw.mode)) settings.mode = raw.mode;
	const maxChars = Math.trunc(Number(raw.maxChars));
	if (Number.isFinite(maxChars)) settings.maxChars = Math.min(Math.max(maxChars, 20), 80);
	if (FONT_SIZES.has(raw.fontSize)) settings.fontSize = raw.fontSize;
	if (Number.isFinite(Number(raw.opacity))) settings.opacity = Math.min(Math.max(Number(raw.opacity), 0.2), 1);
	const turns = Math.trunc(Number(raw.turns));
	if (Number.isFinite(turns) && turns > 0) settings.turns = Math.min(turns, 6);
	if (raw.batchSize === 'all') settings.batchSize = 'all';
	else {
		const batchSize = Math.trunc(Number(raw.batchSize));
		if (Number.isFinite(batchSize) && batchSize > 0) settings.batchSize = Math.min(batchSize, BATCH_LIMIT);
	}
	if (Number.isFinite(Number(raw.pricePerCall)) && Number(raw.pricePerCall) >= 0) {
		settings.pricePerCall = Math.min(Number(raw.pricePerCall), 1000);
	}
	return settings;
}

/** Join one message's text blocks into one line. */
function textOf(content) {
	if (!Array.isArray(content)) return '';
	let text = '';
	for (const block of content) {
		if (block === null || typeof block !== 'object' || block.type !== 'text') continue;
		if (typeof block.text !== 'string') continue;
		text += text === '' ? block.text : ` ${block.text}`;
	}
	return text.replace(/\s+/gu, ' ').trim();
}

/**
 * The same blocks for reading, not for summarizing: newlines and indentation
 * stay, because the raw view shows the message as it was written (code blocks
 * and lists included). Only leading/trailing space is dropped.
 */
function displayText(content) {
	if (!Array.isArray(content)) return '';
	const parts = [];
	for (const block of content) {
		if (block === null || typeof block !== 'object' || block.type !== 'text') continue;
		if (typeof block.text !== 'string') continue;
		const text = block.text.replace(/\r\n?/gu, '\n').trim();
		if (text !== '') parts.push(text);
	}
	return parts.join('\n\n');
}

/**
 * One turn's whole text, in log order: every message the user sent in it, and
 * every assistant message it produced. The outline's `turnOutline` projection
 * only carries capped previews (50 / 120 chars), so the raw view asks for this
 * when a row is opened instead of paying for full text on every list read.
 */
function turnText(events, turn) {
	const user = [];
	const assistant = [];
	let current;
	for (const event of events) {
		if (event.type === 'turn/start') {
			const raw = Number(event.data?.turn);
			current = Number.isSafeInteger(raw) ? raw : undefined;
			continue;
		}
		if (event.type === 'turn/end') {
			current = undefined;
			continue;
		}
		if (current !== turn) continue;
		if (event.type === 'user/message') {
			if (event.data?.source?.kind !== 'user') continue;
			const text = displayText(event.data.content);
			if (text !== '') user.push(text);
			continue;
		}
		if (event.type === 'assistant/message') {
			const text = displayText(event.data?.message?.content);
			if (text !== '') assistant.push(text);
		}
	}
	return { user: user.join('\n\n'), assistant: assistant.join('\n\n') };
}

/**
 * Every turn of the log, oldest first: its number, whether it ended, the human
 * prompt and the last reply. The number is the same one the `turnOutline`
 * projection gives the chat rail, so history lines are keyed by it.
 */
function turnIndex(events) {
	const turns = [];
	let current;
	for (const event of events) {
		if (event.type === 'turn/start') {
			const raw = Number(event.data?.turn);
			current = {
				turn: Number.isSafeInteger(raw) ? raw : turns.length,
				seq: event.seq,
				ended: false,
				user: '',
				assistant: '',
			};
			turns.push(current);
			continue;
		}
		if (current === undefined) continue;
		if (event.type === 'turn/end') {
			current.ended = true;
			continue;
		}
		if (event.type === 'user/message') {
			if (event.data?.source?.kind !== 'user') continue;
			if (current.user !== '') continue;
			current.user = textOf(event.data.content);
			continue;
		}
		if (event.type === 'assistant/message') {
			const text = textOf(event.data?.message?.content);
			if (text !== '') current.assistant = text;
		}
	}
	return turns;
}

/** Memo anchors exclude legacy synthetic fallback numbers and duplicate starts. */
function memoTurnIndex(events) {
	const starts = events.filter((event) => event.type === 'turn/start');
	const seen = new Set();
	return turnIndex(events).filter((item, index) => {
		const turn = starts[index]?.data?.turn;
		if (!Number.isSafeInteger(turn) || turn !== item.turn || seen.has(turn)) return false;
		seen.add(turn);
		return true;
	});
}

/** Bounded, Unicode-safe display excerpts; no generated summary or model input. */
function memoExcerpt(text, limit) {
	const points = [...String(text ?? '').replace(/\s+/gu, ' ').trim()];
	return points.length <= limit ? points.join('') : `${points.slice(0, limit - 1).join('')}…`;
}

/** The newest `n` turns, oldest first, truncated to `budget` characters. */
function frameTurns(list, n, budget) {
	const tail = list.slice(-n);
	let left = budget;
	const framed = [];
	for (const turn of tail) {
		const user = turn.user.slice(0, Math.max(left, 200));
		left -= user.length;
		const assistant = turn.assistant.slice(0, Math.max(left, 200));
		left -= assistant.length;
		framed.push({ user, assistant });
	}
	return framed;
}

/** Take the first non-empty line, drop wrapping punctuation, and clip. */
function cleanLine(text) {
	const lines = String(text ?? '').split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '');
	const first = lines[0] ?? '';
	const stripped = first.replace(/^[-*•\d.、)\s]+/u, '').replace(/^["'“”「」『』`]+|["'“”「」『』`。]+$/gu, '').trim();
	const points = [...stripped];
	return points.length > MAX_LINE ? `${points.slice(0, MAX_LINE).join('')}…` : stripped;
}

/** A JSON response with the gateway's usual content type. */
function json(status, value) {
	return new Response(JSON.stringify(value), {
		status,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store',
		},
	});
}

/** A failure message safe to show in the card: no headers, no key echoed. */
function describeError(error) {
	if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求超时';
	return String(error?.message ?? error);
}

/**
 * A token goes into an HTTP header, so it has to be printable ASCII. A pasted
 * sentence or a full-width character would otherwise reach `fetch` and fail
 * there with an unreadable ByteString error.
 */
function keyProblem(key) {
	const text = String(key ?? '');
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code < 0x21 || code > 0x7e) {
			return `API Key 第 ${index + 1} 个字符是「${text[index]}」，令牌只能是英文字母、数字和符号，请重新粘贴`;
		}
	}
	return undefined;
}

/**
 * Subagent sessions are driven by their parent, not typed into. The creation
 * header is the only place that says so: it lives on `session.header`, outside
 * the event log, and the log starts at the first turn.
 */
function isSubagentSession(session) {
	const header = session?.header;
	if (header === null || typeof header !== 'object') return false;
	return header.origin === 'subagent' || Number(header.delegationDepth) > 0;
}

/** The conversation's current title, from the newest `session/title` event. */
function sessionTitleOf(events) {
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event.type !== 'session/title') continue;
		const title = event.data?.title;
		if (typeof title === 'string' && title.trim() !== '') return title.trim();
	}
	return '';
}

/**
 * Seq of the newest completed turn, or -1 while a turn is still running.
 * A turn that has begun since the last `turn/end` is exactly the state a
 * summary must not be derived from yet.
 */
function lastTurnEndSeq(events) {
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event.type === 'turn/end') return event.seq;
		if (event.type === 'turn/start') return -1;
	}
	return -1;
}

/** The directory holding this plugin's own state, or undefined when unknown. */
function resolveStateDir() {
	const profile = process.env.DSH_PROFILE_DIR ?? '';
	const home = process.env.DSH_HOME ?? '';
	const base = profile !== '' ? path.join(profile, 'plugin-data') : home !== '' ? path.join(home, 'plugin-data') : '';
	if (base === '') return undefined;
	const dir = path.join(base, 'dsh-sticky-recap');
	try {
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	} catch {
		return undefined;
	}
}

/** Read the persisted lines; anything unreadable starts from empty. */
function loadRecaps(dir) {
	if (dir === undefined) return new Map();
	try {
		const raw = fs.readFileSync(path.join(dir, 'recaps.json'), 'utf8');
		const parsed = JSON.parse(raw);
		const entries = Object.entries(parsed).filter(([, value]) => (
			value !== null && typeof value === 'object' && typeof value.text === 'string' && Number.isFinite(value.seq)
		));
		return new Map(entries);
	} catch {
		return new Map();
	}
}

/**
 * Read the persisted per-turn lines; anything unreadable starts from empty.
 *
 * Each turn keeps one line per style (plus `''` for lines written before the
 * style was recorded). The flat `{ text, at, mode }` shape of 0.7.x is folded
 * into that map on load, so an upgrade never loses what was already generated.
 */
function loadHistory(dir) {
	const map = new Map();
	if (dir === undefined) return map;
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
		for (const [sessionId, turns] of Object.entries(parsed ?? {})) {
			if (turns === null || typeof turns !== 'object') continue;
			const lines = new Map();
			for (const [key, value] of Object.entries(turns)) {
				const turn = Number(key);
				if (!Number.isSafeInteger(turn)) continue;
				if (value === null || typeof value !== 'object') continue;
				const byMode = {};
				if (value.lines !== null && typeof value.lines === 'object') {
					for (const [mode, line] of Object.entries(value.lines)) {
						if (mode !== '' && !LINE_MODES.has(mode)) continue;
						if (line === null || typeof line !== 'object' || typeof line.text !== 'string') continue;
						byMode[mode] = { text: line.text, at: Number(line.at) || 0 };
					}
				} else if (typeof value.text === 'string') {
					const mode = LINE_MODES.has(value.mode) ? value.mode : '';
					byMode[mode] = { text: value.text, at: Number(value.at) || 0 };
				}
				if (Object.keys(byMode).length > 0) lines.set(turn, { lines: byMode });
			}
			if (lines.size > 0) map.set(sessionId, lines);
		}
	} catch {
		// Missing or broken files simply start a new history.
	}
	return map;
}

/** Manual notes are not an evictable cache. Refuse to overwrite a broken file. */
function loadMemos(dir) {
	const map = new Map();
	if (dir === undefined) return { map };
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(dir, 'memos.json'), 'utf8'));
		if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid memos.json');
		for (const [sessionId, rows] of Object.entries(raw)) {
			if (!Array.isArray(rows)) throw new Error('invalid memo list');
			const ids = new Set();
			const notes = rows.map((row) => {
				if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id === '' || ids.has(row.id)
					|| typeof row.text !== 'string' || !Number.isSafeInteger(row.turn) || !Number.isFinite(row.at)) throw new Error('invalid memo');
				ids.add(row.id);
				return { id: row.id, text: row.text, turn: row.turn, at: row.at };
			});
			if (notes.length > 0) map.set(sessionId, notes);
		}
		return { map };
	} catch (error) {
		return error?.code === 'ENOENT' ? { map } : { map: new Map(), error };
	}
}

/** Replace notes only after the atomic rename succeeds; never acknowledge RAM-only saves. */
function storeMemos(dir, memos) {
	if (dir === undefined) throw new Error('memo storage is unavailable');
	const file = path.join(dir, 'memos.json');
	const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(Object.fromEntries(memos), null, '\t')}\n`, { encoding: 'utf8', flag: 'wx' });
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.unlinkSync(temporary); } catch { /* Nothing to clean if creation itself failed. */ }
		throw error;
	}
}

/** Read `settings.json`; a missing or broken file is the defaults. */
function loadSettings(dir, fallbackTurns) {
	if (dir === undefined) return readSettings(undefined, fallbackTurns);
	try {
		return readSettings(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')), fallbackTurns);
	} catch {
		return readSettings(undefined, fallbackTurns);
	}
}

/**
 * Read the per-conversation states. `open` is normally the absence of an
 * entry, but a conversation the scheduler drives defaults to `muted`, so its
 * explicit `open` has to be stored to survive a restart. The file is small
 * and rewritten only when a user flips a switch.
 */
function loadPrefs(dir) {
	const map = new Map();
	if (dir === undefined) return map;
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8'));
		for (const [sessionId, value] of Object.entries(parsed ?? {})) {
			if (value === null || typeof value !== 'object') continue;
			const entry = { at: Number(value.at) || 0 };
			if (SESSION_MODES.has(value.mode)) entry.mode = value.mode;
			if (typeof value.memoFolded === 'boolean') entry.memoFolded = value.memoFolded;
			if (entry.mode !== undefined || entry.memoFolded !== undefined) map.set(sessionId, entry);
		}
	} catch {
		// Missing or broken files simply start with every conversation open.
	}
	return map;
}

/**
 * Session ids audited as subagents, from `subagents.json`.
 *
 * A one-off scan of the session store writes this list; the host prunes these
 * ids on every start, so a host that was still running while the audit ran
 * cannot write its stale in-memory rows back on shutdown.
 */
function loadSubagents(dir) {
	if (dir === undefined) return new Set();
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'subagents.json'), 'utf8'));
		const ids = Array.isArray(parsed?.ids) ? parsed.ids : [];
		return new Set(ids.filter((id) => typeof id === 'string' && id !== ''));
	} catch {
		return new Set();
	}
}

/**
 * Session ids DSH's own scheduler has delivered into, read from
 * `<DSH_HOME>/storages/schedule.json`.
 *
 * Every conversation a task ever delivered into counts, whether the scheduler
 * opened it or the task is pinned to a conversation someone works in: both are
 * conversations where a run happens unattended, and the line would otherwise
 * cost one model call per run. Delivery names its target session;
 * `involvedSessionIds` keeps the sessions a task ever touched. A hand-flipped
 * `open` still wins over this default and is written down to survive a restart.
 * Anything missing or unreadable yields an empty set, and the default stays
 * `open`.
 */
function readScheduledSessions(file) {
	const ids = new Set();
	try {
		const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
		const tasks = parsed?.tables?.tasks;
		if (tasks === null || typeof tasks !== 'object') return ids;
		for (const entry of Object.values(tasks)) {
			if (entry === null || typeof entry !== 'object') continue;
			const involved = Array.isArray(entry.involvedSessionIds) ? entry.involvedSessionIds : [];
			for (const id of involved) if (typeof id === 'string' && id !== '') ids.add(id);
			const last = entry.lastDelivery?.targetSessionId;
			if (typeof last === 'string' && last !== '') ids.add(last);
			const records = Array.isArray(entry.deliveryHistory?.records) ? entry.deliveryHistory.records : [];
			for (const record of records) {
				const id = record?.targetSessionId;
				if (typeof id === 'string' && id !== '') ids.add(id);
			}
			const fixed = entry.target?.sessionId;
			if (typeof fixed === 'string' && fixed !== '') ids.add(fixed);
		}
	} catch {
		// Missing or broken store: no scheduled conversation is known.
	}
	return ids;
}

/** Write `conversations.json` atomically; failed writes must not report success. */
function storePrefs(dir, prefs) {
	if (dir === undefined) throw new Error('preference storage is unavailable');
	const file = path.join(dir, 'conversations.json');
	const temporary = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(Object.fromEntries(prefs), null, '\t')}\n`, 'utf8');
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.unlinkSync(temporary); } catch { /* Creation may have failed. */ }
		throw error;
	}
}

/** Write `settings.json` atomically; throws when the file cannot be replaced. */
function storeSettings(dir, settings) {
	const file = path.join(dir, 'settings.json');
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(settings, null, '\t')}\n`, 'utf8');
	fs.renameSync(temporary, file);
}

/** What the browser is allowed to know: never the keys themselves. */
function publicSettings(settings) {
	return {
		enabled: settings.enabled,
		source: settings.source,
		turns: settings.turns,
		batchSize: settings.batchSize,
		pricePerCall: settings.pricePerCall,
		mode: settings.mode,
		maxChars: settings.maxChars,
		opacity: settings.opacity,
		fontSize: settings.fontSize,
		showLabel: settings.showLabel,
		showMemoLabel: settings.showMemoLabel,
		scheduledMuted: settings.scheduledMuted,
		providers: settings.providers.map((provider) => ({
			id: provider.id,
			preset: provider.preset,
			name: provider.name,
			baseUrl: provider.baseUrl,
			models: [...provider.models],
			keySet: typeof settings.apiKeys[provider.id] === 'string' && settings.apiKeys[provider.id] !== '',
		})),
	};
}

/** How the line itself is drawn; sent with every cached line. */
function lineStyle(settings) {
	return {
		opacity: settings.opacity,
		fontSize: settings.fontSize,
		showLabel: settings.showLabel,
		showMemoLabel: settings.showMemoLabel,
	};
}

/** Every configured own model, in fallback order, with its provider and key. */
function ownTargets(settings) {
	const targets = [];
	for (const provider of settings.providers) {
		const apiKey = settings.apiKeys[provider.id] ?? '';
		for (const model of provider.models) {
			targets.push({
				provider: provider.id,
				providerName: provider.name,
				preset: provider.preset,
				baseUrl: provider.baseUrl,
				model,
				apiKey,
			});
		}
	}
	return targets;
}

/** The text of an OpenAI-compatible chat completion, plus its usage. */
async function callChat(options) {
	const problem = keyProblem(options.apiKey);
	if (problem !== undefined) throw new Error(problem);
	const base = String(options.baseUrl ?? '').trim().replace(/\/+$/u, '');
	if (base === '') throw new Error('Base URL 为空');
	const body = {
		model: options.model,
		messages: options.messages,
		max_tokens: options.maxTokens,
		temperature: 0,
		stream: false,
	};
	// ModelScope's Qwen endpoints think by default, which turns a one-line
	// summary into a slow, truncated one. The flag is ignored by endpoints that
	// do not know it.
	if (/modelscope/iu.test(base)) body.enable_thinking = false;
	const response = await fetch(`${base}/chat/completions`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: `Bearer ${options.apiKey}`,
		},
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(options.timeoutMs),
	});
	const text = await response.text();
	if (!response.ok) {
		const snippet = text.replace(/Bearer\s+\S+/giu, 'Bearer ***').replace(/\s+/gu, ' ').slice(0, 200);
		throw new Error(`HTTP ${response.status}${snippet === '' ? '' : `: ${snippet}`}`);
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error('接口没有返回 JSON');
	}
	const content = parsed?.choices?.[0]?.message?.content;
	const joined = Array.isArray(content)
		? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
		: typeof content === 'string' ? content : '';
	if (joined.trim() === '') throw new Error('接口返回了空消息');
	return {
		text: joined,
		usage: {
			input: Number(parsed?.usage?.prompt_tokens) || 0,
			output: Number(parsed?.usage?.completion_tokens) || 0,
		},
	};
}

/**
 * @param ctx - plugin context carrying the LLM and session services.
 * @param rawConfig - the row's config, unvalidated.
 */
export function apply(ctx, rawConfig) {
	const logger = ctx.logger?.('sticky-recap') ?? console;
	const config = readConfig(rawConfig);
	const dir = resolveStateDir();
	/** The settings the card edits; replaced wholesale on every save. */
	let settings = loadSettings(dir, config.turns);
	/** sessionId → { seq, text, at }: the line written for that completed turn. */
	const recaps = loadRecaps(dir);
	/** sessionId → Map(turn → { lines: { [mode]: { text, at } } }): every line ever written. */
	const history = loadHistory(dir);
	/** sessionId → { mode, at }: the per-conversation display state, `open` omitted (except on scheduled conversations). */
	const prefs = loadPrefs(dir);
	/** sessionId → [{ id, text, turn, at }]: private user notes, never model input. */
	const memoStore = loadMemos(dir);
	let memos = memoStore.map;
	const memoSubagents = loadSubagents(dir);
	if (memoStore.error !== undefined) logger.warn?.(`could not read memos.json: ${String(memoStore.error?.message ?? memoStore.error)}`);
	/** sessionId → { seq, promise }: generation in flight for that seq. */
	const inflight = new Map();
	/** provider@model → { at, error }: models skipped for COOLDOWN after a failure. */
	const failures = new Map();
	/** In-memory counters for the diagnostics panel; reset when the host restarts. */
	const stats = { since: Date.now(), totals: new Map(), recent: [], skippedSubagents: 0, compat: [] };
	/** Compatibility facts already recorded, so a per-turn check stays cheap. */
	const compatSeen = new Set();
	let saveTimer;

	/**
	 * Record one plugin-facing DSH contract once. A missing contract is a
	 * warning and a red line in diagnostics, never a crash: the point is to see
	 * a silent break (like the subagent header) before it costs calls.
	 */
	const noteCompat = (label, ok) => {
		if (compatSeen.has(label)) return;
		compatSeen.add(label);
		stats.compat.push({ label, ok: ok === true, at: Date.now() });
		if (ok !== true) logger.warn?.(`兼容性: ${label} 不见了，小纸条可能失效`);
	};

	// Checked as `apply` mounts: these are the services the plugin is built on.
	noteCompat('ctx.sessions.get()', typeof ctx.sessions?.get === 'function');
	noteCompat('ctx.llm.prepareCall()', typeof ctx.llm?.prepareCall === 'function');
	noteCompat('ctx.on("session/event")', typeof ctx.on === 'function');

	/**
	 * The first live session is where the storage shape can be checked: the
	 * detached header, the event snapshot, and the turn markers every list is
	 * built from. A blank conversation has no events, so only its header is
	 * checked there.
	 */
	const checkSessionShape = (session) => {
		// Each piece is recorded once; after that this costs no snapshot.
		if (compatSeen.has('session.header') && compatSeen.has('session.snapshotEvents()') && compatSeen.has('turn/start events')) return;
		noteCompat('session.header', session?.header !== null && typeof session?.header === 'object' && typeof session.header.id === 'string');
		noteCompat('session.snapshotEvents()', typeof session?.snapshotEvents === 'function');
		if (typeof session?.snapshotEvents !== 'function' || compatSeen.has('turn/start events')) return;
		const events = session.snapshotEvents();
		if (events.length === 0) return;
		let hasTurnStart = false;
		for (const event of events) {
			if (event?.type === 'turn/start') {
				hasTurnStart = true;
				break;
			}
		}
		noteCompat('turn/start events', hasTurnStart);
	};


	/**
	 * The scheduler's session ids, refreshed only when `schedule.json` changes.
	 * The cache is keyed on mtime and size: deliveries land while the host
	 * runs, and a file that disappears keeps the last known set instead of
	 * turning every scheduled conversation back to `open`.
	 */
	let scheduleCache = { key: '', ids: new Set() };
	const scheduledSessions = () => {
		const home = process.env.DSH_HOME ?? '';
		if (home === '') return scheduleCache.ids;
		const file = path.join(home, 'storages', 'schedule.json');
		try {
			const stat = fs.statSync(file);
			const key = `${stat.mtimeMs}:${stat.size}`;
			if (key !== scheduleCache.key) scheduleCache = { key, ids: readScheduledSessions(file) };
		} catch {
			// Keep the previous answer; an unreadable store is not a state change.
		}
		return scheduleCache.ids;
	};

	/**
	 * Whether this conversation's default should be `muted`: a scheduler
	 * delivery, unless the settings card turned that default off.
	 */
	const scheduledMutedOf = (sessionId) => settings.scheduledMuted && scheduledSessions().has(sessionId);

	/**
	 * The conversation's display state. A missing entry means `open`, except
	 * for a conversation the scheduler has delivered into: that one starts
	 * `muted` so an unattended run does not buy a line nobody is waiting for.
	 */
	const modeOf = (sessionId) => prefs.get(sessionId)?.mode ?? (scheduledMutedOf(sessionId) ? 'muted' : 'open');

	// Keep manual choices and existing notes visible by default; blank note lists start folded.
	const memoFoldedOf = (sessionId) => prefs.get(sessionId)?.memoFolded ?? ((memos.get(sessionId)?.length ?? 0) === 0);

	/** Patch only supplied fields: a memo toggle must not pin the recap mode open. */
	const setPrefs = (sessionId, patch) => {
		const next = new Map(prefs);
		const value = { ...prefs.get(sessionId), at: Date.now() };
		if (patch.mode !== undefined) {
			if (!SESSION_MODES.has(patch.mode)) throw new Error('mode must be open, folded or muted');
			// Explicit open is durable only where the scheduler's default is muted.
			if (patch.mode === 'open' && !scheduledMutedOf(sessionId)) delete value.mode;
			else value.mode = patch.mode;
		}
		if (typeof patch.memoFolded === 'boolean') value.memoFolded = patch.memoFolded;
		next.delete(sessionId);
		if (value.mode !== undefined || value.memoFolded !== undefined) next.set(sessionId, value);
		if (next.size > PREFS_LIMIT) {
			const oldest = [...next.entries()].sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
			while (next.size > PREFS_LIMIT && oldest.length > 0) next.delete(oldest.shift()[0]);
		}
		storePrefs(dir, next);
		prefs.clear();
		for (const [id, entry] of next) prefs.set(id, entry);
	};

	/** Existing recap switch writers keep the independent memo display state. */
	const setMode = (sessionId, mode) => {
		setPrefs(sessionId, { mode });
		return mode;
	};

	/** Notes require a real session, but never activate an agent or append events. */
	const memoSession = async (id) => {
		const live = ctx.sessions.get(id);
		if (live !== undefined) return { session: live, events: live.snapshotEvents() };
		const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
		if (typeof query?.observeSession !== 'function') return undefined;
		const observation = await query.observeSession(id, { projectionMode: 'none' });
		try {
			if (observation.header?.id !== id || !Array.isArray(observation.events)) throw new Error('invalid session observation');
			return { session: { id, header: observation.header }, events: observation.events };
		} finally {
			observation[Symbol.dispose]();
		}
	};

	const memoTurns = (id, events) => memoTurnIndex(events).map((item) => {
		const lines = history.get(id)?.get(item.turn)?.lines;
		const recap = lines?.[settings.mode]?.text?.trim() || lines?.['']?.text?.trim();
		if (recap) return { turn: item.turn, preview: memoExcerpt(recap, 80), source: 'recap' };
		const brief = [...item.user].length < 12 || /^(继续|好[的呀啊]?|可以|行|嗯|是的|没问题|接着|continue|ok(?:ay)?|yes)[\s.!！。?？,，]*$/iu.test(item.user);
		if (brief && item.assistant !== '') {
			const user = memoExcerpt(item.user, 45);
			return { turn: item.turn, preview: user === '' ? memoExcerpt(item.assistant, 120) : `${user} · ${memoExcerpt(item.assistant, 120 - [...user].length - 3)}`, source: 'user+assistant' };
		}
		return { turn: item.turn, preview: memoExcerpt(item.user, 120), source: 'user' };
	});

	const memoReport = (id, session, events) => {
		const subagent = memoSubagents.has(id) || (session !== undefined && isSubagentSession(session));
		return {
			sessionId: id,
			memos: subagent ? [] : memos.get(id) ?? [],
			turns: subagent || events === undefined ? [] : memoTurns(id, events),
			memoFolded: memoFoldedOf(id),
			hasMessages: !subagent && (events ?? []).some((event) => event.type === 'user/message'),
			loaded: session !== undefined,
			mode: modeOf(id),
			style: lineStyle(settings),
			...(subagent ? { subagent: true } : {}),
		};
	};

	/**
	 * Join saved notes only to sessions confirmed by the current live store or
	 * the logical corpus. Blank/hidden/cold sessions still count. An incomplete
	 * search hides unconfirmed notes but never prunes, reads logs, or writes.
	 */
	const memoSearchReport = async () => {
		const get = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined);
		const query = get('sessionQuery');
		const persistence = get('sessionPersistence');
		const missing = new Set();
		const report = (sessions) => ({ ok: true, sessions, degraded: missing.size > 0, ...(missing.size > 0 ? { reason: [...missing].join('; ') } : {}) });
		if (memoStore.error !== undefined) missing.add('memos.json');
		// Without persistence, listSessions may legally contain only live rows.
		const hasPersistence = typeof persistence?.list === 'function';
		if (!hasPersistence) missing.add('sessionPersistence.list()');
		let corpus;
		try {
			if (typeof query?.listSessions !== 'function') throw new Error('missing session corpus');
			const result = await query.listSessions();
			if (!Array.isArray(result)) throw new Error('invalid session corpus');
			corpus = result;
		} catch { missing.add('sessionQuery.listSessions()'); }
		if (get('sessionQuery') !== query || get('sessionPersistence') !== persistence) {
			missing.add('session corpus service changed');
			corpus = undefined;
		}
		const persistedHeaders = new Map();
		const listedLiveOnly = new Set();
		for (const record of corpus ?? []) {
			const id = record?.header?.id;
			if (typeof id !== 'string' || id === '' || typeof record.live !== 'boolean' || typeof record.persisted !== 'boolean' || (!record.live && !record.persisted)) {
				missing.add('sessionQuery.listSessions(): invalid record');
				continue;
			}
			if (record.persisted && hasPersistence) persistedHeaders.set(id, record.header);
			else if (record.live) listedLiveOnly.add(id);
			// Keep known subagent identity across later metadata outages.
			if (isSubagentSession({ header: record.header })) memoSubagents.add(id);
		}

		const confirmed = [];
		for (const [sessionId, rows] of memos) {
			if (rows.length === 0 || memoSubagents.has(sessionId)) continue;
			// Recheck live membership after the await, without opening any log.
			const live = ctx.sessions.get(sessionId);
			const persistedHeader = persistedHeaders.get(sessionId);
			if (live === undefined && persistedHeader === undefined) {
				if (listedLiveOnly.has(sessionId)) missing.add('session live membership changed');
				continue;
			}
			const header = live?.header ?? persistedHeader;
			if (isSubagentSession(live) || isSubagentSession({ header })) continue;
			confirmed.push({ sessionId, rows, live, header });
		}
		// A definitive miss is not a summary/metadata failure.
		if (confirmed.length === 0) return report([]);

		const registry = get('workspaceRegistry');
		const projections = get('sessionProjections');
		const cache = get('sessionProjectionCache');
		const workspaceOf = new Map();
		try {
			if (typeof registry?.list !== 'function') throw new Error('missing registry');
			const workspaces = registry.list();
			if (!Array.isArray(workspaces)) throw new Error('invalid workspace list');
			for (const workspace of workspaces) {
				if (!Array.isArray(workspace?.sessionIds)) {
					missing.add('workspaceRegistry.list(): invalid membership');
					continue;
				}
				for (const id of workspace.sessionIds) workspaceOf.set(id, workspace);
			}
		} catch { missing.add('workspaceRegistry.list()'); }
		let archived;
		try {
			const ids = registry?.archivedSessionIds;
			if (!Array.isArray(ids)) throw new Error('invalid archive list');
			const archiveIds = new Set(ids);
			if ([...archiveIds].some((id) => typeof id !== 'string' || id === '') || get('workspaceRegistry') !== registry) throw new Error('unreliable archive list');
			archived = archiveIds;
		} catch { missing.add('workspaceRegistry.archivedSessionIds'); }
		let keys;
		try {
			keys = projections?.summaryKeys?.();
			if (keys === undefined) missing.add('sessionProjections.summaryKeys()');
		} catch { missing.add('sessionProjections.summaryKeys()'); }

		const sessions = [];
		for (const { sessionId, rows, live, header } of confirmed) {
			if (header === undefined) missing.add(`session metadata: ${sessionId}`);
			let values;
			if (live !== undefined) {
				try {
					if (typeof projections?.snapshot !== 'function') throw new Error('missing live summary');
					values = (keys === undefined ? projections.snapshot(live) : projections.snapshot(live, keys))?.values;
				} catch { missing.add(`sessionProjections.snapshot(): ${sessionId}`); }
			}
			// Cache fallback may fill a missing live summary, never requiring a log.
			if (header !== undefined && (typeof values?.title !== 'string' || values.title.trim() === '' || values.sessionListMetadata === undefined)) {
				try {
					if (typeof cache?.cachedSnapshot !== 'function' || keys === undefined) throw new Error('missing cached summary');
					const cached = cache.cachedSnapshot(header, keys)?.values;
					values = { ...cached, ...values, ...(typeof values?.title === 'string' && values.title.trim() !== '' ? {} : { title: cached?.title }) };
				} catch { missing.add(`sessionProjectionCache.cachedSnapshot(): ${sessionId}`); }
			}
			const hasTitle = typeof values?.title === 'string' && values.title.trim() !== '';
			const title = hasTitle ? values.title : sessionId;
			if (!hasTitle) missing.add(`session title: ${sessionId}`);
			if (values?.sessionListMetadata === undefined) missing.add(`sessionListMetadata: ${sessionId}`);
			const workspace = workspaceOf.get(sessionId);
			const workspaceTitle = typeof workspace?.title === 'string' && workspace.title.trim() !== ''
				? workspace.title : typeof workspace?.path === 'string' ? workspace.path : '';
			if (workspace !== undefined && workspaceTitle === '') missing.add(`workspace title: ${sessionId}`);
			const updatedAt = [header?.createdAt, values?.sessionListMetadata?.lastPromptAt, ...rows.map((row) => row.at)]
				.reduce((latest, value) => Number.isFinite(Number(value)) ? Math.max(latest, Number(value)) : latest, 0);
			sessions.push({
				sessionId, title, workspaceTitle, archived: archived?.has(sessionId) ?? null,
				...(archived === undefined ? { navigationUnavailable: true } : {}),
				updatedAt, memos: rows.map(({ id, text, turn, at }) => ({ id, text, turn, at })),
			});
		}
		sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
		return report(sessions);
	};

	/**
	 * Installed 0.2.2-rc.1 has NO hard-delete event: session/disposed (and its
	 * api-session/removed relay) means fiber unload, not durable deletion.
	 * listSessions() is the authoritative unpaged live + persisted corpus;
	 * archived/hidden/cold sessions stay in it. Only a successful complete list
	 * can prove a memo orphan. Never use the currently loaded sessions alone.
	 */
	let memoCleanup;
	const pruneOrphanMemos = () => {
		if (memoCleanup !== undefined) return memoCleanup;
		const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
		const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
		// Without its optional backend, listSessions() legally returns only live
		// sessions. That is not evidence that cold sessions have been deleted.
		if (typeof query?.listSessions !== 'function' || typeof persistence?.list !== 'function' || memos.size === 0 || memoStore.error !== undefined) return Promise.resolve();
		memoCleanup = (async () => {
			const rows = await query.listSessions();
			// A teardown/rebinding while the list was pending is not deletion.
			if (ctx.get('sessionPersistence') !== persistence || ctx.get('sessionQuery') !== query) return;
			if (!Array.isArray(rows) || rows.some((row) => typeof row?.header?.id !== 'string' || row.header.id === '')) throw new Error('invalid session corpus');
			const ids = new Set(rows.map((row) => row.header.id));
			for (const row of rows) if (isSubagentSession({ header: row.header })) memoSubagents.add(row.header.id);
			const next = new Map(memos);
			for (const id of next.keys()) {
				if (memoSubagents.has(id) || (!ids.has(id) && ctx.sessions.get(id) === undefined)) next.delete(id);
			}
			if (next.size !== memos.size) {
				storeMemos(dir, next);
				memos = next;
			}
		})().catch((error) => {
			logger.warn?.(`memo orphan cleanup skipped: ${String(error?.message ?? error)}`);
		}).finally(() => { memoCleanup = undefined; });
		return memoCleanup;
	};
	void pruneOrphanMemos();

	/**
	 * One snapshot for the settings page's conversation board: every visible
	 * conversation, grouped by the DSH workspace registry, plus the archive.
	 *
	 * Nothing here calls a model or writes anything. The corpus and the
	 * summary projections are DSH's own: live conversations read the
	 * projection snapshot, cold ones read the projection cache, so a board
	 * refresh never opens dozens of logs. Workspace membership and the
	 * archive set come from the registry, never from comparing `cwd`
	 * strings — an old mirror path would otherwise become a fake workspace.
	 */
	const boardReport = async () => {
		const get = (service) => (typeof ctx.get === 'function' ? ctx.get(service) : undefined);
		const query = get('sessionQuery');
		const registry = get('workspaceRegistry');
		const projections = get('sessionProjections');
		const cache = get('sessionProjectionCache');
		const missing = [];
		if (query === undefined) missing.push('sessionQuery');
		if (registry === undefined) missing.push('workspaceRegistry');
		if (projections === undefined) missing.push('sessionProjections');
		noteCompat('ctx.get("sessionQuery")', query !== undefined);
		noteCompat('ctx.get("workspaceRegistry")', registry !== undefined);
		noteCompat('ctx.get("sessionProjections")', projections !== undefined);

		let workspaces = [];
		if (registry !== undefined) {
			try {
				workspaces = registry.list();
			} catch (error) {
				missing.push('workspaceRegistry.list()');
				logger.warn?.(`会话状态板: 工作区注册表读不到：${String(error?.message ?? error)}`);
			}
		}
		let archivedIds = [];
		if (registry !== undefined) {
			try {
				archivedIds = [...registry.archivedSessionIds];
			} catch (error) {
				logger.warn?.(`会话状态板: 归档集合读不到：${String(error?.message ?? error)}`);
			}
		}

		let keys;
		try {
			keys = typeof projections?.summaryKeys === 'function' ? projections.summaryKeys() : undefined;
		} catch {
			keys = undefined;
		}

		const liveSessions = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : [];
		const liveById = new Map(liveSessions.map((session) => [session.id, session]));

		let records;
		if (query !== undefined && typeof query.listSessions === 'function') {
			try {
				records = await query.listSessions();
			} catch (error) {
				missing.push('sessionQuery.listSessions()');
				logger.warn?.(`会话状态板: 会话列表读不到：${String(error?.message ?? error)}`);
			}
		}
		if (!Array.isArray(records)) {
			records = liveSessions.map((session) => ({ header: session.header, live: true, persisted: true }));
		}

		const archivedSet = new Set(archivedIds);
		const workspaceOf = new Map();
		for (const workspace of workspaces) {
			for (const id of workspace.sessionIds ?? []) workspaceOf.set(id, workspace);
		}

		/** Summary projections for one record; live snapshot first, cache second. */
		const readValues = (header, live) => {
			try {
				if (live !== undefined && typeof projections?.snapshot === 'function') {
					const block = keys === undefined ? projections.snapshot(live) : projections.snapshot(live, keys);
					if (block?.values !== undefined) return block.values;
				}
				if (cache !== undefined && typeof cache.cachedSnapshot === 'function' && keys !== undefined) {
					const block = cache.cachedSnapshot(header, keys);
					if (block?.values !== undefined) return block.values;
				}
			} catch (error) {
				logger.warn?.(`会话状态板: 读投影失败 ${String(error?.message ?? error)}`);
			}
			return undefined;
		};

		const rows = [];
		for (const record of records) {
			const header = record?.header;
			if (header === undefined || typeof header.id !== 'string' || header.id === '') continue;
			// The board is a surface of its own: subagents never appear, and a
			// conversation with no turn is not a conversation yet.
			if (isSubagentSession({ header })) continue;
			const live = liveById.get(header.id);
			const values = readValues(header, live) ?? {};
			const metadata = values.sessionListMetadata;
			const blank = metadata?.blank === true || (metadata === undefined && Number(live?.seq) === 0);
			if (blank) continue;
			const title = typeof values.title === 'string' && values.title.trim() !== ''
				? values.title
				: header.id.slice(0, 8);
			const lastPromptAt = Number(metadata?.lastPromptAt);
			const createdAt = Number(header.createdAt);
			const updatedAt = Math.max(Number.isFinite(createdAt) ? createdAt : 0, Number.isFinite(lastPromptAt) ? lastPromptAt : 0);
			rows.push({
				id: header.id,
				title,
				updatedAt,
				mode: modeOf(header.id),
				archived: archivedSet.has(header.id),
				workspace: workspaceOf.get(header.id),
			});
		}
		rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

		const rowOut = (row) => ({ id: row.id, title: row.title, updatedAt: row.updatedAt, mode: row.mode });
		const groups = [];
		for (const workspace of workspaces) {
			const matched = rows.filter((row) => !row.archived && row.workspace?.id === workspace.id);
			if (matched.length === 0) continue;
			const title = typeof workspace.title === 'string' && workspace.title.trim() !== ''
				? workspace.title
				: String(workspace.path ?? '');
			groups.push({ id: workspace.id, title, sessions: matched.map(rowOut) });
		}
		const ungrouped = rows.filter((row) => !row.archived && row.workspace === undefined);
		if (ungrouped.length > 0) groups.push({ id: null, title: '', sessions: ungrouped.map(rowOut) });

		// The archive set is stored in archive order (oldest first); the board
		// shows the most recently archived first and keeps each row's original
		// workspace so the flat group still says where it came from.
		const archived = [];
		for (const id of [...archivedIds].reverse()) {
			const row = rows.find((item) => item.id === id && item.archived);
			if (row === undefined) continue;
			archived.push({
				...rowOut(row),
				workspaceTitle: typeof row.workspace?.title === 'string' ? row.workspace.title : '',
			});
		}

		return {
			ok: true,
			at: Date.now(),
			degraded: missing.length > 0,
			missing,
			groups,
			archived,
		};
	};

	const newestOf = (turns) => {
		let newest = 0;
		for (const entry of turns.values()) {
			for (const line of Object.values(entry.lines ?? {})) {
				if (line.at > newest) newest = line.at;
			}
		}
		return newest;
	};

	const persistHistory = () => {
		if (dir === undefined) return;
		try {
			let total = 0;
			for (const lines of history.values()) total += lines.size;
			if (total > HISTORY_LIMIT) {
				const oldest = [...history.entries()].sort((a, b) => newestOf(a[1]) - newestOf(b[1]));
				for (const [sessionId] of oldest) {
					history.delete(sessionId);
					total = 0;
					for (const lines of history.values()) total += lines.size;
					if (total <= Math.floor(HISTORY_LIMIT * 0.9)) break;
				}
			}
			const out = {};
			for (const [sessionId, lines] of history) out[sessionId] = Object.fromEntries(lines);
			const file = path.join(dir, 'history.json');
			const temporary = `${file}.${process.pid}.tmp`;
			fs.writeFileSync(temporary, JSON.stringify(out), 'utf8');
			fs.renameSync(temporary, file);
		} catch (error) {
			logger.warn?.(`could not write history.json: ${String(error?.message ?? error)}`);
		}
	};

	/** Store one style's line for a turn; `''` is the pre-tag bucket. */
	const setHistoryLine = (sessionId, turn, text, mode) => {
		let turns = history.get(sessionId);
		if (turns === undefined) {
			turns = new Map();
			history.set(sessionId, turns);
		}
		let entry = turns.get(turn);
		if (entry === undefined || entry.lines === null || typeof entry.lines !== 'object') {
			entry = { lines: {} };
			turns.set(turn, entry);
		}
		entry.lines[LINE_MODES.has(mode) ? mode : ''] = { text, at: Date.now() };
		scheduleSave();
	};

	/** The line a turn holds for one style, or null. */
	const historyLineOf = (sessionId, turn, mode) => history.get(sessionId)?.get(turn)?.lines?.[mode]?.text ?? null;
	/** The line a turn holds for a style nobody recorded (0.7.x and older). */
	const historyLegacyOf = (sessionId, turn) => history.get(sessionId)?.get(turn)?.lines?.['']?.text ?? null;

	const persist = () => {
		if (dir === undefined) return;
		try {
			const newest = [...recaps.entries()].sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0)).slice(0, CACHE_LIMIT);
			const file = path.join(dir, 'recaps.json');
			const temporary = `${file}.${process.pid}.tmp`;
			fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(newest)), 'utf8');
			fs.renameSync(temporary, file);
		} catch (error) {
			logger.warn?.(`could not write recaps.json: ${String(error?.message ?? error)}`);
		}
		persistHistory();
	};

	const scheduleSave = () => {
		if (dir === undefined || saveTimer !== undefined) return;
		saveTimer = setTimeout(() => {
			saveTimer = undefined;
			persist();
		}, SAVE_DELAY_MS);
		saveTimer.unref?.();
	};

	/**
	 * Drop rows for audited subagent sessions. Runs on every start: the audit
	 * file is written while a host may still be running, and that host writes
	 * its whole in-memory map back on shutdown.
	 */
	const pruneAuditedSubagents = () => {
		const audited = loadSubagents(dir);
		if (audited.size === 0) return;
		let dataRemoved = 0;
		let prefsRemoved = false;
		for (const id of audited) {
			if (recaps.delete(id)) dataRemoved += 1;
			if (history.delete(id)) dataRemoved += 1;
			if (prefs.delete(id)) prefsRemoved = true;
		}
		if (dataRemoved > 0) persist();
		if (prefsRemoved) {
			try { storePrefs(dir, prefs); } catch (error) { logger.warn?.(`could not prune conversations.json: ${String(error?.message ?? error)}`); }
		}
		if (dataRemoved > 0 || prefsRemoved) logger.warn?.(`已清掉 ${audited.size} 个子代理会话留下的 ${dataRemoved} 条小纸条记录`);
	};
	pruneAuditedSubagents();

	ctx.effect(() => () => {
		if (saveTimer !== undefined) {
			clearTimeout(saveTimer);
			saveTimer = undefined;
		}
		persist();
		inflight.clear();
	}, 'sticky-recap: state');

	/** Count one call into the diagnostics totals. */
	const record = (entry) => {
		const key = `${entry.provider}@${entry.model}`;
		let row = stats.totals.get(key);
		if (row === undefined) {
			row = {
				provider: entry.provider,
				providerName: entry.providerName,
				model: entry.model,
				calls: 0,
				ok: 0,
				failed: 0,
				totalMs: 0,
				inputTokens: 0,
				outputTokens: 0,
			};
			stats.totals.set(key, row);
		}
		row.calls += 1;
		row.totalMs += entry.ms;
		row.inputTokens += entry.input ?? 0;
		row.outputTokens += entry.output ?? 0;
		if (entry.ok) row.ok += 1;
		else row.failed += 1;
		stats.recent.push({
			at: entry.at,
			kind: entry.kind ?? 'turn',
			sessionId: entry.sessionId ?? '',
			sessionTitle: entry.sessionTitle ?? '',
			provider: entry.provider,
			providerName: entry.providerName,
			model: entry.model,
			ms: entry.ms,
			ok: entry.ok,
			input: entry.input ?? 0,
			output: entry.output ?? 0,
			error: entry.error ?? '',
		});
		if (stats.recent.length > RECENT_LIMIT) stats.recent.shift();
	};

	const statsReport = () => ({
		since: stats.since,
		totals: [...stats.totals.values()],
		recent: stats.recent.slice(-RECENT_LIMIT),
		failures: [...failures.entries()].map(([key, value]) => ({ key, ...value })),
		skippedSubagents: stats.skippedSubagents,
		compat: stats.compat,
	});

	/** Clear the diagnostics counters, or the cached lines. */
	const clearState = (what) => {
		if (what === 'stats') {
			stats.totals.clear();
			stats.recent.length = 0;
			stats.skippedSubagents = 0;
			stats.since = Date.now();
			return;
		}
		recaps.clear();
		persist();
	};

	/** Apply a partial settings write; invalid values are ignored, never saved. */
	const applySettings = (patch) => {
		const next = { ...settings, providers: settings.providers.map((provider) => ({ ...provider, models: [...provider.models] })), apiKeys: { ...settings.apiKeys } };
		if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
		if (patch.source === 'own' || patch.source === 'session') next.source = patch.source;
		if (typeof patch.showLabel === 'boolean') next.showLabel = patch.showLabel;
		if (typeof patch.showMemoLabel === 'boolean') next.showMemoLabel = patch.showMemoLabel;
		if (typeof patch.scheduledMuted === 'boolean') next.scheduledMuted = patch.scheduledMuted;
		if (LINE_MODES.has(patch.mode)) next.mode = patch.mode;
		const maxChars = Math.trunc(Number(patch.maxChars));
		if (Number.isFinite(maxChars) && maxChars >= 20 && maxChars <= 80) next.maxChars = maxChars;
		if (FONT_SIZES.has(patch.fontSize)) next.fontSize = patch.fontSize;
		if (Number.isFinite(Number(patch.opacity))) next.opacity = Math.min(Math.max(Number(patch.opacity), 0.2), 1);
		const turns = Math.trunc(Number(patch.turns));
		if (Number.isFinite(turns) && turns >= 1 && turns <= 6) next.turns = turns;
		if (patch.batchSize === 'all') next.batchSize = 'all';
		else {
			const batchSize = Math.trunc(Number(patch.batchSize));
			if (Number.isFinite(batchSize) && batchSize >= 1 && batchSize <= BATCH_LIMIT) next.batchSize = batchSize;
		}
		if (Number.isFinite(Number(patch.pricePerCall)) && Number(patch.pricePerCall) >= 0) {
			next.pricePerCall = Math.min(Number(patch.pricePerCall), 1000);
		}
		if (Array.isArray(patch.providers)) next.providers = readProviders({ providers: patch.providers });
		// Keys are path-addressed: a card that never sees a key can add or drop
		// one without restating the others.
		if (patch.apiKeys !== null && typeof patch.apiKeys === 'object') {
			for (const [id, value] of Object.entries(patch.apiKeys)) {
				if (typeof value !== 'string') continue;
				const text = value.trim();
				if (text === '') continue;
				const problem = keyProblem(text);
				if (problem !== undefined) throw new Error(problem);
				next.apiKeys[id] = text;
			}
		}
		if (Array.isArray(patch.apiKeyClear)) {
			for (const id of patch.apiKeyClear) delete next.apiKeys[id];
		}
		// Keys for providers that no longer exist are dead weight (and secrets).
		const alive = new Set(next.providers.map((provider) => provider.id));
		for (const id of Object.keys(next.apiKeys)) if (!alive.has(id)) delete next.apiKeys[id];
		if (dir !== undefined) storeSettings(dir, next);
		settings = next;
		return settings;
	};

	const routeOf = (session) => {
		const header = session.requestHeader?.()?.config;
		if (typeof header?.provider === 'string' && typeof header?.model === 'string' && header.provider !== '') {
			return { provider: header.provider, model: header.model };
		}
		return undefined;
	};

	/** The own-model queue, in order, with any model cooling after a failure skipped. */
	const usableTargets = () => {
		const targets = ownTargets(settings).filter((target) => target.baseUrl !== '' && target.apiKey !== '' && target.model !== '');
		if (targets.length <= 1) return targets;
		const now = Date.now();
		const ready = targets.filter((target) => {
			const failure = failures.get(`${target.provider}@${target.model}`);
			return failure === undefined || now - failure.at >= FAILURE_COOLDOWN_MS;
		});
		return ready.length > 0 ? ready : targets;
	};

	/** One configured own model by provider + model, or a thrown error. */
	const resolveOwnTarget = (target) => {
		if (target === null || typeof target !== 'object') throw new Error('模型参数的格式不对');
		const provider = String(target.provider ?? '');
		const model = String(target.model ?? '');
		const hit = ownTargets(settings).find((item) => (
			item.provider === provider
			&& item.model === model
			&& item.baseUrl !== ''
			&& item.apiKey !== ''
		));
		if (hit === undefined) throw new Error('这个模型不在配置里，或者还没填 Key');
		return hit;
	};

	/** What a plan would call, in order: model names, recent speed, cooling state. */
	const describeTargets = (session, pinned) => {
		const list = pinned !== undefined && pinned !== null
			? [resolveOwnTarget(pinned)]
			: settings.source === 'own'
				? ownTargets(settings).filter((target) => target.baseUrl !== '' && target.apiKey !== '' && target.model !== '')
				: (session === undefined ? [] : [routeOf(session)].filter((route) => route !== undefined).map((route) => ({ provider: route.provider, providerName: route.provider, model: route.model })));
		return list.map((target) => {
			const key = `${target.provider}@${target.model}`;
			const failure = failures.get(key);
			const total = stats.totals.get(key);
			return {
				provider: target.provider,
				providerName: target.providerName ?? target.provider,
				model: target.model,
				cooling: failure !== undefined && Date.now() - failure.at < FAILURE_COOLDOWN_MS,
				error: failure?.error ?? '',
				avgMs: total !== undefined && total.calls > 0 ? Math.round(total.totalMs / total.calls) : null,
			};
		});
	};

	/**
	 * One line from the own-model queue: first success wins, failures roll over.
	 * A pinned target is tried once and only once — the user chose it, so a
	 * failure is reported instead of being silently replaced by another model.
	 */
	const generateOwn = async (user, meta, system, pinned) => {
		const targets = pinned === undefined ? usableTargets() : [pinned];
		if (targets.length === 0) {
			logger.warn?.('自带模型队列是空的：先在配置卡片里填地址、Key 和模型');
			return undefined;
		}
		let lastError;
		for (const target of targets) {
			const key = `${target.provider}@${target.model}`;
			const started = Date.now();
			try {
				const { text, usage } = await callChat({
					baseUrl: target.baseUrl,
					apiKey: target.apiKey,
					model: target.model,
					messages: [
						{ role: 'system', content: system ?? linePrompt(settings.mode, settings.maxChars) },
						{ role: 'user', content: user },
					],
					maxTokens: config.maxOutputTokens,
					timeoutMs: config.timeoutMs,
				});
				failures.delete(key);
				record({ ...meta, at: started, provider: target.provider, providerName: target.providerName, model: target.model, ms: Date.now() - started, ok: true, input: usage.input, output: usage.output });
				return text;
			} catch (error) {
				lastError = error;
				const message = describeError(error);
				failures.set(key, { at: Date.now(), error: message });
				record({ ...meta, at: started, provider: target.provider, providerName: target.providerName, model: target.model, ms: Date.now() - started, ok: false, error: message });
				if (pinned !== undefined) throw error;
				logger.warn?.(`own model ${target.provider}/${target.model} failed, trying the next one: ${message}`);
			}
		}
		throw lastError ?? new Error('自带模型全部失败');
	};

	/** One line from the session's own model. */
	const generateSession = async (session, user, meta, system) => {
		const route = routeOf(session);
		if (route === undefined) return undefined;
		const started = Date.now();
		const signal = AbortSignal.timeout(config.timeoutMs);
		const call = await ctx.llm.prepareCall(
			{ ...route, maxTokens: config.maxOutputTokens },
			signal,
			(controls) => controls,
		);
		let text = '';
		let finish;
		let usageChunk;
		for await (const chunk of call.stream({
			...call.config,
			system: system ?? linePrompt(settings.mode, settings.maxChars),
			messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
			signal,
		})) {
			if (chunk.type === 'text-delta') text += chunk.text;
			else if (chunk.type === 'finish') finish = chunk.reason;
			else if (chunk.type === 'usage') usageChunk = chunk.usage;
		}
		const ok = finish === undefined || finish.kind === 'stop';
		record({
			...meta,
			at: started,
			provider: route.provider,
			providerName: route.provider,
			model: route.model,
			ms: Date.now() - started,
			ok,
			input: Number(usageChunk?.inputTokens) || 0,
			output: Number(usageChunk?.outputTokens) || 0,
			error: ok ? '' : String(finish?.failure?.message ?? `model call ${finish?.kind}`),
		});
		if (!ok) throw new Error(finish?.failure?.message ?? `model call ${finish?.kind}`);
		return text;
	};

	const generate = async (session, events, turn, options) => {
		const mode = LINE_MODES.has(options?.mode) ? options.mode : settings.mode;
		const pinned = options?.target === undefined || options.target === null ? undefined : resolveOwnTarget(options.target);
		const ended = turnIndex(events).filter((item) => item.ended);
		const target = turn === undefined ? ended.at(-1) : ended.find((item) => item.turn === turn);
		if (target === undefined) return undefined;
		const framed = frameTurns(ended.filter((item) => item.turn <= target.turn), settings.turns, config.maxInputChars);
		if (framed.length === 0) return undefined;
		const user = JSON.stringify({ turns: framed });
		const meta = { kind: 'turn', sessionId: session.id, sessionTitle: sessionTitleOf(events) };
		const system = linePrompt(mode, settings.maxChars);
		const raw = pinned !== undefined
			? await generateOwn(user, meta, system, pinned)
			: settings.source === 'own'
				? await generateOwn(user, meta, system)
				: await generateSession(session, user, meta, system);
		const line = cleanLine(raw);
		return line === '' ? undefined : line;
	};

	/** The batch size a request may override, clamped to what the card offers. */
	const readBatchSize = (value, fallback) => {
		if (value === 'all') return 'all';
		const size = Math.trunc(Number(value));
		if (!Number.isFinite(size) || size <= 0) return fallback;
		return Math.min(size, BATCH_LIMIT);
	};

	/** How many characters of one turn a backfill call would carry. */
	const turnChars = (item) => Math.min(item.user.length, BATCH_TURN_CHARS) + Math.min(item.assistant.length, BATCH_TURN_CHARS);

	/** Split missing turns into calls no bigger than one turn cap and one char budget. */
	const planBatches = (missing, batchSize) => {
		const size = batchSize === 'all' ? Number.POSITIVE_INFINITY : batchSize;
		const batches = [];
		let current = { turns: [], chars: 0 };
		for (const item of missing) {
			const chars = turnChars(item);
			if (current.turns.length > 0 && (current.turns.length >= size || current.chars + chars > BATCH_CHARS)) {
				batches.push(current);
				current = { turns: [], chars: 0 };
			}
			current.turns.push(item.turn);
			current.chars += chars;
		}
		if (current.turns.length > 0) batches.push(current);
		return batches;
	};

	/** A line written for the newest turn also becomes the card's cached line. */
	const publishLatest = (session, events, lines) => {
		const latest = turnIndex(events).filter((item) => item.ended).at(-1);
		if (latest === undefined) return;
		const hit = lines.find((line) => line.turn === latest.turn && line.text !== '');
		if (hit === undefined) return;
		const seq = lastTurnEndSeq(events);
		if (seq < 0) return;
		recaps.set(session.id, { seq, text: hit.text, at: Date.now() });
		scheduleSave();
	};

	/**
	 * Write one batch of lines: one call for a single turn or for several.
	 * `options.mode` picks the style and `options.target` pins the model; a pin
	 * is used as given, without the queue's fallback.
	 */
	const runBackfill = async (session, events, wanted, options) => {
		const mode = LINE_MODES.has(options?.mode) ? options.mode : settings.mode;
		const pinned = options?.target === undefined || options.target === null ? undefined : resolveOwnTarget(options.target);
		const ended = turnIndex(events).filter((item) => item.ended);
		const byTurn = new Map(ended.map((item) => [item.turn, item]));
		const list = wanted.map((turn) => byTurn.get(turn)).filter((item) => item !== undefined);
		if (list.length === 0) throw new Error('这些轮次还不存在或还没结束');
		if (list.length === 1) {
			const text = await generate(session, events, list[0].turn, { mode, target: options?.target });
			if (text === undefined) throw new Error('这一轮没有可用的内容');
			setHistoryLine(session.id, list[0].turn, text, mode);
			if (mode === settings.mode) publishLatest(session, events, [{ turn: list[0].turn, text }]);
			return { calls: 1, chars: turnChars(list[0]), lines: [{ turn: list[0].turn, text, mode }] };
		}
		const framed = list.map((item) => ({
			turn: item.turn,
			user: item.user.slice(0, BATCH_TURN_CHARS),
			assistant: item.assistant.slice(0, BATCH_TURN_CHARS),
		}));
		const chars = framed.reduce((sum, item) => sum + item.user.length + item.assistant.length, 0);
		const user = JSON.stringify({ turns: framed });
		const meta = { kind: 'backfill', sessionId: session.id, sessionTitle: sessionTitleOf(events) };
		const system = batchPrompt(mode, settings.maxChars, framed.length);
		const raw = pinned !== undefined
			? await generateOwn(user, meta, system, pinned)
			: settings.source === 'own'
				? await generateOwn(user, meta, system)
				: await generateSession(session, user, meta, system);
		if (raw === undefined || raw.trim() === '') throw new Error('模型返回了空内容');
		const parsed = parseBatchLines(raw, framed.map((item) => item.turn));
		for (const line of parsed.lines) if (line.text !== '') setHistoryLine(session.id, line.turn, line.text, mode);
		if (mode === settings.mode) publishLatest(session, events, parsed.lines);
		if (parsed.missing.length > 0) throw new Error(`模型没按编号返回：缺第 ${parsed.missing.join('、')} 轮，可重试这一批`);
		return { calls: 1, chars, lines: parsed.lines.map((line) => ({ ...line, mode })) };
	};

	/** The line for the session's newest completed turn, generating it when missing. */
	const ensure = (session, wait) => {
		const id = session.id;
		checkSessionShape(session);
		if (isSubagentSession(session)) {
			stats.skippedSubagents += 1;
			return Promise.resolve(undefined);
		}
		const events = session.snapshotEvents();
		const seq = lastTurnEndSeq(events);
		const mode = settings.mode;
		const hit = recaps.get(id);
		// Mid-turn (or nothing completed yet): the previous line still describes
		// where the task stands, and summarizing a half-written reply costs money.
		if (seq < 0) return Promise.resolve(hit);
		if (hit !== undefined && hit.seq === seq) return Promise.resolve(hit);
		const running = inflight.get(id);
		if (running !== undefined) return wait ? running.promise : Promise.resolve(undefined);
		const entry = { seq };
		entry.promise = (async () => {
			try {
				const text = await generate(session, events);
				if (text === undefined) return hit;
				const value = { seq, text, at: Date.now() };
				recaps.delete(id);
				recaps.set(id, value);
				scheduleSave();
				// The same line is the history entry for this turn, so the outline
				// can show it later without calling a model again.
				const latest = turnIndex(events).filter((item) => item.ended).at(-1);
				if (latest !== undefined) setHistoryLine(id, latest.turn, text, mode);
				return value;
			} catch (error) {
				logger.warn?.(`session "${id}": recap generation failed: ${String(error?.message ?? error)}`);
				return hit;
			} finally {
				if (inflight.get(id) === entry) inflight.delete(id);
			}
		})();
		inflight.set(id, entry);
		return entry.promise;
	};

	ctx.on('session/event', (session, event) => {
		if (!settings.enabled) return;
		if (event.type !== 'turn/end') return;
		// A muted conversation neither pays nor writes; folding only hides the
		// card, so it keeps the history current for when it is reopened.
		if (modeOf(session.id) === 'muted') return;
		void ensure(session, false);
	});

	ctx.inject(['connection'], (cctx) => {
		const canRoute = typeof cctx.connection?.fetch?.register === 'function';
		noteCompat('connection.fetch.register()', canRoute);
		if (!canRoute) return;

		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: ROUTE,
					methods: ['GET'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let id = '';
						try {
							id = new URL(request.url, 'http://localhost').searchParams.get('sessionId') ?? '';
						} catch {
							return json(400, { error: 'bad request url' });
						}
						if (id === '') return json(400, { error: 'sessionId is required' });
						const mode = modeOf(id);
						const session = ctx.sessions.get(id);
						const memoFolded = memoFoldedOf(id);
						if (!settings.enabled) return json(200, {
							text: null, disabled: true, mode, memoFolded,
							hasMessages: session !== undefined && !isSubagentSession(session) && session.snapshotEvents().some((event) => event.type === 'user/message'),
							style: lineStyle(settings),
						});
						const hit = recaps.get(id);
						if (session !== undefined) {
							checkSessionShape(session);
							// A subagent conversation has no composer to show a note
							// above, and its parent drives it. Answering `subagent`
							// lets the browser hide the card and stop polling.
							if (isSubagentSession(session)) {
								return json(200, {
									subagent: true,
									text: null,
									seq: -1,
									latestSeq: -1,
									stale: false,
									missing: true,
									generating: false,
									running: false,
									loaded: true,
									turnCount: 0,
									mode: 'open',
									memoFolded,
									hasMessages: false,
									style: lineStyle(settings),
								});
							}
						}
						// A conversation the host has not opened yet still answers
						// from the cache. The card uses `loaded:false` to keep asking
						// quickly instead of waiting for its next 5-second tick — the
						// first open after a restart is exactly this case.
						if (session === undefined) {
							return json(200, {
								text: hit?.text ?? null,
								at: hit?.at,
								seq: hit?.seq ?? -1,
								latestSeq: -1,
								stale: false,
								missing: hit === undefined,
								generating: inflight.has(id),
								running: false,
								loaded: false,
								turnCount: 0,
								mode,
								memoFolded,
								hasMessages: false,
								style: lineStyle(settings),
							});
						}
						// Reading never buys a line: one is written on `turn/end` or
						// by an explicit button, so opening an old conversation is free.
						const events = session.snapshotEvents();
						const latestSeq = lastTurnEndSeq(events);
						const turns = turnIndex(events);
						const last = turns.at(-1);
						return json(200, {
							text: hit?.text ?? null,
							at: hit?.at,
							seq: hit?.seq ?? -1,
							latestSeq,
							stale: hit !== undefined && latestSeq >= 0 && hit.seq !== latestSeq,
							missing: hit === undefined,
							generating: inflight.has(id),
							running: last !== undefined && !last.ended,
							loaded: true,
							turnCount: turns.filter((item) => item.ended).length,
							mode,
							memoFolded,
							hasMessages: events.some((event) => event.type === 'user/message'),
							style: lineStyle(settings),
						});
					},
				}),
			'sticky-recap: route',
		);

		// One registration for both methods. Manual notes never touch LLMs,
		// generated recaps, history, diagnostics, or the conversation event log.
		cctx.effect(
			() => cctx.connection.fetch.register({
				path: MEMO_ROUTE,
				methods: ['GET', 'POST'],
				requestBody: 'buffered',
				fetch: async (request) => {
					if (request.method === 'GET') {
						const params = new URL(request.url, 'http://localhost').searchParams;
						const id = params.get('sessionId') ?? '';
						if (id === '') return json(400, { error: 'sessionId is required' });
						// Explicit picker reads may borrow a cold readonly observation.
						// Ordinary cold polling retains the cached 200/unloaded contract.
						if (params.get('turns') === '1') {
							try {
								const source = await memoSession(id);
								if (source === undefined) return json(404, { error: 'unknown session' });
								await pruneOrphanMemos();
								return json(200, memoReport(id, source.session, source.events));
							} catch (error) {
								const missing = error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' || error?.name === 'SessionPersistenceNotFoundError';
								return json(missing ? 404 : 500, { error: String(error?.message ?? error) });
							}
						}
						await pruneOrphanMemos();
						const session = ctx.sessions.get(id);
						return json(200, memoReport(id, session, session?.snapshotEvents()));
					}
					let body;
					try { body = await request.json(); } catch { return json(400, { error: 'body must be JSON' }); }
					const id = typeof body?.sessionId === 'string' ? body.sessionId : '';
					if (id === '') return json(400, { error: 'sessionId is required' });
					if (body.action !== 'save' && body.action !== 'delete') return json(400, { error: 'action must be save or delete' });
					if (body.action === 'save' && (typeof body.text !== 'string' || body.text.trim() === '')) return json(400, { error: 'text is required' });
					if (body.action === 'save' && body.turn !== undefined && !Number.isSafeInteger(body.turn)) return json(400, { error: 'turn must be a safe integer' });
					if ((body.action === 'delete' || body.id !== undefined) && (typeof body.id !== 'string' || body.id === '')) return json(400, { error: 'id is required' });
					try {
						const source = await memoSession(id);
						if (source === undefined) return json(404, { error: 'unknown session' });
						const { session, events } = source;
						if (isSubagentSession(session)) return json(403, { ...memoReport(id, session, events), error: 'subagent memos are unavailable' });
						if (memoStore.error !== undefined) throw new Error('memos.json could not be loaded; refusing to overwrite it');
						const rows = [...(memos.get(id) ?? [])];
						const index = body.id === undefined ? -1 : rows.findIndex((row) => row.id === body.id);
						if (body.id !== undefined && index < 0) return json(404, { error: 'unknown memo' });
						if (body.action === 'delete') rows.splice(index, 1);
						else {
							const turns = memoTurnIndex(events);
							if (body.turn !== undefined && !turns.some((item) => item.turn === body.turn)) return json(400, { error: 'turn does not exist in this session' });
							const latest = turns.at(-1);
							if (body.turn === undefined && index < 0 && latest === undefined) return json(409, { error: 'session has no numbered turn' });
							const turn = body.turn ?? (index < 0 ? latest.turn : rows[index].turn);
							const row = { id: body.id ?? randomUUID(), text: body.text, turn, at: Date.now() };
							if (index < 0) rows.push(row);
							else rows[index] = row;
						}
						const next = new Map(memos);
						if (rows.length === 0) next.delete(id);
						else next.set(id, rows);
						storeMemos(dir, next);
						memos = next;
						return json(200, memoReport(id, session, events));
					} catch (error) {
						const missing = error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' || error?.name === 'SessionPersistenceNotFoundError';
						return json(missing ? 404 : 500, { error: String(error?.message ?? error) });
					}
				},
			}),
			'sticky-recap: memo route',
		);

		cctx.effect(
			() => cctx.connection.fetch.register({
				path: MEMO_SEARCH_ROUTE,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: async () => json(200, await memoSearchReport()),
			}),
			'sticky-recap: memo search route',
		);

		// Explicit generation: the card's 「生成」/「更新」 buttons and nothing else.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: GENERATE_ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let body;
						try {
							body = await request.json();
						} catch {
							return json(400, { error: 'body must be JSON' });
						}
						const id = typeof body?.sessionId === 'string' ? body.sessionId : '';
						if (id === '') return json(400, { error: 'sessionId is required' });
						const session = ctx.sessions.get(id);
						if (session === undefined) return json(404, { error: 'unknown session' });
						if (!settings.enabled) return json(200, { text: null, disabled: true });
						try {
							const value = await ensure(session, true);
							if (value === undefined) return json(200, { text: null });
							return json(200, { text: value.text, at: value.at, style: lineStyle(settings) });
						} catch (error) {
							return json(502, { error: String(error?.message ?? error) });
						}
					},
				}),
			'sticky-recap: generate route',
		);

		// Per-conversation display state: the card's × menu writes here. Flipping
		// a switch is free; it never generates, so reopening a conversation shows
		// what already exists instead of buying the newest turn's line.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: PREFS_ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let body;
						try {
							body = await request.json();
						} catch {
							return json(400, { error: 'body must be JSON' });
						}
						const id = typeof body?.sessionId === 'string' ? body.sessionId : '';
						if (id === '') return json(400, { error: 'sessionId is required' });
						const hasMode = body.mode !== undefined;
						const hasMemoFolded = body.memoFolded !== undefined;
						if (hasMode && !SESSION_MODES.has(body.mode)) return json(400, { error: 'mode must be open, folded or muted' });
						if (hasMemoFolded && typeof body.memoFolded !== 'boolean') return json(400, { error: 'memoFolded must be boolean' });
						if (!hasMode && !hasMemoFolded) return json(400, { error: 'mode or memoFolded is required' });
						try {
							if (hasMode && !hasMemoFolded) setMode(id, body.mode);
							else setPrefs(id, { ...(hasMode ? { mode: body.mode } : {}), ...(hasMemoFolded ? { memoFolded: body.memoFolded } : {}) });
						} catch (error) {
							return json(500, { error: String(error?.message ?? error) });
						}
						return json(200, { sessionId: id, mode: modeOf(id), memoFolded: memoFoldedOf(id) });
					},
				}),
			'sticky-recap: prefs route',
		);

		// The settings page's conversation board. A read-only snapshot: no
		// model call, no conversation switch written, and no log opened for a
		// conversation the projection cache can already describe.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: BOARD_ROUTE,
					methods: ['GET'],
					requestBody: 'buffered',
					fetch: async () => {
						try {
							return json(200, await boardReport());
						} catch (error) {
							logger.warn?.(`会话状态板: ${String(error?.message ?? error)}`);
							return json(502, { error: String(error?.message ?? error) });
						}
					},
				}),
			'sticky-recap: board route',
		);

		// Outline history: list the lines, plan a backfill, or run one batch. The
		// plan is free; only `run` calls a model, and only for the turns listed.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: HISTORY_ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let body;
						try {
							body = await request.json();
						} catch {
							return json(400, { error: 'body must be JSON' });
						}
						const id = typeof body?.sessionId === 'string' ? body.sessionId : '';
						if (id === '') return json(400, { error: 'sessionId is required' });
						const session = ctx.sessions.get(id);
						if (session === undefined) return json(404, { error: 'unknown session' });
						checkSessionShape(session);
						const action = typeof body?.action === 'string' ? body.action : 'list';
						const requestedMode = LINE_MODES.has(body?.mode) ? body.mode : settings.mode;
						// A subagent conversation never writes notes, so nothing here
						// may call a model or adopt a cached line for it.
						if (isSubagentSession(session)) {
							if (action === 'list') {
								return json(200, { subagent: true, mode: requestedMode, batchSize: settings.batchSize, turns: [], missing: 0 });
							}
							return json(403, { error: '这是子代理会话，不写小纸条', subagent: true });
						}
						const events = session.snapshotEvents();
						const ended = turnIndex(events).filter((item) => item.ended);
						// A cached line from before the history file existed is adopted
						// as the newest turn's entry: no model call, just the disk record.
						const cached = recaps.get(id);
						const latestSeq = lastTurnEndSeq(events);
						const latest = ended.at(-1);
						const latestEntry = latest === undefined ? undefined : history.get(id)?.get(latest.turn);
						if (cached !== undefined && latest !== undefined && latestSeq >= 0 && cached.seq === latestSeq
							&& Object.keys(latestEntry?.lines ?? {}).length === 0) {
							// The adopting line predates any style record, so it goes in
							// the legacy bucket and stays visible under every style.
							setHistoryLine(id, latest.turn, cached.text, '');
						}
						const mode = requestedMode;
						const lineOf = (turn) => historyLineOf(id, turn, mode);
						const legacyOf = (turn) => historyLegacyOf(id, turn);
						if (action === 'list') {
							return json(200, {
								mode,
								batchSize: settings.batchSize,
								turns: ended.map((item) => ({
									turn: item.turn,
									line: lineOf(item.turn),
									legacy: legacyOf(item.turn),
								})),
								missing: ended.filter((item) => lineOf(item.turn) === null).length,
							});
						}
						if (action === 'plan') {
							const batchSize = readBatchSize(body?.batch, settings.batchSize);
							const scope = body?.scope === 'all' ? 'all' : 'missing';
							const wanted = scope === 'all' ? ended : ended.filter((item) => lineOf(item.turn) === null);
							let targets;
							try {
								targets = describeTargets(session, body?.target);
							} catch (error) {
								return json(400, { error: String(error?.message ?? error) });
							}
							const batches = planBatches(wanted, batchSize);
							return json(200, {
								mode,
								scope,
								batchSize,
								calls: batches.length,
								chars: wanted.reduce((sum, item) => sum + turnChars(item), 0),
								batches,
								turns: wanted.map((item) => item.turn),
								targets,
								pricePerCall: settings.pricePerCall,
							});
						}
						if (action === 'run') {
							const wanted = Array.isArray(body?.turns)
								? body.turns.map(Number).filter((turn) => Number.isSafeInteger(turn))
								: [];
							if (wanted.length === 0) return json(400, { error: 'turns must list at least one turn' });
							if (body?.target !== undefined && body.target !== null) {
								try {
									resolveOwnTarget(body.target);
								} catch (error) {
									return json(400, { error: String(error?.message ?? error) });
								}
							}
							try {
								return json(200, await runBackfill(session, events, wanted, { mode, target: body?.target }));
							} catch (error) {
								return json(502, { error: String(error?.message ?? error) });
							}
						}
						return json(400, { error: `unknown action "${action}"` });
					},
				}),
			'sticky-recap: history route',
		);

		// The raw view's rows ask for one turn at a time. The list carries only
		// capped previews, so full text is read here, on demand, and only when a
		// row is actually opened; opening the panel stays free.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: TURN_ROUTE,
					methods: ['GET'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let params;
						try {
							params = new URL(request.url, 'http://localhost').searchParams;
						} catch {
							return json(400, { error: 'bad request url' });
						}
						const id = params.get('sessionId') ?? '';
						if (id === '') return json(400, { error: 'sessionId is required' });
						const turn = Number(params.get('turn'));
						if (!Number.isSafeInteger(turn) || turn < 0) return json(400, { error: 'turn must be a non-negative integer' });
						const session = ctx.sessions.get(id);
						if (session === undefined) return json(404, { error: 'unknown session' });
						return json(200, { turn, ...turnText(session.snapshotEvents(), turn) });
					},
				}),
			'sticky-recap: turn route',
		);

		// One registration per path: the gateway keys exact routes by path and
		// rejects a second one, so GET and POST share a spec and a handler.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: SETTINGS_ROUTE,
					methods: ['GET', 'POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						if (request.method === 'GET') return json(200, { settings: publicSettings(settings) });
						let body;
						try {
							body = await request.json();
						} catch {
							return json(400, { error: 'body must be JSON' });
						}
						if (body === null || typeof body !== 'object') return json(400, { error: 'body must be an object' });
						// Refuse a key the header cannot carry, so a mis-paste never
						// replaces a working key in the settings file.
						if (body.apiKeys !== null && typeof body.apiKeys === 'object') {
							for (const value of Object.values(body.apiKeys)) {
								if (typeof value === 'string' && value.trim() !== '') {
									const problem = keyProblem(value.trim());
									if (problem !== undefined) return json(400, { error: problem });
								}
							}
						}
						try {
							applySettings(body);
						} catch (error) {
							return json(400, { error: String(error?.message ?? error) });
						}
						return json(200, { settings: publicSettings(settings) });
					},
				}),
			'sticky-recap: settings route',
		);

		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: STATS_ROUTE,
					methods: ['GET'],
					requestBody: 'buffered',
					fetch: async () => json(200, statsReport()),
				}),
			'sticky-recap: stats route',
		);

		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: TEST_ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let body;
						try {
							body = await request.json();
						} catch {
							body = {};
						}
						const pick = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback);
						const first = ownTargets(settings).find((target) => target.baseUrl !== '' && target.apiKey !== '' && target.model !== '');
						const baseUrl = pick(body?.baseUrl, pick(first?.baseUrl, ''));
						const model = pick(body?.model, pick(first?.model, ''));
						const apiKey = pick(body?.apiKey, pick(first?.apiKey, ''));
						const missing = [];
						if (baseUrl === '') missing.push('Base URL');
						if (apiKey === '') missing.push('API Key');
						if (model === '') missing.push('模型名');
						if (missing.length > 0) return json(400, { ok: false, error: `还缺 ${missing.join(' / ')}` });
						const started = Date.now();
						try {
							const { text } = await callChat({
								baseUrl,
								apiKey,
								model,
								messages: [
									{ role: 'system', content: PROBE_SYSTEM },
									{ role: 'user', content: 'ping' },
								],
								maxTokens: 64,
								timeoutMs: Math.min(config.timeoutMs, 30000),
							});
							return json(200, { ok: true, ms: Date.now() - started, sample: cleanLine(text) });
						} catch (error) {
							return json(200, { ok: false, ms: Date.now() - started, error: describeError(error) });
						}
					},
				}),
			'sticky-recap: test route',
		);

		// Speed test: one probe per configured model, two at a time, so a long
		// list does not take a minute and rate limits stay happy.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: BENCH_ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let body;
						try {
							body = await request.json();
						} catch {
							body = {};
						}
						const wanted = Array.isArray(body?.targets)
							? new Set(body.targets.map((item) => `${item?.provider ?? ''}@${item?.model ?? ''}`))
							: undefined;
						const targets = ownTargets(settings).filter((target) => wanted === undefined || wanted.has(`${target.provider}@${target.model}`));
						if (targets.length === 0) return json(400, { rows: [], error: '还没有可测的模型：先添加提供方、地址、Key 和模型' });
						const rows = [];
						const queue = [...targets];
						const worker = async () => {
							while (queue.length > 0) {
								const target = queue.shift();
								if (target === undefined) return;
								const started = Date.now();
								try {
									const { text, usage } = await callChat({
										baseUrl: target.baseUrl,
										apiKey: target.apiKey,
										model: target.model,
										messages: [
											{ role: 'system', content: PROBE_SYSTEM },
											{ role: 'user', content: 'ping' },
										],
										maxTokens: 64,
										timeoutMs: Math.min(config.timeoutMs, 30000),
									});
									// A speed test is a real call: it spends tokens, so the
									// diagnostics have to count it too.
									record({ kind: 'test', at: started, provider: target.provider, providerName: target.providerName, model: target.model, ms: Date.now() - started, ok: true, input: usage.input, output: usage.output });
									rows.push({ provider: target.provider, providerName: target.providerName, model: target.model, ms: Date.now() - started, ok: true, sample: cleanLine(text) });
								} catch (error) {
									const message = describeError(error);
									record({ kind: 'test', at: started, provider: target.provider, providerName: target.providerName, model: target.model, ms: Date.now() - started, ok: false, error: message });
									rows.push({ provider: target.provider, providerName: target.providerName, model: target.model, ms: Date.now() - started, ok: false, error: message });
								}
							}
						};
						await Promise.all([worker(), worker()]);
						rows.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
						return json(200, { rows, error: '' });
					},
				}),
			'sticky-recap: bench route',
		);

		// "Clear" buttons: the diagnostics counters, or the cached lines.
		cctx.effect(
			() =>
				cctx.connection.fetch.register({
					path: CLEAR_ROUTE,
					methods: ['POST'],
					requestBody: 'buffered',
					fetch: async (request) => {
						let body;
						try {
							body = await request.json();
						} catch {
							body = {};
						}
						const what = body?.what;
						if (what !== 'stats' && what !== 'cache') return json(400, { error: 'what must be "stats" or "cache"' });
						clearState(what);
						return json(200, { ok: true, what, cached: recaps.size });
					},
				}),
			'sticky-recap: clear route',
		);
	});
}
