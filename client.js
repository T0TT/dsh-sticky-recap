/**
 * Browser half of dsh-sticky-recap ("小纸条").
 *
 * Two surfaces:
 *
 * 1. `conversation.input.dock` — the resume line, a full-width band directly
 *    above the composer card. One muted line: where this task stopped and what
 *    the next move is. Generated and cached by the host
 *    (`/api/sticky-recap`); this half only fetches and renders it.
 * 2. `plugins.bundle.config` — the settings card on the Plugins page: on/off,
 *    the own-model queue (providers in fallback order, each with a key and a
 *    list of models), the speed test, diagnostics, how the line looks, and a
 *    live preview. Keys live in the host's own `settings.json`; the browser
 *    never sees one, only whether it is set.
 */
window.__ModuleLoader__.load({
	id: 'dsh-sticky-recap',
	factory(require) {
		// The bundle loader hands the factory only `require`; a module body that
		// wants CJS exports has to declare its own table (see dsh-synapse's client).
		const module = { exports: {} };
		const exports = module.exports;
		const React = require('react');
		const h = React.createElement;

		// The outline panel portals into document.body so a transformed or
		// scrolled composer ancestor cannot clip it. `react-dom` is a platform
		// module (the ghost-prompt plugin requires it too), not a bundled
		// dependency; a host that does not seed it still renders the panel
		// inline instead of failing the boot.
		const ReactDOM = (() => {
			try {
				return require('react-dom');
			} catch {
				return null;
			}
		})();

		/** Localization namespace owned by this plugin. */
		const NS = 'sessionRecap';

		/** Host routes the card talks to. */
		const SETTINGS_PATH = '/api/sticky-recap/settings';
		const STATS_PATH = '/api/sticky-recap/stats';
		const BENCH_PATH = '/api/sticky-recap/bench';
		const GENERATE_PATH = '/api/sticky-recap/generate';
		const HISTORY_PATH = '/api/sticky-recap/history';
		const PREFS_PATH = '/api/sticky-recap/prefs';
		const BOARD_PATH = '/api/sticky-recap/board';
		const MEMO_PATH = '/api/sticky-recap/memo';
		const MEMO_SEARCH_PATH = '/api/sticky-recap/memo-search';

		// Ephemeral UI intent only: never persisted to a conversation or generated.
		let memoNavigator = null;
		let pendingMemoJump = null;
		let memoJumpSequence = 0;
		const memoJumpListeners = new Set();
		function subscribeMemoJump(listener) {
			memoJumpListeners.add(listener);
			return () => memoJumpListeners.delete(listener);
		}
		function consumeMemoJump(sessionId) {
			if (pendingMemoJump?.sessionId !== sessionId) return null;
			const request = pendingMemoJump;
			pendingMemoJump = null;
			return request;
		}
		function requestMemoJump(sessionId, memo) {
			if (typeof memoNavigator?.openSession !== 'function') throw new Error('memo navigation unavailable');
			const request = { sessionId, turn: memo.turn, memoId: memo.id, token: ++memoJumpSequence };
			pendingMemoJump = request;
			try {
				// Installed official uiWorkspace owns the real main Session selection.
				memoNavigator.openSession(sessionId);
			} catch (error) {
				if (pendingMemoJump === request) pendingMemoJump = null;
				throw error;
			}
			for (const listener of memoJumpListeners) listener();
		}


		/**
		 * Ready-made OpenAI-compatible providers; picking one fills the address
		 * and offers its usual models. Kept in sync with the host's PRESETS.
		 */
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

		/** Font sizes the line may be drawn at. */
		const LINE_FONT_PX = { small: 12, normal: 13, large: 15 };

		/** Batch sizes the settings card and the outline offer; 'all' = one call when it fits. */
		const BATCH_STOPS = [1, 2, 3, 5, 8, 'all'];

		/** The font-size slider's three stops, smallest first. */
		const FONT_ORDER = ['small', 'normal', 'large'];

		/** The three line styles, in the order the pickers offer them. */
		const MODE_ORDER = ['progress', 'both', 'intent'];

		/** What the line looks like before the host has answered. */
		const LINE_STYLE = { opacity: 1, fontSize: 'normal', showLabel: true, showMemoLabel: true };

		/** A key is printable ASCII, same rule as the host. */
		const KEY_PATTERN = /^[\x21-\x7e]+$/u;

		/**
		 * The outline window remembers one global geometry: where it was left,
		 * how big it was. Opening another conversation or restarting the browser
		 * keeps it; the settings card and per-conversation state have their own
		 * files, this one is local to the browser.
		 */
		const OUTLINE_BOX_KEY = 'dsh-sticky-recap.outline-box';
		const OUTLINE_DEFAULT_WIDTH = 1040;
		const OUTLINE_DEFAULT_HEIGHT_RATIO = 0.86;
		const OUTLINE_MAX_HEIGHT = 880;
		const OUTLINE_MIN_WIDTH = 520;
		const OUTLINE_MIN_HEIGHT = 320;

		const outlineViewport = () => {
			const width = typeof window === 'undefined' ? 0 : Number(window.innerWidth);
			const height = typeof window === 'undefined' ? 0 : Number(window.innerHeight);
			return {
				width: Number.isFinite(width) && width > 0 ? width : 1200,
				height: Number.isFinite(height) && height > 0 ? height : 800,
			};
		};

		/** The default: 1040 wide / 86vh tall (capped), centered in the viewport. */
		const defaultOutlineBox = () => {
			const { width: vw, height: vh } = outlineViewport();
			const width = Math.min(OUTLINE_DEFAULT_WIDTH, vw - 48);
			const height = Math.min(Math.round(vh * OUTLINE_DEFAULT_HEIGHT_RATIO), OUTLINE_MAX_HEIGHT, vh - 48);
			return {
				left: Math.round((vw - width) / 2),
				top: Math.round((vh - height) / 2),
				width,
				height,
			};
		};

		/** Pull a stored or dragged window back inside the current viewport. */
		const clampOutlineBox = (box) => {
			const { width: vw, height: vh } = outlineViewport();
			const width = Math.max(OUTLINE_MIN_WIDTH, Math.min(Math.round(Number(box?.width) || 0), Math.max(OUTLINE_MIN_WIDTH, vw - 16)));
			const height = Math.max(OUTLINE_MIN_HEIGHT, Math.min(Math.round(Number(box?.height) || 0), Math.max(OUTLINE_MIN_HEIGHT, vh - 16)));
			const left = Math.min(Math.max(8, Math.round(Number(box?.left) || 0)), Math.max(8, vw - width - 8));
			const top = Math.min(Math.max(8, Math.round(Number(box?.top) || 0)), Math.max(8, vh - height - 8));
			return { left, top, width, height };
		};

		const loadOutlineBox = () => {
			try {
				const raw = typeof window === 'undefined' ? null : window.localStorage?.getItem(OUTLINE_BOX_KEY);
				const parsed = raw === null || raw === undefined || raw === '' ? null : JSON.parse(raw);
				if (parsed !== null && [parsed.left, parsed.top, parsed.width, parsed.height].every((value) => Number.isFinite(Number(value)))) {
					return clampOutlineBox(parsed);
				}
			} catch {
				// A blocked localStorage only means the default geometry.
			}
			return defaultOutlineBox();
		};

		const saveOutlineBox = (box) => {
			try {
				if (typeof window !== 'undefined') window.localStorage?.setItem(OUTLINE_BOX_KEY, JSON.stringify(box));
			} catch {
				// Remembering the size is a convenience, never a requirement.
			}
		};

		const zh = {
			'recap.label': '上次停在',
            'recap.name': '小纸条',
			'recap.close': '更多操作',
			'recap.fold': '收起这次',
			'recap.fold.hint': '下一轮答完也不自己出来',
			'recap.mute': '本对话不写小纸条',
			'recap.mute.hint': '后台也不再生成，省钱',
			'recap.folded': '小纸条已收起',
			'recap.folded.title': '点开恢复小纸条',
			'recap.muted': '小纸条 关',
            'memo.name': '随手记',
            'memo.label': '这里我想',
            'memo.count': '共 {n} 条',
            'memo.title': '随手记 · {n} 条',
            'memo.add': '+ 再记一条',
            'memo.save': '保存',
            'memo.cancel': '取消',
            'memo.close': '关闭随手记面板',
            'memo.fold': '收起随手记',
            'memo.expand': '展开随手记',
            'memo.delete': '删除这条随手记',
            'memo.turn': '第 {n} 轮',
            'memo.latest': '当前最新',
            'memo.list': '全部记录',
            'memo.noTurn': '发出第一条消息后才能保存，草稿会保留',
            'memo.counter': '{n} / 200 字 · 超出也能存',
            'memo.placeholder': '写一句备忘…',
            'memo.chooseTurn': '选择归属轮次',
            'memo.viewRaw': '查看原文',
            'memo.emptyKeep': '清空不会删除，请继续写或用 × 删除',
            'memo.record': '记一条',
            'memo.backNotes': '转到小纸条',
            'memo.failed': '随手记未能保存，请重试',
            'memo.export': '导出本对话随手记',
            'memo.export.short': '导出随手记',
            'memo.export.busy': '正在导出…',
            'memo.export.failed': '导出失败，请重试。未下载文件。',
            'memo.export.saveFailed': '随手记未能保存，已停止导出，请先重试保存。',
            'memo.export.empty': '本对话还没有已保存的随手记。',
            'memo.export.title': '本对话随手记',
            'memo.export.session': '会话名称',
            'memo.export.id': '会话 ID',
            'memo.export.time': '保存时间',
            'memo.export.unnamed': '会话 {id}',
            'memo.find.open': '查找随手记',
            'memo.find.other': '查找其他对话',
            'memo.find.hint': '找到记录，再回到它所属的对话。',
            'memo.find.close': '关闭查找随手记',
            'memo.find.search': '搜索随手记',
            'memo.find.placeholder': '搜索对话名称或随手记内容……',
            'memo.find.scope': '只显示有随手记的对话',
            'memo.find.sort': '按最近记录排序',
            'memo.find.loading': '正在读取随手记…',
            'memo.find.empty': '还没有已保存的随手记。',
            'memo.find.noMatches': '没有匹配的记录，试试其他关键词。',
            'memo.find.failed': '未能读取随手记，请重试。',
            'memo.find.retry': '重试',
            'memo.find.degraded': '部分会话资料暂不可用，下面的结果可能不完整。',
            'memo.find.archived': '已归档',
            'memo.find.archivedHint': '已归档，需先在会话列表恢复后查看原对话',
            'memo.find.visit': '查看所在轮次 →',
            'memo.find.navigating': '正在打开…',
            'memo.find.navigateFailed': '未能打开所在轮次，请重试。',
            'memo.find.navigationUnavailable': '当前无法使用会话导航，请刷新后重试。',
            'memo.find.sessionUnavailable': '暂时无法确认该对话可打开，请稍后再试。',
            'memo.find.unnamed': '会话 {id}',
            'memo.find.foot': '点击结果返回原对话，并定位对应轮次；不调用模型，不另建编辑器。',
            'card.showMemoLabel': '显示「这里我想」',
            'card.showMemoLabel.hint': '只管随手记标签，不影响「上次停在」。',
            'card.settingsMemo.title': '随手记',
            'card.settingsMemo.hint': '自己写的备忘，不调用模型。与小纸条共用上面的背景不透明度和字号，标签单独控制。',
            'card.settingsMemo.preview': '随手记实时预览 · 仅示例，不会保存成备忘',
            'card.settingsMemo.sample': '下次先试窄屏布局，再核对保存后的显示。',
			'recap.muted.title': '点开恢复这个对话的小纸条',
			'recap.open': '小纸条 开',
			'recap.open.title': '点一下收起小纸条',
			'recap.blank.enabled': '小纸条已开启，点击停写本对话',
			'recap.blank.muted': '本对话不写小纸条，点击开启',
			'recap.outline.more': '全览更多操作',
			'recap.toggleFailed': '没改成，再试一次',
			'recap.generate': '生成',
			'recap.generate.hint': '只补最新一轮',
			'recap.generating': '生成中…',
			'recap.failed': '生成失败',
			'recap.update': '更新',
			'recap.answering': '正在回答…',
			'recap.writing': '正在写小纸条…',
			'recap.stale': '小纸条停在更早的一轮，待更新',
			'recap.empty': '这一轮还没写小纸条（缺的多轮去全览补）',
			'recap.outline.notes': '小纸条',
			'recap.outline.raw': '原文',
			'recap.outline.missing': '未生成',
            'recap.outline.noLine': '本轮暂无小纸条',
			'recap.outline.generate': '生成',
			'recap.outline.again': '重试',
			'recap.outline.backfill': '补历史',
			'recap.outline.plan': '生成计划',
			'recap.outline.calls': '{n} 次调用',
			'recap.outline.chars': '约 {n} 字',
			'recap.outline.tokens': '约 {n} tokens（估算）',
			'recap.outline.speed': '平均 {n}s',
			'recap.outline.cooling': '冷却中',
			'recap.outline.estimate': 'token 按字数估算 · 未计入输出',
			'recap.outline.batchLine': '第 {a} 批：第 {b}–{c} 轮 · {n} 字',
			'recap.outline.singleLine': '第 {a} 批：第 {b} 轮 · {n} 字',
			'recap.outline.start': '开始',
			'recap.outline.cancel': '取消',
			'recap.outline.running': '第 {at}/{total} 批…',
			'recap.outline.done': '完成：{n} 批',
			'recap.outline.retry': '重试这一批',
			'recap.outline.all': '全部',
			'recap.outline.none': '没有需要补的轮次。',
			'recap.title': '你上一次离开这个对话时停下的位置，以及下一步。它来自最近两轮对话，只在这个对话里生效。',
			'recap.outline': '全览',
			'recap.outline.title': '这次对话从第一轮到现在的走向，一轮一行',
			'recap.outline.heading': '对话大纲',
			'recap.outline.count': '共 {n} 轮',
			'recap.outline.ask': '你问',
			'recap.outline.answer': '它答',
			'recap.outline.waiting': '正在回答…',
			'recap.outline.expand': '点开看这一轮全文',
			'recap.outline.loading': '读取原文…',
			'recap.outline.loadFailed': '读不到原文，再点一次试试',
			'recap.outline.mode': '档位',
			'recap.outline.model': '模型',
			'recap.outline.modelAuto': '自动（按设置）',
			'recap.outline.scope': '范围',
			'recap.outline.scopeMissing': '补缺的',
			'recap.outline.scopeAll': '全部重做',
			'recap.outline.legacy': '旧',
			'recap.outline.empty': '这个对话还没有轮次。',
			'recap.outline.close': '关闭',
			'recap.outline.maximize': '放大',
			'recap.outline.shrink': '还原',
			'recap.outline.reset': '重置',
			'recap.outline.reset.hint': '恢复默认的大小和位置',
			'recap.outline.goto': '转到',
			'recap.outline.goto.hint': '切到原文，定位到这一轮（不展开）',
			'recap.outline.resize': '拖动改大小',
			'card.loading': '读取设置…',
			'card.unavailable': '设置接口不可用：宿主半没有挂上，重载后仍这样就是插件没装好。',
			'card.enabled': '启用小纸条',
			'card.enabled.hint': '每轮结束后，在输入框上方生成一句话。单个对话要不要写，在卡片上的 × 里。',
			'card.source': '模型来源',
			'card.source.hint': '跟随会话用当前对话的模型；自带模型按下面的队列逐个尝试。',
			'card.source.session': '跟随会话',
			'card.source.own': '自带模型',
			'card.providers': '自带模型队列',
			'card.providers.hint': '从上到下、从每个提供方的第一个模型往后，失败就顺延。排在前面的就是优先用的。',
			'card.providers.empty': '还没有提供方，点「添加」选一个预设。',
			'card.provider.add': '添加提供方',
			'card.provider.remove': '删除',
			'card.provider.up': '上移',
			'card.provider.down': '下移',
			'card.provider.preset': '服务商',
			'card.provider.baseUrl': 'Base URL',
			'card.provider.baseUrl.hint': '预设会帮你填；只有「自定义」需要自己改。',
			'card.provider.key': 'API Key',
			'card.provider.key.set': '已保存，输入新值可替换',
			'card.provider.key.unset': '未设置',
			'card.provider.key.hint': '只存在插件目录，不回显，也不写进配置文件。',
			'card.provider.models': '模型（按顺序）',
			'card.provider.models.hint': '逗号分隔，排在前面的先用；留空就不参与。',
			'card.provider.keyInvalid': 'Key 只能是英文字母、数字和符号',
			'card.bench': '测速',
			'card.bench.hint': '把队列里的模型各跑一次，看谁快、谁不能用了；「置顶」把它排到最前。',
			'card.bench.run': '全部测一遍',
			'card.bench.running': '测速中…',
			'card.bench.empty': '队列里还没有可测的模型。',
			'card.bench.failed': '失败',
			'card.bench.use': '置顶',
			'card.bench.fastest': '最快',
			'card.diag': '诊断',
			'card.diag.hint': '本次 DSH 运行的调用次数、耗时和 token 用量，重启清零。',
			'card.diag.summary': '{calls} 次生成 · 成功 {ok} · 失败 {failed} · 平均 {ms} ms · 输入 {input} / 输出 {output} tokens',
			'card.diag.empty': '还没有生成记录。',
			'card.diag.model': '模型',
			'card.diag.calls': '次数',
			'card.diag.avg': '平均',
			'card.diag.input': '输入',
			'card.diag.output': '输出',
			'card.diag.recent': '最近几次',
			'card.diag.failures': '失败中的模型（{minutes} 分钟内跳过）',
			'card.diag.refresh': '刷新',
			'card.diag.clearStats': '清空统计',
			'card.diag.clearCache': '清空缓存',
			'card.diag.export': '导出诊断',
			'card.diag.test': '测速',
			'card.diag.untitled': '未命名对话',
			'card.diag.ok': '成功',
			'card.diag.compatOk': '兼容性：会话头、事件快照、轮次投影都在',
			'card.diag.compatBad': '兼容性：{n} 项对不上',
			'card.diag.skipped': '已跳过子代理 {n} 次',
			'card.diag.turnOutline': 'turnOutline 投影',
			'card.diag.failed': '失败',
			'card.mode': '输出风格',
			'card.mode.hint': '这一行写什么。换风格只影响下一轮生成的句子；想立刻看到，点「清空缓存」。',
			'card.mode.progress': '进度',
			'card.mode.both': '意图 + 进度',
			'card.mode.intent': '纯意图',
			'card.maxChars': '一句话多长',
			'card.maxChars.hint': '希望它写多长；模型偶尔会超一点，不会被切掉。越短越省，也越容易只剩结论。',
			'card.turns': '参考轮数',
			'card.turns.hint': '每次交给模型几轮问答；越多越贴上下文，也越费 token。',
			'card.opacity': '背景不透明度',
			'card.opacity.hint': '100% 是完全实色，背后内容不会透出来；只影响底色，不动文字。',
			'card.fontSize': '字号',
			'card.fontSize.hint': '这句话显示多大。',
			'card.fontSize.small': '小',
			'card.fontSize.normal': '标准',
			'card.fontSize.large': '大',
			'card.showLabel': '显示「上次停在」',
			'card.showLabel.hint': '关掉后只留这句话，更省地方。',
			'card.scheduledMuted': '定时任务的对话默认不写',
			'card.scheduledMuted.hint': '定时任务投递过的对话（含固定到某个对话的任务）一打开就是已关，自动跑完不花写纸条的调用；在那个对话里点开就记住。关掉这个开关，就回到默认开着。',
			'card.preview': '预览：下面的设置会实时反映在这条上。',
			'card.preview.text.progress': '已改 200 条，等你重启 DSH 后继续。',
			'card.preview.text.both': '你要的是长消息先复述；草稿已给，等你确认。',
			'card.preview.text.intent': '你要的是长消息先复述，别直接答。',
			'card.preview.readout': '示例 {n} 字 · 目标 {cap} 字 · 最近 {turns} 轮',
			'card.readout.chars': '上限 {cap} 字',
			'card.readout.turns': '{turns} 轮',
			'card.readout.font': '字号 {size}',
			'card.batch': '补历史时每批几轮',
			'card.batch.hint': '旧对话批量生成时一次调用写几轮；「全部」= 放得下就一次。',
			'card.batch.all': '全部（一次）',
			'card.readout.batch': '{n} 轮/批',
			'card.adv': '高级',
			'card.adv.sub': '自带模型队列 · 测速 · 诊断',
			'card.adv.subSession': '诊断',
			'card.adv.providers': '{n} 个提供方',
			'card.adv.noProviders': '还没有提供方',
			'card.adv.avg': '平均 {s}',
			'card.board': '对话开关',
			'card.board.hint': '卡片上的 × 只管当前对话；被收起或关闭的会列在这里。这里只做恢复和撤销，不在这里关闭；恢复不会取消归档。',
			'card.board.all': '全部',
			'card.board.folded': '只看收起的',
			'card.board.muted': '只看关掉的',
			'card.board.showArchived': '显示已归档',
			'card.board.restoreAll': '全部恢复',
			'card.board.undoAll': '全部撤销',
			'card.board.undo': '撤销',
			'card.board.restoreAllTip': '恢复当前视图里的 {n} 个',
			'card.board.restoreAllNone': '当前视图里没有可恢复的',
			'card.board.undoAllTip': '撤销这一页里恢复过的 {n} 个',
			'card.board.undoAllNone': '这一页里还没有可撤销的',
			'card.board.confirmRestore': '这次把 {n} 个恢复成开（{folded} 个收起、{muted} 个关闭）。',
			'card.board.confirmUndo': '把恢复过的 {n} 个改回原来的状态（{folded} 个收起、{muted} 个关闭）。',
			'card.board.confirmArchivedRestore': '其中 {n} 个在归档里，恢复后仍留在归档。',
			'card.board.confirmArchivedUndo': '其中 {n} 个在归档里，撤销后仍留在归档。',
			'card.board.confirmNoSideFx': '不生成小纸条，也不会取消归档。',
			'card.board.cancel': '取消',
			'card.board.doRestore': '恢复 {n} 个',
			'card.board.doUndo': '撤销 {n} 个',
			'card.board.open': '开着',
			'card.board.stateFolded': '已收起',
			'card.board.stateMuted': '已关',
			'card.board.restore': '恢复',
			'card.board.ungrouped': '未归入工作区',
			'card.board.archived': '已归档（{n}）',
			'card.board.archivedNote': '平铺，不按工作区分组',
			'card.board.where': '工作区：{name}',
			'card.board.groupAll': '{n} 个对话',
			'card.board.groupMatch': '{n} 个匹配',
			'card.board.collapseAll': '收起全部组',
			'card.board.expandAll': '展开全部组',
			'card.board.collapse': '点组头收起',
			'card.board.collapsed': '已收起（视觉）',
			'card.board.empty': '这个视图没有对话。',
			'card.board.emptyUndo': '这一页恢复过的 {n} 个还能撤销。',
			'card.board.foot': '默认全展开；点组头可收起 / 展开。折叠只是视觉，恢复范围按筛选算，不按看得见的行算。归档默认不计入，打开「显示已归档」后才参与。',
			'card.board.loading': '正在读对话列表…',
			'card.board.failed': '读不到对话列表：{error}',
			'card.board.degraded': '会话服务不全，下面是降级结果：只有当前打开的对话，标题用 id 前 8 位。',
			'card.board.restoring': '恢复中…',
			'card.board.undoing': '撤销中…',
			'card.saving': '保存中…',
			'card.saved': '已保存',
			'card.saveFailed': '保存失败',
		};

		const en = {
			'recap.label': 'Left off at',
            'recap.name': 'Note',
			'recap.close': 'More options',
			'recap.fold': 'Hide for now',
			'recap.fold.hint': 'It stays hidden after the next reply too',
			'recap.mute': "Don't write notes here",
			'recap.mute.hint': 'Stops writing, so it stops costing calls',
			'recap.folded': 'Note hidden',
			'recap.folded.title': 'Show the note again',
			'recap.muted': 'Note off',
            'memo.name': 'Memos',
            'memo.label': 'My thought',
            'memo.count': '{n} memos',
            'memo.title': 'Memos · {n}',
            'memo.add': '+ Add a memo',
            'memo.save': 'Save',
            'memo.cancel': 'Cancel',
            'memo.close': 'Close memo panel',
            'memo.fold': 'Fold memos',
            'memo.expand': 'Expand memos',
            'memo.delete': 'Delete this memo',
            'memo.turn': 'Turn {n}',
            'memo.latest': 'Latest turn',
            'memo.list': 'All memos',
            'memo.noTurn': 'Send the first message before saving. Your draft is kept.',
            'memo.counter': '{n} / 200 characters · longer is OK',
            'memo.placeholder': 'Write a memo…',
            'memo.chooseTurn': 'Choose turn',
            'memo.viewRaw': 'View original',
            'memo.emptyKeep': 'Clearing does not delete. Keep writing or delete with ×.',
            'memo.record': 'Add memo',
            'memo.backNotes': 'Go to notes',
            'memo.failed': 'Memo could not be saved. Try again.',
            'memo.export': 'Export this conversation’s memos',
            'memo.export.short': 'Export memos',
            'memo.export.busy': 'Exporting…',
            'memo.export.failed': 'Export failed. Try again. No file was downloaded.',
            'memo.export.saveFailed': 'Memos could not be saved. Export stopped; retry saving first.',
            'memo.export.empty': 'This conversation has no saved memos yet.',
            'memo.export.title': 'Conversation memos',
            'memo.export.session': 'Session name',
            'memo.export.id': 'Session ID',
            'memo.export.time': 'Saved at',
            'memo.export.unnamed': 'Session {id}',
            'memo.find.open': 'Find memos',
            'memo.find.other': 'Find other conversations',
            'memo.find.hint': 'Find a saved memo, then return to its conversation.',
            'memo.find.close': 'Close memo finder',
            'memo.find.search': 'Search memos',
            'memo.find.placeholder': 'Search conversation titles or memo text…',
            'memo.find.scope': 'Only conversations with saved memos',
            'memo.find.sort': 'Most recently recorded first',
            'memo.find.loading': 'Reading memos…',
            'memo.find.empty': 'No saved memos yet.',
            'memo.find.noMatches': 'No matching records. Try another keyword.',
            'memo.find.failed': 'Could not read memos. Please retry.',
            'memo.find.retry': 'Retry',
            'memo.find.degraded': 'Some conversation metadata is unavailable; results may be incomplete.',
            'memo.find.archived': 'Archived',
            'memo.find.archivedHint': 'Archived. Restore it in the conversation list before opening the original.',
            'memo.find.visit': 'View original turn →',
            'memo.find.navigating': 'Opening…',
            'memo.find.navigateFailed': 'Could not open the original turn. Please retry.',
            'memo.find.navigationUnavailable': 'Conversation navigation is unavailable. Refresh and retry.',
            'memo.find.sessionUnavailable': 'This conversation cannot be opened right now. Please try again later.',
            'memo.find.unnamed': 'Session {id}',
            'memo.find.foot': 'Return to the original conversation and turn. No model calls or separate editor.',
            'card.showMemoLabel': 'Show "My thought"',
            'card.showMemoLabel.hint': 'Independent of the "Left off at" label.',
            'card.settingsMemo.title': 'Memos',
            'card.settingsMemo.hint': 'Your own notes, with no model calls. Background opacity and font size above apply to both notes and memos; their labels are independent.',
            'card.settingsMemo.preview': 'Live memo preview · sample only, not saved as a memo',
            'card.settingsMemo.sample': 'Next time, try the narrow layout first, then check the saved display.',
			'recap.muted.title': 'Turn this conversation’s note back on',
			'recap.open': 'Note · on',
			'recap.open.title': 'Hide the note for now',
			'recap.blank.enabled': 'Notes on. Click to stop writing in this conversation',
			'recap.blank.muted': 'Notes off. Click to enable for this conversation',
			'recap.outline.more': 'More outline actions',
			'recap.toggleFailed': 'Not saved — try again',
			'recap.generate': 'Generate',
			'recap.generate.hint': 'Latest turn only',
			'recap.generating': 'Generating…',
			'recap.failed': 'Generation failed',
			'recap.update': 'Update',
			'recap.answering': 'Answering…',
			'recap.writing': 'Writing the note…',
			'recap.stale': 'The note is a turn behind — update it',
			'recap.empty': 'This turn has no note yet (use Show all for older turns)',
			'recap.outline.notes': 'Notes',
			'recap.outline.raw': 'Raw',
			'recap.outline.missing': 'Not written',
            'recap.outline.noLine': 'No note for this turn yet',
			'recap.outline.generate': 'Generate',
			'recap.outline.again': 'Retry',
			'recap.outline.backfill': 'Backfill',
			'recap.outline.plan': 'Generation plan',
			'recap.outline.calls': '{n} calls',
			'recap.outline.chars': 'about {n} chars',
			'recap.outline.tokens': 'about {n} tokens (estimated)',
			'recap.outline.speed': 'avg {n}s',
			'recap.outline.cooling': 'cooling down',
			'recap.outline.estimate': 'tokens estimated from characters · output not included',
			'recap.outline.batchLine': 'Batch {a}: turns {b}–{c} · {n} chars',
			'recap.outline.singleLine': 'Batch {a}: turn {b} · {n} chars',
			'recap.outline.start': 'Start',
			'recap.outline.cancel': 'Cancel',
			'recap.outline.running': 'Batch {at}/{total}…',
			'recap.outline.done': 'Done: {n} batches',
			'recap.outline.retry': 'Retry this batch',
			'recap.outline.all': 'All',
			'recap.outline.none': 'Nothing to backfill.',
			'recap.title': 'Where this task stood when you last left it, and the next move — written from the most recent turns.',
			'recap.outline': 'Show all',
			'recap.outline.title': 'Every turn of this conversation, first to latest, one row each',
			'recap.outline.heading': 'Conversation outline',
			'recap.outline.count': '{n} turns',
			'recap.outline.ask': 'You asked',
			'recap.outline.answer': 'It said',
			'recap.outline.waiting': 'Answering…',
			'recap.outline.expand': 'Open this turn\'s full text',
			'recap.outline.loading': 'Reading the original…',
			'recap.outline.loadFailed': 'Could not read the original; click again.',
			'recap.outline.mode': 'Style',
			'recap.outline.model': 'Model',
			'recap.outline.modelAuto': 'Auto (settings)',
			'recap.outline.scope': 'Scope',
			'recap.outline.scopeMissing': 'Missing only',
			'recap.outline.scopeAll': 'Redo all',
			'recap.outline.legacy': 'old',
			'recap.outline.empty': 'This conversation has no turns yet.',
			'recap.outline.close': 'Close',
			'recap.outline.maximize': 'Expand',
			'recap.outline.shrink': 'Restore',
			'recap.outline.reset': 'Reset',
			'recap.outline.reset.hint': 'Back to the default size and position',
			'recap.outline.goto': 'Go to',
			'recap.outline.goto.hint': 'Switch to Raw and jump to this turn (not expanded)',
			'recap.outline.resize': 'Drag to resize',
			'card.loading': 'Loading settings…',
			'card.unavailable': 'The settings route is unavailable: the host half did not mount, or the plugin is not installed properly.',
			'card.enabled': 'Enable the sticky note',
			'card.enabled.hint': 'After each turn, write one line above the composer. Per-conversation on/off lives in the card’s × menu.',
			'card.source': 'Model source',
			'card.source.hint': 'Session follows this conversation\'s model; own walks the queue below model by model.',
			'card.source.session': 'Follow session',
			'card.source.own': 'Own models',
			'card.providers': 'Own-model queue',
			'card.providers.hint': 'Tried top to bottom, each provider\'s models left to right; a failure rolls over to the next one.',
			'card.providers.empty': 'No provider yet — press Add and pick a preset.',
			'card.provider.add': 'Add provider',
			'card.provider.remove': 'Remove',
			'card.provider.up': 'Move up',
			'card.provider.down': 'Move down',
			'card.provider.preset': 'Provider',
			'card.provider.baseUrl': 'Base URL',
			'card.provider.baseUrl.hint': 'A preset fills this in; only custom needs your own address.',
			'card.provider.key': 'API Key',
			'card.provider.key.set': 'Saved; type a new value to replace it',
			'card.provider.key.unset': 'Not set',
			'card.provider.key.hint': 'Stored in the plugin\'s own directory, never in the config file, never shown again.',
			'card.provider.models': 'Models (in order)',
			'card.provider.models.hint': 'Comma separated, first one wins first; empty means unused.',
			'card.provider.keyInvalid': 'A key can only contain letters, digits and symbols',
			'card.bench': 'Speed test',
			'card.bench.hint': 'Runs every queued model once; "promote" moves the winner to the front.',
			'card.bench.run': 'Test all',
			'card.bench.running': 'Testing…',
			'card.bench.empty': 'Nothing to test yet.',
			'card.bench.failed': 'Failed',
			'card.bench.use': 'Promote',
			'card.bench.fastest': 'Fastest',
			'card.diag': 'Diagnostics',
			'card.diag.hint': 'Calls, latency and tokens since DSH started; reset on restart.',
			'card.diag.summary': '{calls} generations · {ok} ok · {failed} failed · {ms} ms avg · {input} in / {output} out tokens',
			'card.diag.empty': 'No generation yet.',
			'card.diag.model': 'Model',
			'card.diag.calls': 'Calls',
			'card.diag.avg': 'Avg',
			'card.diag.input': 'In',
			'card.diag.output': 'Out',
			'card.diag.recent': 'Recent',
			'card.diag.failures': 'Models cooling down ({minutes} min)',
			'card.diag.refresh': 'Refresh',
			'card.diag.clearStats': 'Clear counters',
			'card.diag.clearCache': 'Clear cache',
			'card.diag.export': 'Export',
			'card.diag.test': 'Speed test',
			'card.diag.untitled': 'Untitled conversation',
			'card.diag.ok': 'ok',
			'card.diag.compatOk': 'Compatibility: session header, event snapshot and turn projection are present',
			'card.diag.compatBad': 'Compatibility: {n} check(s) missing',
			'card.diag.skipped': 'Subagents skipped: {n}',
			'card.diag.turnOutline': 'turnOutline projection',
			'card.diag.failed': 'failed',
			'card.mode': 'Line style',
			'card.mode.hint': 'What the line says. A switch only shows up on the next turn; press "Clear cache" to see it now.',
			'card.mode.progress': 'Progress',
			'card.mode.both': 'Ask + progress',
			'card.mode.intent': 'Ask only',
			'card.maxChars': 'Line length',
			'card.maxChars.hint': 'How long you want this line; the model may overshoot a little and nothing gets cut. Shorter is cheaper and usually loses detail.',
			'card.turns': 'Turns of context',
			'card.turns.hint': 'How many question/answer turns go to the model; more context costs more tokens.',
			'card.opacity': 'Background opacity',
			'card.opacity.hint': '100% is fully solid, nothing shows through; the text is never faded.',
			'card.fontSize': 'Font size',
			'card.fontSize.hint': 'How large the line is drawn.',
			'card.fontSize.small': 'Small',
			'card.fontSize.normal': 'Normal',
			'card.fontSize.large': 'Large',
			'card.showLabel': 'Show "Left off at"',
			'card.showLabel.hint': 'Turn it off to keep just the sentence.',
			'card.scheduledMuted': 'Scheduled conversations start muted',
			'card.scheduledMuted.hint': 'A conversation a scheduled task delivers into — including a task pinned to one conversation — opens muted, so an unattended run buys no note. Opening it by hand is remembered. Turn this off to go back to starting open.',
			'card.preview': 'Preview: the settings below change this line live.',
			'card.preview.text.progress': 'Changed 200 rows, waiting for your DSH restart.',
			'card.preview.text.both': 'You want long messages restated first; draft is up, waiting for your go.',
			'card.preview.text.intent': 'You want long messages restated before answering.',
			'card.preview.readout': 'sample {n} chars · target {cap} · last {turns} turns',
			'card.readout.chars': 'cap {cap}',
			'card.readout.turns': '{turns} turns',
			'card.readout.font': 'size {size}',
			'card.batch': 'Turns per batch when backfilling',
			'card.batch.hint': 'How many turns one call writes for an old conversation; "All" means one call when it fits.',
			'card.batch.all': 'All (one call)',
			'card.readout.batch': '{n} turns/batch',
			'card.adv': 'Advanced',
			'card.adv.sub': 'Own-model queue · Speed test · Diagnostics',
			'card.adv.subSession': 'Diagnostics',
			'card.adv.providers': '{n} providers',
			'card.adv.noProviders': 'No provider yet',
			'card.adv.avg': '{s} avg',
			'card.board': 'Conversation switches',
			'card.board.hint': 'The × on the card only affects this conversation; folded or muted ones are listed here. This list only restores and undoes — closing still happens in the × menu, and neither restores nor undoes unarchives.',
			'card.board.all': 'All',
			'card.board.folded': 'Folded only',
			'card.board.muted': 'Muted only',
			'card.board.showArchived': 'Show archived',
			'card.board.restoreAll': 'Restore all',
			'card.board.undoAll': 'Undo all',
			'card.board.undo': 'Undo',
			'card.board.restoreAllTip': 'Restore the {n} in this view',
			'card.board.restoreAllNone': 'Nothing to restore in this view',
			'card.board.undoAllTip': 'Undo the {n} this page restored',
			'card.board.undoAllNone': 'Nothing to undo on this page',
			'card.board.confirmRestore': 'This turns {n} back on ({folded} folded, {muted} muted).',
			'card.board.confirmUndo': 'This puts the {n} restored ones back ({folded} folded, {muted} muted).',
			'card.board.confirmArchivedRestore': '{n} of them are archived; they stay archived after the restore.',
			'card.board.confirmArchivedUndo': '{n} of them are archived; they stay archived after the undo.',
			'card.board.confirmNoSideFx': 'No note is generated, and nothing is unarchived.',
			'card.board.cancel': 'Cancel',
			'card.board.doRestore': 'Restore {n}',
			'card.board.doUndo': 'Undo {n}',
			'card.board.open': 'On',
			'card.board.stateFolded': 'Folded',
			'card.board.stateMuted': 'Muted',
			'card.board.restore': 'Restore',
			'card.board.ungrouped': 'Ungrouped',
			'card.board.archived': 'Archived ({n})',
			'card.board.archivedNote': 'Flat, not grouped by workspace',
			'card.board.where': 'Workspace: {name}',
			'card.board.groupAll': '{n} conversations',
			'card.board.groupMatch': '{n} matches',
			'card.board.collapseAll': 'Collapse all groups',
			'card.board.expandAll': 'Expand all groups',
			'card.board.collapse': 'Click to fold',
			'card.board.collapsed': 'Folded (visual)',
			'card.board.empty': 'No conversations in this view.',
			'card.board.emptyUndo': 'The {n} this page restored can still be undone.',
			'card.board.foot': 'Expanded by default; click a group header to fold it. Folding is visual only: the restore range follows the filter, not the rows you can see. Archived rows stay out of the counts until "Show archived" is on.',
			'card.board.loading': 'Reading conversations…',
			'card.board.failed': 'Could not read the conversation list: {error}',
			'card.board.degraded': 'Some DSH services are missing, so this is a reduced list: live conversations only, titles from the first 8 id characters.',
			'card.board.restoring': 'Restoring…',
			'card.board.undoing': 'Undoing…',
			'card.saving': 'Saving…',
			'card.saved': 'Saved',
			'card.saveFailed': 'Save failed',
		};

		/** Shown when the locale service is not available. */
		const FALLBACK = zh;

		const CSS = `
/* Handwritten notes share the summary surface; the editor overlay is anchored
   above it and scrolls internally, leaving the message composer in place. */
.SessionRecap_dock { position: relative; width: 100%; max-width: var(--dsh-composer-card-max-width, 100%); margin: 0 auto 2px; }
.SessionRecap_band { --SessionRecap_row-height: 33px; border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent)); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, Canvas); overflow: hidden; }
.SessionRecap_band:has(> .SessionRecap_card):has(> .SessionRecap_memoRow) { --SessionRecap_row-height: 30px; }
@supports (background: color-mix(in srgb, red 50%, transparent)) {
  .SessionRecap_band { border-color: color-mix(in srgb, var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent)) calc(var(--SessionRecap_alpha, 1) * 100%), transparent); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, Canvas) calc(var(--SessionRecap_alpha, 1) * 100%), transparent); }
}
.SessionRecap_band .SessionRecap_card { min-height: var(--SessionRecap_row-height); border: 0; border-radius: 0; margin: 0; align-items: center; background: transparent; }
.SessionRecap_band .SessionRecap_body { flex-wrap: nowrap; align-items: center; }
.SessionRecap_band .SessionRecap_text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.SessionRecap_pills { display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin-bottom: 3px; }
.SessionRecap_pills .SessionRecap_handle { width: auto; margin: 0; padding: 0; }
.SessionRecap_memoCount, .SessionRecap_memoLatest, .SessionRecap_memoItemText, .SessionRecap_memoAdd { border: 0; background: transparent; font: inherit; cursor: pointer; }
.SessionRecap_band:has(> .SessionRecap_memoRow) > .SessionRecap_card { padding-top: 4px; padding-bottom: 3px; }
.SessionRecap_memoRow { display: flex; align-items: center; gap: 6px; box-sizing: border-box; min-height: 22px; padding: 0 8px 3px 10px; font-size: inherit; line-height: 1.45; }
.SessionRecap_memoRow:only-child { padding-top: 5px; padding-bottom: 5px; min-height: 22px; }
.SessionRecap_memoLatest { flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: left; padding: 0; color: var(--dsw-alias-label-secondary, currentColor); }
.SessionRecap_memoCount { flex: 0 0 auto; padding: 0; color: var(--dsw-alias-label-tertiary, GrayText); font-size: 12px; }
.SessionRecap_memoPanel { position: absolute; z-index: 1190; bottom: calc(100% + 4px); left: 0; right: 0; box-sizing: border-box; max-height: min(70vh, 550px); overflow: auto; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 12px; background: var(--dsw-alias-bg-layer-2, Canvas); color: var(--dsw-alias-label-primary, CanvasText); box-shadow: 0 8px 28px #0002; font-size: 13px; }
.SessionRecap_memoPanelHead { display: flex; justify-content: space-between; align-items: center; padding: 3px 3px 8px; color: var(--dsw-alias-label-secondary, currentColor); }
.SessionRecap_memoEditor { flex: 1; min-width: 0; padding: 2px 0; }
.SessionRecap_memoInput { display: block; width: 100%; box-sizing: border-box; padding: 4px 9px; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 9px; background: var(--dsw-alias-bg-layer-2, Canvas); color: inherit; font: inherit; line-height: 20px; min-height: 30px; max-height: 70px; overflow-y: auto; resize: none; }
.SessionRecap_memoInput:focus { outline: 1px solid var(--dsw-alias-state-business-primary, #4d6bfe); border-color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.SessionRecap_memoEditLine { display: flex; align-items: flex-start; gap: 6px; }
.SessionRecap_memoEditLine .SessionRecap_memoInput { flex: 1 1 auto; min-width: 40px; }
.SessionRecap_memoRow > .SessionRecap_label { align-self: flex-start; margin-top: 7px; line-height: 20px; }
.SessionRecap_memoRow:not(:has(.SessionRecap_memoEditor)) > .SessionRecap_label { align-self: center; margin-top: 0; }
.SessionRecap_memoStatus { display: block; font-size: 12px; padding: 2px 0; }
.SessionRecap_turnPicker { flex: 0 0 auto; padding-top: 4px; }
.SessionRecap_turnTrigger { border: 0; border-radius: 5px; background: transparent; font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
/* The composer editor and its outer row share the recap's single-line height.
   The full memo panel and the outline editor keep their existing spacing. */
.SessionRecap_dock .SessionRecap_memoRow:has(> .SessionRecap_memoEditor) { --SessionRecap_inline-input-height: 26px; min-height: var(--SessionRecap_row-height); padding-block: calc((var(--SessionRecap_row-height) - var(--SessionRecap_inline-input-height)) / 2); }
.SessionRecap_dock .SessionRecap_memoRow > .SessionRecap_memoEditor { padding-block: 0; }
.SessionRecap_dock .SessionRecap_memoRow .SessionRecap_memoInput { padding-block: 2px; min-height: var(--SessionRecap_inline-input-height); max-height: calc(var(--SessionRecap_inline-input-height) + 40px); }
.SessionRecap_dock .SessionRecap_memoRow:has(> .SessionRecap_memoEditor) > .SessionRecap_label { margin-top: 3px; }
.SessionRecap_dock .SessionRecap_memoRow .SessionRecap_turnPicker { padding-top: 0; }
.SessionRecap_dock .SessionRecap_memoRow .SessionRecap_turnTrigger { padding-block: 0; min-height: var(--SessionRecap_inline-input-height); line-height: 20px; }
/* dsh-mobile's nested opt-out avoids its 44px height floor in this row.
   Preserve the remote buttons' width and touch behavior, not their height. */
@media (pointer: coarse) {
  .dshm-main[data-dsh-panel="1"] [data-slot="main"] .SessionRecap_dock .SessionRecap_memoRow[data-dsh-adapt="off"] button { min-width: 44px; touch-action: manipulation; }
}
.SessionRecap_turnMenu { position: fixed; z-index: 1350; width: min(520px, calc(100vw - 24px)); box-sizing: border-box; overflow-y: auto; overflow-x: hidden; padding: 5px; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, Canvas); color: var(--dsw-alias-label-primary, CanvasText); box-shadow: 0 8px 28px #0003; font-size: 12px; }
.SessionRecap_turnOption { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 31px; border-radius: 5px; }
.SessionRecap_turnOption:hover, .SessionRecap_turnOption[data-selected="true"] { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 7%, transparent)); }
.SessionRecap_turnSelect { display: flex; align-items: center; flex: 1 1 auto; min-width: 0; gap: 8px; padding: 6px 5px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.SessionRecap_turnNumber { flex: 0 0 56px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.SessionRecap_turnPreview { display: block; flex: 1 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--dsw-alias-label-secondary, currentColor); }
.SessionRecap_turnPreview > span { display: inline-block; white-space: nowrap; transform: translateX(0); }
.SessionRecap_turnPreview:hover, .SessionRecap_turnSelect:focus-visible .SessionRecap_turnPreview { text-overflow: clip; }
.SessionRecap_turnPreview:hover > span, .SessionRecap_turnSelect:focus-visible .SessionRecap_turnPreview > span { transform: translateX(var(--memo-travel, 0)); transition: transform var(--memo-duration, 3s) linear; }
.SessionRecap_turnView { flex: 0 0 auto; border: 0; padding: 5px 6px; background: transparent; color: var(--dsw-alias-state-business-primary, #4d6bfe); font: inherit; cursor: pointer; white-space: nowrap; }
.SessionRecap_outlineMemoText { flex: 1 1 auto; min-width: 0; border: 0; padding: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.SessionRecap_outlineActions { flex: 0 0 auto; margin-left: auto; }
/* More specific than the later generic .SessionRecap_outlineRow flex rule. */
.SessionRecap_outlineRow.SessionRecap_outlineRawRow { display: grid; grid-template-columns: minmax(0, 1fr) 96px; align-items: start; }
.SessionRecap_outlineRawRow .SessionRecap_rawHead { grid-column: 1; }
.SessionRecap_outlineRawRow .SessionRecap_rawFull { grid-column: 1 / -1; min-width: 0; }
.SessionRecap_backNotes { align-self: start; grid-column: 2; box-sizing: border-box; width: 96px; margin-left: 0; white-space: nowrap; }
@media (max-width: 540px) { .SessionRecap_memoRow { gap: 4px; } .SessionRecap_turnNumber { flex-basis: 47px; } }
@media (prefers-reduced-motion: reduce) { .SessionRecap_turnPreview:hover > span, .SessionRecap_turnSelect:focus-visible .SessionRecap_turnPreview > span { transition: none; } }
.SessionRecap_memoItem { display: flex; align-items: center; gap: 8px; padding: 9px 3px; border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 7%, transparent)); }
.SessionRecap_memoItemText { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: left; padding: 0; color: inherit; }
.SessionRecap_memoTurn { flex: 0 0 auto; font-size: 12px; color: var(--dsw-alias-label-tertiary, GrayText); }
.SessionRecap_memoAdd { padding: 9px 3px 3px; color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.SessionRecap_memoExport { display: block; margin-top: 8px; padding: 4px 3px; border: 0; background: transparent; color: var(--dsw-alias-label-tertiary, GrayText); font: inherit; font-size: 12px; cursor: pointer; text-align: left; }
.SessionRecap_memoExport:hover:not(:disabled) { color: var(--dsw-alias-state-business-primary, #4d6bfe); text-decoration: underline; }
.SessionRecap_memoExport:disabled { cursor: default; opacity: .6; }


.SessionRecap_card {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 100%);
  margin: 0 auto 2px;
  padding: 6px 8px 6px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  font-size: 13px;
  line-height: 1.45;
}
/* The opacity slider fades the card surface toward transparent; at 100% the
   layer colour is solid, so text behind the card never shows through. */
@supports (background: color-mix(in srgb, red 50%, transparent)) {
  .SessionRecap_card {
    border-color: color-mix(in srgb, var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent)) calc(var(--SessionRecap_alpha, 1) * 100%), transparent);
    background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, Canvas) calc(var(--SessionRecap_alpha, 1) * 100%), transparent);
  }
}
.SessionRecap_body {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  flex-wrap: wrap;
  gap: 0 6px;
}
.SessionRecap_label {
  flex: 0 0 auto;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
}
.SessionRecap_text {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--dsw-alias-label-secondary, currentColor);
  white-space: normal;
  overflow-wrap: anywhere;
}
.SessionRecap_close {
  flex: 0 0 auto;
  margin: 0 -2px 0 0;
  padding: 0 4px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font: inherit;
  line-height: 1.25;
  cursor: pointer;
}
.SessionRecap_close:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
  color: var(--dsw-alias-label-secondary, currentColor);
}
/* After the line is dismissed, this small handle stays behind: one click brings
   the note back, so looking at it again never costs a sent message. */
.SessionRecap_handle {
  display: flex;
  justify-content: flex-end;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 100%);
  margin: 0 auto 2px;
  padding: 0 2px;
}
.SessionRecap_handleBtn {
  height: 22px;
  padding: 0 9px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.SessionRecap_handleBtn:hover {
  color: var(--dsw-alias-label-secondary, currentColor);
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
/* The pill's state light: green while the conversation writes notes. */
.SessionRecap_dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 45%, transparent));
}
.SessionRecap_handleBtn[data-on="true"] .SessionRecap_dot {
  background: var(--dsw-alias-state-success-primary, #5bbf6a);
}
/* The × menu: two ways to stop seeing the card, next to where it lives. */
.SessionRecap_menu {
  position: fixed;
  z-index: 1200;
  width: 232px;
  padding: 5px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  box-shadow: 0 10px 26px color-mix(in srgb, #000 32%, transparent);
}
.SessionRecap_menuItem {
  display: block;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
}
.SessionRecap_menuItem:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.SessionRecap_menuSub {
  display: block;
  margin-top: 1px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 11px;
  line-height: 1.4;
}
.SessionRecap_cfg {
  display: flex;
  flex-direction: column;
  gap: 0;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
}
/* Settings-only memo group: preview reuses the live dock surface without an editor. */
.SessionRecap_settingsMemoGroup { margin: 14px 0; padding: 12px; border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent)); border-radius: 10px; }
.SessionRecap_settingsMemoTitle { margin: 0 0 3px; font-size: 13px; font-weight: 600; line-height: 20px; }
.SessionRecap_settingsMemoPreview { margin-top: 8px; }
.SessionRecap_settingsMemoPreview .SessionRecap_memoLatest { cursor: default; }
/* Shared memo finder: a bounded, read-only window above the outline. */
.SessionRecap_findSettingsHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
.SessionRecap_findEntry { flex: 0 0 auto; padding: 6px 12px; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 8px; background: transparent; color: var(--dsw-alias-state-business-primary, #4d6bfe); font: inherit; cursor: pointer; }
.SessionRecap_findBackdrop { position: fixed; z-index: 1500; inset: 0; display: grid; place-items: center; padding: 20px; box-sizing: border-box; background: #0005; color: var(--dsw-alias-label-primary, CanvasText); }
.SessionRecap_findWindow { display: flex; flex-direction: column; width: min(800px, 100%); max-height: min(82vh, 800px); min-height: min(300px, 80vh); box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 14px; background: var(--dsw-alias-bg-layer-2, Canvas); box-shadow: 0 18px 60px #0004; overflow: hidden; font-size: 13px; }
.SessionRecap_findHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding: 18px 20px 12px; }
.SessionRecap_findTitle { margin: 0; font-size: 17px; line-height: 24px; font-weight: 600; }
.SessionRecap_findHint { margin: 4px 0 0; color: var(--dsw-alias-label-tertiary, GrayText); font-size: 12px; }
.SessionRecap_findClose { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 22px; line-height: 24px; padding: 0 4px; }
.SessionRecap_findSearch { margin: 0 20px; padding: 10px 12px; min-width: 0; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 9px; background: var(--dsw-alias-bg-layer-1, Canvas); color: inherit; font: inherit; }
.SessionRecap_findSort { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; padding: 10px 20px; color: var(--dsw-alias-label-tertiary, GrayText); font-size: 12px; }
.SessionRecap_findResults { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; border-top: 1px solid var(--dsw-alias-border-l2, #ddd); }
.SessionRecap_findResult { display: flex; align-items: center; gap: 18px; padding: 15px 20px; border-bottom: 1px solid var(--dsw-alias-border-l2, #ddd); }
.SessionRecap_findMain { flex: 1; min-width: 0; }
.SessionRecap_findResultHead { display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px 10px; }
.SessionRecap_findResultTitle { font-weight: 600; overflow-wrap: anywhere; }
.SessionRecap_findWorkspace, .SessionRecap_findMeta, .SessionRecap_findArchivedHint { color: var(--dsw-alias-label-tertiary, GrayText); font-size: 12px; }
.SessionRecap_findArchived { padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l2, #ddd); border-radius: 5px; font-size: 11px; color: var(--dsw-alias-label-secondary, GrayText); }
.SessionRecap_findExcerpt { margin: 7px 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; max-height: 4.8em; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.SessionRecap_findMeta { display: flex; flex-wrap: wrap; gap: 10px; }
.SessionRecap_findVisit { flex: 0 0 auto; background: transparent; border: 0; padding: 7px 0; color: var(--dsw-alias-state-business-primary, #4d6bfe); cursor: pointer; font: inherit; font-size: 12px; }
.SessionRecap_findVisit:disabled { cursor: default; color: var(--dsw-alias-label-tertiary, GrayText); }
.SessionRecap_findState { padding: 26px 20px; color: var(--dsw-alias-label-secondary, GrayText); text-align: center; }
.SessionRecap_findNotice { margin: 0; padding: 8px 20px; color: var(--dsw-alias-label-secondary, GrayText); font-size: 12px; }
.SessionRecap_findError { color: var(--dsw-alias-state-error-primary, #c33); }
.SessionRecap_findFoot { padding: 12px 20px; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-tertiary, GrayText); }
.SessionRecap_findWindow button:focus-visible, .SessionRecap_findEntry:focus-visible, .SessionRecap_findSearch:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: 2px; }
@media (max-width: 580px) { .SessionRecap_findBackdrop { padding: 10px; } .SessionRecap_findWindow { max-height: 90vh; } .SessionRecap_findResult { flex-wrap: wrap; gap: 4px; } .SessionRecap_findVisit { margin-left: auto; } .SessionRecap_findSettingsHead { flex-wrap: wrap; gap: 8px; } }

.SessionRecap_cfgRow {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
}
.SessionRecap_cfgRow:last-child { border-bottom: none; }
.SessionRecap_cfgText { display: flex; flex-direction: column; gap: 2px; flex: 1 1 auto; min-width: 0; }
.SessionRecap_cfgTitle { font-weight: 500; line-height: 20px; }
.SessionRecap_cfgDesc { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); font-size: 12px; line-height: 18px; }
.SessionRecap_cfgCtl { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; flex: 0 0 auto; }
.SessionRecap_cfgWide { width: 100%; max-width: 460px; }
.SessionRecap_input {
  box-sizing: border-box;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 24%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-l1, transparent);
  color: inherit;
  font: inherit;
}
.SessionRecap_input:focus { outline: none; border-color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.SessionRecap_input:disabled, .SessionRecap_input[readonly] { opacity: 0.65; }
.SessionRecap_switch {
  width: 18px;
  height: 18px;
  margin: 2px 0 0;
  accent-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  cursor: pointer;
}
.SessionRecap_seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 25%, transparent));
  border-radius: 8px;
  gap: 2px;
}
.SessionRecap_segBtn {
  padding: 3px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  cursor: pointer;
}
.SessionRecap_segBtn[data-active="true"] {
  background: var(--dsw-alias-bg-l3, color-mix(in srgb, currentColor 16%, transparent));
  color: var(--dsw-alias-label-primary, inherit);
}
.SessionRecap_btn {
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 24%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-l2, color-mix(in srgb, currentColor 6%, transparent));
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.SessionRecap_btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent)); }
.SessionRecap_btn:disabled { opacity: 0.5; cursor: default; }
.SessionRecap_btnPrimary {
  border-color: transparent;
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
  color: #fff;
}
.SessionRecap_btnSmall { height: 24px; padding: 0 8px; font-size: 12px; }
.SessionRecap_range { width: 160px; accent-color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.SessionRecap_slider { display: flex; align-items: center; gap: 10px; }
.SessionRecap_sliderValue {
  min-width: 56px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
}
.SessionRecap_status { min-height: 18px; padding-top: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
.SessionRecap_keyState { font-size: 12px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
.SessionRecap_picker { position: relative; flex: none; }
.SessionRecap_pickerWide { width: 100%; max-width: 460px; }
.SessionRecap_trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  max-width: 260px;
  padding: 0 10px 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.SessionRecap_trigger:hover:not(:disabled),
.SessionRecap_trigger[aria-expanded="true"] {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));
}
.SessionRecap_trigger:disabled { opacity: 0.5; cursor: default; }
.SessionRecap_triggerLabel { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.SessionRecap_chevron { flex: none; opacity: 0.6; font-size: 11px; line-height: 1; }
.SessionRecap_menu {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 60;
  display: flex;
  flex-direction: column;
  min-width: 220px;
  max-width: 320px;
  max-height: 280px;
  overflow-y: auto;
  padding: 4px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: var(--dsw-radius-lg, 12px);
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.16));
}
.SessionRecap_pickerWide .SessionRecap_menu { left: 0; right: auto; width: 100%; min-width: 240px; }
/* Panel pickers sit at the left of their row: opening leftwards would leave
   the modal and get clipped, so they open rightwards instead. */
.SessionRecap_menuLeft { left: 0; right: auto; max-width: min(320px, 80vw); }
.SessionRecap_option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.SessionRecap_option:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent)); }
.SessionRecap_option[data-active="true"] { font-weight: 600; }
.SessionRecap_check { flex: none; width: 14px; opacity: 0.9; }
.SessionRecap_optionText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.SessionRecap_providers { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.SessionRecap_provider {
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 10px;
  padding: 8px 10px;
}
.SessionRecap_providerHead {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: left;
}
.SessionRecap_providerName { font-weight: 500; }
.SessionRecap_providerAddr {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
}
.SessionRecap_providerActions { display: flex; gap: 4px; flex: none; }
.SessionRecap_providerBody { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; }
.SessionRecap_field { display: flex; flex-direction: column; gap: 4px; }
.SessionRecap_fieldLabel { font-size: 12px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
.SessionRecap_inline { display: flex; align-items: center; gap: 6px; }
.SessionRecap_bench { display: flex; flex-direction: column; gap: 4px; width: 100%; }
.SessionRecap_benchRow {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent));
  font-size: 12px;
}
.SessionRecap_benchRow:last-child { border-bottom: none; }
.SessionRecap_benchMs { flex: none; width: 64px; }
.SessionRecap_benchName { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.SessionRecap_benchErr { color: var(--dsw-alias-state-error-primary, #d9534f); }
.SessionRecap_benchOk { color: var(--dsw-alias-state-success-primary, #2e9e5b); }
.SessionRecap_diag { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.SessionRecap_diagHead {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: left;
}
.SessionRecap_diagSummary { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); font-size: 12px; }
.SessionRecap_table { width: 100%; border-collapse: collapse; font-size: 12px; }
.SessionRecap_table th { text-align: right; font-weight: 500; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); padding: 3px 4px; }
.SessionRecap_table td { text-align: right; padding: 3px 4px; }
.SessionRecap_table th:first-child, .SessionRecap_table td:first-child { text-align: left; }
.SessionRecap_recent { display: flex; flex-direction: column; gap: 2px; font-size: 12px; max-height: 220px; overflow-y: auto; }
.SessionRecap_recentRow { display: flex; align-items: baseline; gap: 8px; }
.SessionRecap_recentTime { flex: none; width: 58px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
.SessionRecap_recentSource { flex: 0 1 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.SessionRecap_recentModel { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.SessionRecap_recentErr { color: var(--dsw-alias-state-error-primary, #d9534f); }
.SessionRecap_preview { padding: 12px 0 4px; }
.SessionRecap_previewHint { margin-bottom: 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
.SessionRecap_previewCard { max-width: 100%; margin: 0; }
/* The queue, the speed test and diagnostics are upkeep, not everyday knobs;
   one collapsed group keeps the card short and still one click away. */
.SessionRecap_adv {
  margin: 4px 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 10px;
  background: color-mix(in srgb, currentColor 3%, transparent);
  overflow: hidden;
}
.SessionRecap_advHead {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 12px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.SessionRecap_advHead:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));
}
.SessionRecap_advTitle { flex: 0 0 auto; font-weight: 600; }
.SessionRecap_advSub {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
}
.SessionRecap_advMeta {
  flex: 0 0 auto;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.SessionRecap_advBody {
  padding: 0 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
}
.SessionRecap_advBody .SessionRecap_cfgRow { padding: 10px 0; }
/* Conversation board: every conversation grouped by workspace, one row of
   state plus a restore button. The list scrolls inside the card. */
.SessionRecap_board {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
}
.SessionRecap_boardTitle { font-size: 13px; font-weight: 600; }
.SessionRecap_boardTitleRow { display: flex; align-items: center; gap: 10px; }
.SessionRecap_boardTitleRow .SessionRecap_boardTitle { flex: 1 1 auto; min-width: 0; }
.SessionRecap_boardToggleAll {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex: 0 0 auto;
  box-sizing: border-box;
  height: 24px;
  padding: 0 9px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.SessionRecap_boardToggleAll:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.SessionRecap_boardToggleAll:disabled { opacity: 0.45; cursor: default; }
.SessionRecap_boardHint {
  margin: 2px 0 10px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
}
.SessionRecap_boardToolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 9px; }
.SessionRecap_boardChips {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-l1, color-mix(in srgb, currentColor 6%, transparent));
}
.SessionRecap_boardChip {
  height: 24px;
  padding: 0 9px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.SessionRecap_boardChip[data-active="true"] {
  background: var(--dsw-alias-bg-l3, color-mix(in srgb, currentColor 16%, transparent));
  color: var(--dsw-alias-label-primary, inherit);
}
.SessionRecap_boardCount { margin-left: 4px; opacity: 0.7; font-variant-numeric: tabular-nums; }
.SessionRecap_boardChip[data-active="true"] .SessionRecap_boardCount { opacity: 1; }
.SessionRecap_boardSpacer { flex: 1 1 auto; min-width: 8px; }
.SessionRecap_boardCheck {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
  cursor: pointer;
}
.SessionRecap_boardCheck input { margin: 0; accent-color: var(--dsw-alias-state-business-primary, #4d6bfe); cursor: pointer; }
.SessionRecap_boardRestoreAll {
  height: 24px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.SessionRecap_boardRestoreAll:disabled { opacity: 0.45; cursor: default; }
.SessionRecap_boardUndoAll {
  height: 24px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.SessionRecap_boardUndoAll:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.SessionRecap_boardUndoAll:disabled { opacity: 0.45; cursor: default; }
.SessionRecap_boardWarn {
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--dsw-alias-state-warning-primary, #f59e0b);
}
.SessionRecap_boardList {
  max-height: 560px;
  overflow-y: auto;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 10px;
}
/* One workspace is one banded group: the same quiet gray band as the advanced
   row, rows indented behind a short tree line, 10px between groups. */
.SessionRecap_boardGroupWrap + .SessionRecap_boardGroupWrap {
  margin-top: 10px;
  border-top: 0.5px solid color-mix(in srgb, var(--dsw-alias-label-tertiary, #98a2b3) 12%, transparent);
}
.SessionRecap_boardGroup {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 9px 12px 8px;
  border: none;
  border-bottom: 0.5px solid color-mix(in srgb, var(--dsw-alias-label-tertiary, #98a2b3) 14%, transparent);
  --SessionRecap_bandTint: color-mix(in srgb, currentColor 3%, transparent);
  background-color: var(--dsw-alias-bg-base, Canvas);
  background-image: linear-gradient(var(--SessionRecap_bandTint), var(--SessionRecap_bandTint));
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.SessionRecap_boardGroup:hover {
  background-image:
    linear-gradient(
      var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)),
      var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent))
    ),
    linear-gradient(var(--SessionRecap_bandTint), var(--SessionRecap_bandTint));
}
.SessionRecap_boardGroup .SessionRecap_chevron {
  color: var(--dsw-alias-label-secondary, #667085);
  opacity: 1;
  font-size: 12px;
}
.SessionRecap_boardGroupName {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  font-weight: 650;
}
.SessionRecap_boardGroupCount {
  flex: 0 0 auto;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 11px;
}
.SessionRecap_boardGroupHint {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 10.5px;
}
.SessionRecap_boardGroupBody { position: relative; }
.SessionRecap_boardGroupBody::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 17px;
  width: 1px;
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #98a2b3) 40%, transparent);
  pointer-events: none;
}
.SessionRecap_boardRow {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 12px 8px 34px;
  border-bottom: 0.5px solid color-mix(in srgb, var(--dsw-alias-label-tertiary, #98a2b3) 10%, transparent);
}
.SessionRecap_boardRow:last-child { border-bottom: none; }
.SessionRecap_boardRowTitle {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
}
.SessionRecap_boardWhere {
  flex: 0 1 auto;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 11px;
}
.SessionRecap_boardState {
  flex: 0 0 auto;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
}
.SessionRecap_boardState[data-mode="open"] {
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  background: color-mix(in srgb, currentColor 7%, transparent);
}
.SessionRecap_boardState[data-mode="folded"] {
  color: var(--dsw-alias-label-secondary, currentColor);
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.SessionRecap_boardState[data-mode="muted"] {
  color: var(--dsw-alias-state-warn-label, #dd8629);
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, #667085) 12%, transparent);
}
.SessionRecap_boardRestore {
  flex: 0 0 auto;
  height: 22px;
  padding: 0 9px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.SessionRecap_boardRestore:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.SessionRecap_boardRestore:disabled { opacity: 0.45; cursor: default; }
.SessionRecap_boardUndo {
  flex: 0 0 auto;
  height: 22px;
  padding: 0 9px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.SessionRecap_boardUndo:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.SessionRecap_boardUndo:disabled { opacity: 0.45; cursor: default; }
.SessionRecap_boardNoAction { flex: 0 0 auto; width: 44px; }
.SessionRecap_boardArchiveHead {
  border-top: none;
}
.SessionRecap_boardEmpty {
  padding: 16px 11px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
}
.SessionRecap_boardEmptyUndo { margin-top: 3px; font-size: 11px; }
.SessionRecap_boardFoot {
  margin-top: 8px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 11px;
}
.SessionRecap_boardScrim {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: color-mix(in srgb, #000 38%, transparent);
}
.SessionRecap_boardDialog {
  box-sizing: border-box;
  width: min(400px, 100%);
  padding: 16px 18px 14px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  box-shadow: var(--dsw-elevation-prominent, 0 18px 48px rgba(0, 0, 0, 0.28));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 1.5;
}
.SessionRecap_boardDialog[data-warn="true"] {
  border-color: var(--dsw-alias-state-warning-primary, #f59e0b);
}
.SessionRecap_boardDialogTitle { font-size: 14px; font-weight: 600; }
.SessionRecap_boardDialogBody { margin-top: 8px; }
.SessionRecap_boardDialogWarn {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 14%, transparent);
  color: var(--dsw-alias-state-warning-primary, #f59e0b);
  font-size: 12px;
  line-height: 18px;
}
.SessionRecap_boardDialogNote {
  margin-top: 8px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
}
.SessionRecap_boardDialogActions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
.SessionRecap_boardDialogBtn {
  height: 28px;
  padding: 0 13px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.SessionRecap_boardDialogGo {
  border-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
  color: #fff;
}
.SessionRecap_boardDialogGo[data-warn="true"] {
  border-color: var(--dsw-alias-state-warning-primary, #f59e0b);
  background: var(--dsw-alias-state-warning-primary, #f59e0b);
  color: #1a1203;
}
.SessionRecap_boardLoading {
  padding: 12px 0;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
}
.SessionRecap_outlineBtn,
.SessionRecap_updateBtn {
  flex: 0 0 auto;
  margin: 0;
  padding: 0 6px;
  height: 20px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
}
.SessionRecap_outlineBtn:hover,
.SessionRecap_updateBtn:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
  color: var(--dsw-alias-label-secondary, currentColor);
}
/* The two read/write entry points do not move when recap display changes. */
.SessionRecap_outlineBtn.SessionRecap_outlinePill {
  height: 22px; padding: 0 9px; border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent)); border-radius: 999px;
  background-color: var(--dsw-alias-bg-layer-2, Canvas);
  background-image: linear-gradient(color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 3%, transparent), color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 3%, transparent));
  color: var(--dsw-alias-state-business-primary, #4d6bfe); line-height: 20px;
}
.SessionRecap_outlineBtn.SessionRecap_outlinePill:hover { background-color: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent)); color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.SessionRecap_outlineActions { flex: 0 0 auto; margin-left: auto; display: flex; align-items: flex-start; gap: 8px; }
.SessionRecap_outlineMemo { display: flex; gap: 8px; min-width: 0; padding: 5px 0 2px; font-size: 13px; line-height: 20px; }
.SessionRecap_outlineMemoLabel { flex: 0 0 auto; font-size: 12px; }
.SessionRecap_outlineMemoText { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary, currentColor); }
.SessionRecap_scrim {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: color-mix(in srgb, #000 38%, transparent);
}
/* Positioned by the geometry in JS: dragging and resizing move this box, and
   its height is fixed so opening a row never pushes the header upward. */
.SessionRecap_modal {
  position: absolute;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-2, Canvas);
  box-shadow: var(--dsw-elevation-prominent, 0 18px 48px rgba(0, 0, 0, 0.28));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
}
/* Maximized: the viewport minus the same 24px margin the default uses. */
.SessionRecap_modal[data-expanded="true"] {
  left: 24px;
  top: 24px;
  right: 24px;
  bottom: 24px;
  width: auto;
  height: auto;
}
.SessionRecap_modalHead {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  cursor: move;
  user-select: none;
}
.SessionRecap_modalHead button { cursor: pointer; }
.SessionRecap_outlineHeaderActions { margin-inline-start: auto; display: flex; align-items: center; gap: 8px; }
.SessionRecap_outlineMore { position: relative; }
.SessionRecap_outlineMoreList { position: absolute; inset-inline-end: 0; top: calc(100% + 5px); z-index: 2; min-width: 150px; padding: 4px; border: 1px solid var(--dsw-alias-border-l2, GrayText); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, Canvas); color: var(--dsw-alias-label-primary, CanvasText); cursor: default; }
.SessionRecap_outlineMoreList .SessionRecap_outlineBtn { display: block; width: 100%; text-align: start; white-space: nowrap; }
.SessionRecap_outlineMoreList .SessionRecap_outlineBtn:disabled { opacity: .55; cursor: default; }
.SessionRecap_outlineHeaderActions .SessionRecap_findOther { color: var(--dsw-alias-state-business-primary, LinkText); }
.SessionRecap_modalTitle { font-size: 14px; font-weight: 600; }
.SessionRecap_modalCount { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); font-size: 12px; }
.SessionRecap_modalTools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 10px 16px 4px;
}
.SessionRecap_toolLabel { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); font-size: 12px; }
.SessionRecap_planScope { display: flex; align-items: center; gap: 10px; }
.SessionRecap_modalClose {
  margin-left: auto;
  padding: 0 4px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font: inherit;
  line-height: 20px;
  cursor: pointer;
}
.SessionRecap_modalClose:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
  color: var(--dsw-alias-label-secondary, currentColor);
}
.SessionRecap_outlineList { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; padding: 2px 16px 12px; overflow-y: auto; scrollbar-gutter: stable; }
.SessionRecap_outlineEmpty {
  padding: 20px 0 8px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
}
.SessionRecap_outlineRow {
  display: flex;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent));
}
.SessionRecap_outlineRow:last-child { border-bottom: none; }
.SessionRecap_outlineTurn {
  flex: 0 0 22px;
  padding-top: 1px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.SessionRecap_outlineLines { display: flex; flex-direction: column; gap: 3px; flex: 1 1 auto; min-width: 0; }
.SessionRecap_outlineLine { display: flex; gap: 8px; min-width: 0; }
.SessionRecap_outlineTag {
  flex: 0 0 38px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
  line-height: 20px;
}
.SessionRecap_outlineText {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--dsw-alias-label-secondary, currentColor);
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.SessionRecap_outlineText[data-empty="true"] { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
/* Raw view: the row is a button that opens the full turn; no generate control. */
.SessionRecap_rawHead {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.SessionRecap_rawHead:hover .SessionRecap_outlineText { color: var(--dsw-alias-label-primary, inherit); }
.SessionRecap_rawChevron {
  flex: 0 0 10px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 10px;
  line-height: 20px;
  text-align: center;
}
.SessionRecap_rawLines { display: flex; flex-direction: column; gap: 3px; flex: 1 1 auto; min-width: 0; }
.SessionRecap_outlineRow[data-open="true"] { flex-wrap: wrap; }
/* A 「转到」 target: flash the row once, then fade back on its own. */
.SessionRecap_outlineRow[data-highlight="true"] {
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 14%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 28%, transparent);
  transition: background 180ms ease, box-shadow 180ms ease;
}
.SessionRecap_jumpBtn {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 0 8px;
  height: 20px;
  border: 0.5px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
}
.SessionRecap_jumpBtn:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
  color: var(--dsw-alias-label-secondary, currentColor);
}
/* Resize handles: the two bottom corners, visibly and by cursor. */
.SessionRecap_grip {
  position: absolute;
  bottom: 0;
  width: 18px;
  height: 18px;
  z-index: 2;
  opacity: 0.55;
}
.SessionRecap_grip:hover { opacity: 1; }
.SessionRecap_grip[data-corner="se"] {
  right: 0;
  border-right: 2px solid var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 45%, transparent));
  border-bottom: 2px solid var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 45%, transparent));
  border-bottom-right-radius: 13px;
  cursor: nwse-resize;
}
.SessionRecap_grip[data-corner="sw"] {
  left: 0;
  border-left: 2px solid var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 45%, transparent));
  border-bottom: 2px solid var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 45%, transparent));
  border-bottom-left-radius: 13px;
  cursor: nesw-resize;
}
.SessionRecap_diagCompat { font-size: 12px; line-height: 20px; color: var(--dsw-alias-state-success-primary, #2e9e5b); }
.SessionRecap_diagCompat[data-bad="true"] { color: var(--dsw-alias-state-error-primary, #d9534f); }
.SessionRecap_rawFull {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: calc(100% - 48px);
  margin: 8px 0 2px 48px;
}
.SessionRecap_rawBlock { display: flex; gap: 8px; }
.SessionRecap_rawText {
  flex: 1 1 auto;
  min-width: 0;
  max-height: 240px;
  overflow-y: auto;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-l1, color-mix(in srgb, currentColor 6%, transparent));
  color: var(--dsw-alias-label-secondary, currentColor);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.SessionRecap_rawText[data-empty="true"] { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); }
.SessionRecap_rawHint {
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 12px;
  line-height: 20px;
}
.SessionRecap_rawError { color: var(--dsw-alias-state-error-primary, #d9534f); font-size: 12px; line-height: 20px; }
/* The mode tag on a history row: which line style wrote it. */
.SessionRecap_modeTag {
  flex: 0 0 auto;
  align-self: center;
  padding: 0 5px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 999px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
}
.SessionRecap_empty { align-items: center; }
.SessionRecap_notice { color: var(--dsw-alias-state-error-primary, #d9534f); font-size: 12px; }
.SessionRecap_genBtn {
  flex: 0 0 auto;
  height: 22px;
  padding: 0 10px;
  border: none;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
  color: #fff;
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
}
.SessionRecap_genBtn:disabled { opacity: 0.6; cursor: default; }
.SessionRecap_updateBtn { color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.SessionRecap_tabs { display: flex; gap: 4px; }
.SessionRecap_tab {
  padding: 2px 8px;
  border: 0.5px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.SessionRecap_tab[data-active="true"] {
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  background: var(--dsw-alias-bg-l3, color-mix(in srgb, currentColor 10%, transparent));
  color: var(--dsw-alias-label-primary, inherit);
}
.SessionRecap_smallBtn {
  flex: 0 0 auto;
  height: 20px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.SessionRecap_smallBtn:disabled { opacity: 0.5; cursor: default; }
.SessionRecap_plan {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 16px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  background: var(--dsw-alias-bg-l1, transparent);
}
.SessionRecap_planHead { font-size: 13px; font-weight: 600; }
.SessionRecap_planSummary { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); font-size: 12px; line-height: 18px; }
.SessionRecap_planSlider { display: flex; align-items: center; gap: 10px; }
.SessionRecap_planLabel {
  min-width: 88px;
  color: var(--dsw-alias-label-secondary, currentColor);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.SessionRecap_planRow { color: var(--dsw-alias-label-secondary, currentColor); font-size: 12px; line-height: 18px; }
.SessionRecap_planModels { display: flex; flex-wrap: wrap; gap: 2px 12px; }
.SessionRecap_planModel { color: var(--dsw-alias-label-secondary, currentColor); font-size: 12px; line-height: 18px; }
.SessionRecap_planModel[data-cooling="true"] { color: var(--dsw-alias-state-warn-primary, #b8860b); }
.SessionRecap_planError { color: var(--dsw-alias-state-error-primary, #d9534f); font-size: 12px; line-height: 18px; }
.SessionRecap_planErrorPad { padding: 6px 16px 0; }
.SessionRecap_planHint { color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)); font-size: 12px; line-height: 18px; }
.SessionRecap_planActions { display: flex; align-items: center; gap: 8px; padding-top: 2px; }
`;

		/** Add the stylesheet once per page, whatever the mount order. */
		function installStyles() {
			if (typeof document === 'undefined') return () => {};
			const tag = 'sessionRecap/styles';
			if (document.querySelector(`style[data-plugin-css="${tag}"]`) !== null) return () => {};
			const style = document.createElement('style');
			style.dataset.plugin = 'dsh-sticky-recap';
			style.dataset.pluginCss = tag;
			style.textContent = CSS;
			document.head.append(style);
			return () => {
				style.remove();
			};
		}

		/** Lines already fetched, keyed `sessionId`, so a remount costs nothing. */
		const known = new Map();

		/**
		 * Client-side contract observation for the diagnostics panel. The dock
		 * card cannot see whether its own slot registered (a missing slot means
		 * no card at all), but it can see whether `turnOutline` still answers:
		 * the host says the conversation has turns while the projection is empty.
		 */
		const clientCompat = { turnOutline: null };

		/** One JSON POST; `{ ok, data }` even for an error response. */
		function postJson(path, body) {
			return fetch(path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			}).then((response) => response.json().then((data) => ({ ok: response.ok, data })));
		}

		/** One resume line, refetched for every finished turn. */
		function ResumeCard(props) {
			const sessionId = props.sessionId;
			const t = typeof props.t === 'function' ? props.t : (key) => FALLBACK[key] ?? key;

			// `useSession` is a standard session-slot prop. Two reads: whether a
			// turn is running (so the card can say "answering"), and whether the
			// conversation is still blank — the switch has to exist before the
			// first message, because that is when the user decides.
			const useSession = props.useSession;
			const running = typeof useSession === 'function' ? useSession((state) => state?.running === true) : false;
			const blank = typeof useSession === 'function' ? useSession((state) => state?.blank === true) : false;
			const wasRunning = React.useRef(running);

			const [text, setText] = React.useState(sessionId === undefined ? null : (known.get(sessionId) ?? null));
			const [lineStyle, setLineStyle] = React.useState(LINE_STYLE);
			const [meta, setMeta] = React.useState(null);
			// 'open' | 'folded' | 'muted'. The host is the source of truth; the
			// switch updates this first so the pill flips without waiting for a read.
			const [mode, setMode] = React.useState('open');
			// True from "the turn just finished" until the first read after it:
			// the card says it is writing the note instead of showing the old one.
			const [settling, setSettling] = React.useState(false);
			const [busy, setBusy] = React.useState(false);
			const [notice, setNotice] = React.useState('');
			const [menuOpen, setMenuOpen] = React.useState(false);
			const [menuPos, setMenuPos] = React.useState(null);
			// Bumped to restart the read loop at once (turn end, reopening).
			const [reload, setReload] = React.useState(0);
			const pendingToggle = React.useRef(false);
			const menuBox = React.useRef(null);
			const menuAnchor = React.useRef(null);
			// The whole-log outline comes from DSH's own `turnOutline` projection:
			// every turn of the session with bounded prompt/response previews, no
			// fetch and no model call. A deployment without that projection simply
			// shows no button.
			const useProjection = typeof props.useProjection === 'function' ? props.useProjection : () => undefined;
			const outlineValue = useProjection('turnOutline');
			const turns = Array.isArray(outlineValue)
				? outlineValue.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.turn === 'number')
				: [];
			const [outlineOpen, setOutlineOpen] = React.useState(props.outlineOpen === true);
			// A subagent conversation has no composer above which to show a note;
			// the host answers `subagent:true` and the card stops existing (and
			// stops polling) instead of pretending there is nothing to write.
			const [subagent, setSubagent] = React.useState(false);
            const [memoData, setMemoData] = React.useState({ sessionId, memos: [], memoFolded: false, loaded: false });
            const [memoOpenState, setMemoOpenState] = React.useState(null);
            // Scope before painting, not in an after-paint effect: another
            // session's open editor must never flash in a newly selected chat.
            const memoOpen = memoOpenState?.sessionId === sessionId ? memoOpenState : null;
            const setMemoOpen = (value) => setMemoOpenState(value ? { ...value, sessionId } : null);
            const dockBox = React.useRef(null);
            const memoRequest = React.useRef(0);
            const memoPending = React.useRef(null);
            const activeSession = React.useRef(sessionId);
            activeSession.current = sessionId;
            const titleProjection = useProjection('title');
            const sessionTitle = typeof titleProjection === 'string' ? titleProjection : '';
            React.useEffect(() => {
                const receive = () => {
                    const request = consumeMemoJump(sessionId);
                    if (request) setOutlineOpen({ view: 'notes', turn: request.turn, at: request.token });
                };
                const unsubscribe = subscribeMemoJump(receive);
                receive();
                return unsubscribe;
            }, [sessionId]);

            // A separate read keeps handwritten notes available even when the
            // recap is muted/disabled. Neither route here generates anything.
            React.useEffect(() => {
                if (sessionId === undefined || subagent) return undefined;
                let live = true;
                const requestId = ++memoRequest.current;
                const controller = new AbortController();
                fetch(`${MEMO_PATH}?sessionId=${encodeURIComponent(sessionId)}&turns=1`, { signal: controller.signal })
                    .then((response) => response.ok ? response.json() : null)
                    .then((data) => {
                        if (!live || requestId !== memoRequest.current || memoPending.current !== null || data === null) return;
                        if (data.subagent === true) { setSubagent(true); return; }
                        setMemoData({ ...data, sessionId });
                        if (data.style) setLineStyle((previous) => ({ ...previous, ...data.style }));
                    }).catch(() => {});
                return () => { live = false; controller.abort(); };
            }, [sessionId, running, reload, subagent]);
            React.useEffect(() => {
                setMemoData({ sessionId, memos: [], memoFolded: false, loaded: false });
                const retained = [...memoDraftsFor(sessionId).values()].find((draft) => draft.error || draft.pending || (draft.dirty() && (draft.text.trim() || draft.id)));
                setMemoOpen(retained ? { kind: 'inline', id: retained.id, draftKey: retained.key } : null);
                memoPending.current = null;
                return () => { void flushMemoDrafts(sessionId); };
            }, [sessionId]);

            // Retain the dock's original hook slot. The outline now owns Escape
            // so closing it flushes only its editor, not the draft being checked.
            React.useEffect(() => undefined, [outlineOpen]);

			// Switching conversation: forget the old line at once and start over.
			React.useEffect(() => {
				setText(sessionId === undefined ? null : (known.get(sessionId) ?? null));
				setMeta(null);
				setMode('open');
				setSettling(false);
				setNotice('');
				setMenuOpen(false);
				setSubagent(false);
                pendingToggle.current = false;
			}, [sessionId]);

			// A finished turn: show "writing" and look again right away, so the
			// new line lands in about a second instead of the next 5-second tick.
			React.useEffect(() => {
				if (wasRunning.current && !running) {
					setSettling(true);
					setReload((value) => value + 1);
				}
				if (running) setSettling(false);
				wasRunning.current = running;
			}, [running]);

			// The × menu closes on any click outside it, and on Escape.
			React.useEffect(() => {
				if (!menuOpen) return undefined;
				const onDown = (event) => {
					if (menuBox.current?.contains?.(event.target) === true) return;
					if (menuAnchor.current?.contains?.(event.target) === true) return;
					setMenuOpen(false);
				};
				const onKey = (event) => {
					if (event.key === 'Escape') setMenuOpen(false);
				};
				document.addEventListener('mousedown', onDown, true);
				document.addEventListener('keydown', onKey);
				return () => {
					document.removeEventListener('mousedown', onDown, true);
					document.removeEventListener('keydown', onKey);
				};
			}, [menuOpen]);

			// Poll only while the card is on screen. A folded or muted conversation
			// costs nothing to display, so it costs no requests either.
			React.useEffect(() => {
				if (sessionId === undefined) return undefined;
				if (mode !== 'open') return undefined;
				// The host said this is a subagent: no card, no further reads.
				if (subagent) return undefined;
				let live = true;
				let timer;
				let fastTries = 0;
				const controller = new AbortController();
				const schedule = (delay) => {
					timer = window.setTimeout(tick, delay);
				};
				// Fast until the host has loaded the conversation, and about once a
				// second while a note is actually being written; quiet otherwise.
				const nextDelay = (kind) => {
					if (kind === 'generating') return 1000;
					if (kind === 'loading') {
						fastTries += 1;
						if (fastTries > 5) return 5000;
						return Math.min(250 * 2 ** (fastTries - 1), 2500);
					}
					fastTries = 0;
					return 5000;
				};
				const apply = (data) => {
					if (data.style !== undefined && data.style !== null) {
						const next = {
							opacity: typeof data.style.opacity === 'number' ? data.style.opacity : 1,
							fontSize: LINE_FONT_PX[data.style.fontSize] === undefined ? 'normal' : data.style.fontSize,
							showLabel: data.style.showLabel !== false,
                            showMemoLabel: data.style.showMemoLabel !== false,
						};
						setLineStyle((previous) => (
							previous.opacity === next.opacity
							&& previous.fontSize === next.fontSize
							&& previous.showLabel === next.showLabel
                            && previous.showMemoLabel === next.showMemoLabel
								? previous
								: next
						));
					}
					// Turning the card off hides the line at once, rather than
					// leaving the last one on screen until the next turn.
					if (data.subagent === true) {
						setSubagent(true);
						setText(null);
						setMeta({ sessionId, subagent: true });
						setSettling(false);
						return;
					}
					if (data.disabled === true) {
						setText(null);
						setMeta({ sessionId, disabled: true });
						setSettling(false);
						return;
					}
					setMeta({
						sessionId,
						missing: data.missing === true,
						stale: data.stale === true,
						generating: data.generating === true,
						hostRunning: data.running === true,
						loaded: data.loaded !== false,
						turnCount: Number(data.turnCount) || 0,
					});
					setSettling(false);
					if (!pendingToggle.current && (data.mode === 'open' || data.mode === 'folded' || data.mode === 'muted')) {
						setMode((current) => (current === data.mode ? current : data.mode));
					}
					if (typeof data.text === 'string' && data.text !== '') {
						known.set(sessionId, data.text);
						if (known.size > 200) known.clear();
						setText((previous) => (previous === data.text ? previous : data.text));
					} else if (data.missing === true) {
						setText(null);
					}
				};
				const tick = () => {
					if (!live) return;
					// A hidden tab pays nothing until it is looked at again.
					if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
						schedule(5000);
						return;
					}
					fetch(`/api/sticky-recap?sessionId=${encodeURIComponent(sessionId)}`, {
						signal: controller.signal,
						headers: { accept: 'application/json' },
					})
						.then((response) => (response.ok ? response.json() : null))
						.then((data) => {
							if (!live) return;
							if (data === null) {
								schedule(nextDelay('loading'));
								return;
							}
							apply(data);
							schedule(nextDelay(data.generating === true ? 'generating' : data.loaded === false ? 'loading' : 'idle'));
						})
						.catch(() => {
							if (live) schedule(nextDelay('loading'));
						});
				};
				tick();
				return () => {
					live = false;
					window.clearTimeout(timer);
					controller.abort();
				};
			}, [sessionId, mode, reload, subagent]);

			// The projection is a plugin-facing contract too. The host says how
			// many turns the conversation has; if `turnOutline` stays empty, the
			// outline cannot work and diagnostics should say so.
			React.useEffect(() => {
				if (turns.length > 0) clientCompat.turnOutline = true;
				else if (meta !== null && meta.loaded === true && meta.turnCount > 0) clientCompat.turnOutline = false;
			}, [turns.length, meta]);

			if (sessionId === undefined) return null;
			// Wait for the first read, and never paint one conversation's line on
			// another: an unsent card must not flash "no note yet" on the next one.
			if (meta === null || meta.sessionId !== sessionId) return null;
			// Subagents have nowhere to show a note; the host already refuses to
			// write one, and the browser draws nothing at all.
			if (subagent || meta.subagent === true) return null;

			/** The explicit button: one call for the newest turn, or an update. */
			const generateNow = () => {
				if (busy) return;
				setBusy(true);
				setNotice('');
				postJson(GENERATE_PATH, { sessionId })
					.then(({ ok, data }) => {
						if (!ok || typeof data?.text !== 'string' || data.text === '') {
							setNotice(t('recap.failed'));
							return;
						}
						known.set(sessionId, data.text);
						setText(data.text);
						setSettling(false);
						setMeta((previous) => ({ ...(previous ?? {}), missing: false, stale: false, generating: false }));
					})
					.catch(() => setNotice(t('recap.failed')))
					.finally(() => setBusy(false));
			};

			const hasLine = typeof text === 'string' && text !== '';
			const runningNow = running === true || meta.hostRunning === true;
			const writing = !runningNow && (settling === true || meta.generating === true);
			// A conversation with nothing in it yet: the session itself is still
			// blank (the reliable signal), or both the host and the projection say
			// there is no turn. The switch appears here too.
            const memoReady = memoData.sessionId === sessionId && memoData.loaded === true;
			const blankNow = !runningNow && turns.length === 0
                && (blank === true || (memoReady && memoData.hasMessages !== true && meta.loaded === true && meta.turnCount === 0));

			/**
			 * The per-conversation switch. It writes the state to the host and
			 * flips the pill at once; opening a conversation again is a read, so
			 * it never buys the newest turn's line on its own.
			 */
			const chooseMode = (next) => {
				setMenuOpen(false);
				if (sessionId === undefined || next === mode) return;
				setNotice('');
				const previous = mode;
				// Reopening reads first: the line kept from before must not be
				// painted as this conversation's current state while the host is
				// still being asked what it is. The card comes back from the read.
				if (next === 'open') {
                    // Clear only the generated line while re-reading. The fixed
                    // memo/outline entries must not disappear with this cache.
                    setMeta((previousMeta) => ({ ...(previousMeta ?? {}), sessionId, loaded: false, reopening: true }));
					setText(null);
				}
				setMode(next);
                const toggle = { sessionId };
				pendingToggle.current = toggle;
                const current = () => activeSession.current === sessionId && pendingToggle.current === toggle;
				postJson(PREFS_PATH, { sessionId, mode: next })
					.then(({ ok }) => {
						if (!ok && current()) {
							setMode(previous);
							setNotice(t('recap.toggleFailed'));
						}
					})
					.catch(() => {
                        if (!current()) return;
						setMode(previous);
						setNotice(t('recap.toggleFailed'));
					})
					.finally(() => {
						if (pendingToggle.current === toggle) pendingToggle.current = false;
					});
			};

			/** The one-line state pill folded/muted conversations collapse into. */
			const pill = (key, titleKey, on, onClick) => h('div', { className: 'SessionRecap_handle' },
				h('button', {
					type: 'button',
					className: 'SessionRecap_handleBtn',
					title: t(titleKey),
					'aria-label': t(titleKey),
					'data-on': on ? 'true' : 'false',
					onClick,
				},
					h('span', { className: 'SessionRecap_dot' }),
					t(key),
				),
			);

			/** Open the stop-writing action above the more-options button. */
			const openMenu = (event) => {
				event.stopPropagation();
				if (menuOpen) {
					setMenuOpen(false);
					return;
				}
				const rect = event.currentTarget.getBoundingClientRect();
				const width = 232;
				const left = Math.max(8, Math.min(rect.right - width, (window.innerWidth || 1024) - width - 8));
				const top = Math.max(8, rect.top - 64);
				setMenuPos({ left, top });
				setMenuOpen(true);
			};

			const menu = menuOpen && menuPos !== null
				? h('div', {
					className: 'SessionRecap_menu',
					role: 'menu',
					ref: menuBox,
					style: { left: `${menuPos.left}px`, top: `${menuPos.top}px` },
				},
					h('button', {
						type: 'button',
						className: 'SessionRecap_menuItem',
						role: 'menuitem',
						onClick: () => chooseMode('muted'),
					},
						h('span', null, t('recap.mute')),
						h('span', { className: 'SessionRecap_menuSub' }, t('recap.mute.hint'))),
				)
				: null;
			const menuLayer = menu === null ? null : (ReactDOM === null ? menu : ReactDOM.createPortal(menu, document.body));


			/** The outline entry, present whenever the conversation has a turn. */
			const outlineButton = () => (!blankNow ? h('button', {
				type: 'button',
				className: 'SessionRecap_outlineBtn SessionRecap_handleBtn SessionRecap_outlinePill',
				title: t('recap.outline.title'),
				'aria-label': t('recap.outline'),
				'aria-haspopup': 'dialog',
				onClick: () => setOutlineOpen(true),
			}, t('recap.outline')) : null);
			// The capsule folds/unfolds. More-options stops future generation;
            // it is deliberately not a second, ambiguous close affordance.
			const closeButton = () => h('button', {
				type: 'button',
				className: 'SessionRecap_close',
				'aria-label': t('recap.close'),
				title: t('recap.close'),
				'aria-haspopup': 'menu',
				'aria-expanded': menuOpen ? 'true' : 'false',
				ref: menuAnchor,
				onClick: openMenu,
			}, '⋯');
            const memoItems = memoData.sessionId === sessionId && Array.isArray(memoData.memos) ? memoData.memos : [];
            const memoFolded = !memoReady || blankNow || memoData.memoFolded === true;
            const recapVisible = !blankNow && mode === 'open' && meta.disabled !== true;
            const latestMemo = memoItems.at(-1);
            const memoTurns = memoTurnOptions(memoData.sessionId === sessionId ? memoData.turns : [], turns);
            const hasMemoRow = memoReady && !memoFolded;
            const mutateMemo = (action, id, value, turn) => {
                const prior = memoWriteQueues.get(sessionId) ?? Promise.resolve();
                const operation = prior.catch(() => {}).then(async () => {
                    const current = activeSession.current === sessionId;
                    const requestId = current ? ++memoRequest.current : null;
                    const token = { sessionId, requestId };
                    if (current) memoPending.current = token;
                    try {
                        const { ok, data } = await postJson(MEMO_PATH, { sessionId, action, ...(id ? { id } : {}),
                            ...(value === undefined ? {} : { text: value }), ...(turn === undefined ? {} : { turn }) });
                        if (!ok) throw new Error(t('memo.failed'));
                        if (action === 'delete') forgetMemoDraft(sessionId, id);
                        if (activeSession.current === sessionId) {
                            if (requestId === memoRequest.current) setMemoData((previous) => ({ ...previous, ...data, sessionId }));
                            setReload((number) => number + 1);
                        }
                        return data;
                    } finally {
                        if (activeSession.current === sessionId && memoPending.current === token) memoPending.current = null;
                    }
                });
                memoWriteQueues.set(sessionId, operation);
                void operation.finally(() => { if (memoWriteQueues.get(sessionId) === operation) memoWriteQueues.delete(sessionId); }).catch(() => {});
                return operation;
            };
            const getDraft = (key, initial, fixedTurn) => memoDraft(sessionId, key,
                initial ?? { text: '', turn: fixedTurn ?? memoTurns.at(-1)?.turn,
                    followLatest: fixedTurn === undefined, requireTurn: true },
                (value, turn, id) => mutateMemo('save', id, value, turn));
            const openMemo = async (kind, id) => {
                if (!await flushMemoDrafts(sessionId) || activeSession.current !== sessionId) return;
                setMemoOpen({ kind, id });
            };
            const viewMemoTurn = (turn) => {
                // Viewing is not selecting or submitting. Keep the same editor
                // mounted beneath the portal, including its unsaved draft.
                setOutlineOpen({ view: 'raw', turn, at: Date.now() });
            };
            const closeOutline = () => { if (activeSession.current === sessionId) setOutlineOpen(false); };
            const foldMemo = async (folded) => {
                if (!await flushMemoDrafts(sessionId) || activeSession.current !== sessionId) return;
                const requestId = ++memoRequest.current;
                try {
                    const { ok, data } = await postJson(PREFS_PATH, { sessionId, memoFolded: folded });
                    if (activeSession.current !== sessionId) return;
                    if (!ok) { setNotice(t('memo.failed')); return; }
                    if (requestId === memoRequest.current) {
                        setMemoData((previous) => ({ ...previous, memoFolded: data.memoFolded ?? folded }));
                        setMemoOpen(!folded && blankNow ? { kind: 'inline' } : null);
                    }
                    setReload((value) => value + 1);
                } catch { if (activeSession.current === sessionId) setNotice(t('memo.failed')); }
            };
            const memoPill = () => h('button', {
                type: 'button', className: 'SessionRecap_handleBtn SessionRecap_memoPill', 'data-on': memoItems.length > 0 || hasMemoRow ? 'true' : 'false',
                title: t(memoFolded ? 'memo.expand' : 'memo.fold'), 'aria-expanded': !memoFolded,
                disabled: !memoReady,
                onClick: () => foldMemo(!memoFolded),
            }, h('span', { className: 'SessionRecap_dot' }), t('memo.name'));
            const retainedMain = memoDraftsFor(sessionId).get(memoOpen?.draftKey ?? 'dock:new');
            const mainEditing = memoOpen?.kind === 'inline' || memoItems.length === 0
                || Boolean(retainedMain && (retainedMain.pending || retainedMain.error || retainedMain.dirty()));
            const mainItem = memoOpen?.id ? memoItems.find((item) => item.id === memoOpen.id) : undefined;
            const mainDraft = hasMemoRow && mainEditing ? getDraft(memoOpen?.draftKey ?? (mainItem ? `memo:${mainItem.id}` : 'dock:new'), mainItem) : null;
            const memoRow = hasMemoRow ? h('div', { className: 'SessionRecap_memoRow', 'data-dsh-adapt': 'off' },
                lineStyle.showMemoLabel !== false ? h('span', { className: 'SessionRecap_label' }, t('memo.label')) : null,
                mainEditing ? h(MemoEditor, { key: mainDraft.key, t, sessionId, controller: mainDraft, turns: memoTurns,
                    autoFocus: memoOpen?.kind === 'inline', onViewTurn: viewMemoTurn })
                    : h('button', { type: 'button', className: 'SessionRecap_memoLatest', title: latestMemo?.text,
                        onClick: () => openMemo('inline', latestMemo?.id) }, latestMemo?.text ?? ''),
                memoItems.length > 0 ? h('button', { type: 'button', className: 'SessionRecap_memoCount',
                    onClick: async () => {
                        if (!await flushMemoDrafts(sessionId) || activeSession.current !== sessionId) return;
                        if (memoOpen?.kind === 'panel') setMemoOpen(null);
                        else setMemoOpen({ kind: 'panel' });
                    },
                    'aria-label': t(memoOpen?.kind === 'panel' ? 'memo.close' : 'memo.expand'), 'aria-expanded': memoOpen?.kind === 'panel',
                }, t('memo.list'), memoOpen?.kind === 'panel' ? ' ▴' : ' ▾') : null,
                h('button', { type: 'button', className: 'SessionRecap_close SessionRecap_memoFold',
                    title: t('memo.fold'), 'aria-label': t('memo.fold'), onClick: () => foldMemo(true) }, '×')) : null;
            const withOutline = (card) => h('div', { className: 'SessionRecap_dock', ref: dockBox },
                h('div', { className: 'SessionRecap_pills' },
                    blankNow
                        ? pill('recap.name', mode === 'muted' ? 'recap.blank.muted' : 'recap.blank.enabled', mode !== 'muted',
                            () => chooseMode(mode === 'muted' ? 'open' : 'muted'))
                        : pill('recap.name', mode === 'open' ? 'recap.open.title' : mode === 'folded' ? 'recap.folded.title' : 'recap.muted.title', mode !== 'muted',
                            () => chooseMode(mode === 'open' ? 'folded' : 'open')),
                    !blankNow ? memoPill() : null, outlineButton()),
                (recapVisible && card !== null) || hasMemoRow ? h('div', { className: 'SessionRecap_band',
                    style: { fontSize: `${LINE_FONT_PX[lineStyle.fontSize] ?? 13}px`, '--SessionRecap_alpha': String(lineStyle.opacity) } },
                    recapVisible ? card : null, memoRow) : null,
                notice !== '' && !recapVisible ? h('div', { className: 'SessionRecap_notice', role: 'alert' }, notice) : null,
                outlineOpen ? h(OutlinePanel, { key: sessionId, t, sessionId, turns: memoTurnOptions(memoData.turns, turns).map((row) => ({ ...row, ...turns.find((entry) => entry.turn === row.turn) })),
                    memos: memoItems, showMemoLabel: lineStyle.showMemoLabel, sessionTitle,
                    isActive: () => activeSession.current === sessionId, initialView: outlineOpen.view ?? props.initialView,
                    jumpRequest: typeof outlineOpen === 'object' ? outlineOpen : null,
                    getDraft, onMutate: mutateMemo, onClose: closeOutline }) : null,
                !blankNow && memoReady && memoOpen?.kind === 'panel' ? h(MemoPanel, { key: sessionId, t, sessionId, items: memoItems, editId: memoOpen.id,
                    turns: memoTurns, getDraft, sessionTitle, isActive: () => activeSession.current === sessionId,
                    outlineActive: Boolean(outlineOpen), onViewTurn: viewMemoTurn, onMutate: mutateMemo, onClose: () => setMemoOpen(null) }) : null,
                menuLayer);
            // Blank means no sent message, not no completed model-written recap.
            if (!recapVisible || meta.reopening === true) return withOutline(null);

			/**
			 * A one-line status card: no note text, just what the plugin is doing
			 * (or waiting for), plus an optional one-call action. Keeping statuses
			 * apart from the note is what stops a stale sentence from reading like
			 * the current state.
			 */
			const statusCard = (key, action) => h('div', {
				className: 'SessionRecap_card SessionRecap_empty',
				role: 'note',
				title: t(key),
			},
				h('span', { className: 'SessionRecap_body' },
					h('span', { className: 'SessionRecap_label' }, t(key)),
					notice === '' ? null : h('span', { className: 'SessionRecap_notice' }, notice),
				),
				action,
				closeButton(),
			);

			// A turn is being answered: show that, not the previous turn's note.
			if (runningNow) return withOutline(statusCard('recap.answering', null));
			// The turn just ended and the note is being written: show that too.
			if (writing) return withOutline(statusCard('recap.writing', null));

			if (hasLine) {
				// The sentence is from an older turn: say so instead of presenting
				// it as where things stand. Updating buys one call for the newest turn.
				if (meta.stale === true) {
					return withOutline(statusCard('recap.stale', h('button', {
						type: 'button',
						className: 'SessionRecap_updateBtn',
						title: t('recap.update'),
						'aria-label': t('recap.update'),
						onClick: generateNow,
						disabled: busy,
					}, busy ? t('recap.generating') : t('recap.update'))));
				}
				return withOutline(h('div', {
					className: 'SessionRecap_card',
					role: 'note',
					title: t('recap.title'),
					style: {
						fontSize: `${LINE_FONT_PX[lineStyle.fontSize] ?? 13}px`,
						'--SessionRecap_alpha': String(lineStyle.opacity),
					},
				},
					h('span', { className: 'SessionRecap_body' },
						lineStyle.showLabel ? h('span', { className: 'SessionRecap_label' }, t('recap.label')) : null,
						h('span', { className: 'SessionRecap_text', title: text }, text),
						notice === '' ? null : h('span', { className: 'SessionRecap_notice' }, notice),
					),
					closeButton(),
				));
			}

			// No note and nothing in flight: an old conversation opened later, or
			// a generation that failed. The one-call repair stays here because it
			// is the shortest path to the newest turn's note.
			if (meta.turnCount > 0 || turns.length > 0) {
				return withOutline(statusCard('recap.empty', h('button', {
					type: 'button',
					className: 'SessionRecap_genBtn',
					disabled: busy,
					title: t('recap.generate.hint'),
					onClick: generateNow,
				}, busy ? t('recap.generating') : t('recap.generate'))));
			}
			return null;
		}

        // Drafts live outside transient panels. Closing, viewing a turn, or switching
        // sessions never discards an unsuccessful write. No session events/context.
        const memoDraftSessions = new Map();
        const memoWriteQueues = new Map();
        const memoDraftsFor = (sessionId) => {
            if (!memoDraftSessions.has(sessionId)) memoDraftSessions.set(sessionId, new Map());
            return memoDraftSessions.get(sessionId);
        };
        function memoDraft(sessionId, key, initial, onSave) {
            const drafts = memoDraftsFor(sessionId);
            let draft = drafts.get(key);
            if (!draft && initial?.id) draft = [...drafts.values()].find((item) => item.id === initial.id);
            if (draft) drafts.set(key, draft);
            if (!draft) {
                draft = {
                    key, id: initial?.id, text: initial?.text ?? '', turn: initial?.turn,
                    savedText: initial?.text ?? '', savedTurn: initial?.turn,
                    followLatest: initial?.followLatest ?? (!initial?.id && !initial?.text),
                    latestTurn: initial?.turn, requireTurn: initial?.requireTurn === true,
                    pending: null, composing: false, compositionWaiters: [], error: '', status: '', listeners: new Set(),
                    emit() { for (const listener of this.listeners) listener(); },
                    dirty() { return this.text !== this.savedText || this.turn !== this.savedTurn; },
                    change(value) {
                        if (this.followLatest && value.length > 0 && Number.isSafeInteger(this.latestTurn)) {
                            this.turn = this.latestTurn; this.followLatest = false;
                        }
                        this.text = value; this.error = ''; this.status = ''; this.emit();
                    },
                    choose(turn) { this.turn = turn; this.followLatest = false; this.error = ''; this.status = ''; this.emit(); },
                    endComposition() {
                        this.composing = false;
                        for (const resolve of this.compositionWaiters.splice(0)) resolve();
                    },
                    flush() {
                        if (this.deleted) return Promise.resolve(true);
                        if (this.pending) return this.pending;
                        const work = async () => {
                            if (this.composing) await new Promise((resolve) => this.compositionWaiters.push(resolve));
                            while (this.dirty()) {
                                if (!this.text.trim()) {
                                    // Clearing is not deletion. Keep the editor and require ×.
                                    if (this.id) { this.error = 'empty'; this.emit(); return false; }
                                    return true;
                                }
                                if (this.requireTurn && !Number.isSafeInteger(this.turn)) {
                                    this.error = 'noTurn'; this.emit(); return false;
                                }
                                const text = this.text;
                                const turn = this.turn;
                                this.error = ''; this.status = 'saving'; this.emit();
                                try {
                                    const data = await this.onSave(text, turn, this.id);
                                    if (!this.id) {
                                        const saved = (data?.memos ?? []).filter((item) => item?.text === text
                                            && (turn === undefined || item.turn === turn)).at(-1);
                                        if (!saved?.id) throw new Error('missing memo id');
                                        this.id = saved.id;
                                    }
                                    this.savedText = text; this.savedTurn = turn;
                                    this.status = 'saved';
                                } catch {
                                    this.error = 'failed'; this.status = ''; this.emit(); return false;
                                }
                            }
                            this.emit();
                            return true;
                        };
                        // Set the promise before work starts, including synchronous listeners.
                        this.pending = Promise.resolve().then(work).finally(() => { this.pending = null; this.emit(); });
                        return this.pending;
                    },
                };
                drafts.set(key, draft);
            }
            draft.onSave = onSave;
            // An untouched default follows the latest real turn. The first
            // keystroke (or explicit choice) locks it, never a later projection.
            if (draft.followLatest && !draft.id && Number.isSafeInteger(initial?.turn)) {
                draft.latestTurn = initial.turn;
                draft.turn = initial.turn;
                draft.savedTurn = initial.turn;
                if (draft.text.length > 0) draft.followLatest = false;
            }
            return draft;
        }
        async function flushMemoDrafts(sessionId) {
            for (const draft of memoDraftsFor(sessionId).values()) {
                if (!await draft.flush()) return false;
            }
            return true;
        }
        const forgetMemoDraft = (sessionId, id) => {
            for (const [key, draft] of memoDraftsFor(sessionId)) {
                if (draft.id === id) {
                    draft.deleted = true;
                    draft.text = ''; draft.savedText = ''; draft.error = ''; draft.status = '';
                    memoDraftsFor(sessionId).delete(key);
                }
            }
        };
        const memoTurnOptions = (hostTurns, projection) => {
            const all = new Map();
            for (const row of Array.isArray(projection) ? projection : []) {
                if (!Number.isSafeInteger(row?.turn)) continue;
                const user = typeof row.prompt === 'string' ? row.prompt.trim() : '';
                const assistant = typeof row.response === 'string' ? row.response.trim() : '';
                all.set(row.turn, { turn: row.turn, preview: (user.length < 24 && assistant ? `${user} · ${assistant}` : user).slice(0, 240) });
            }
            for (const row of Array.isArray(hostTurns) ? hostTurns : []) {
                if (Number.isSafeInteger(row?.turn)) all.set(row.turn, { ...all.get(row.turn), ...row,
                    preview: typeof row.preview === 'string' && row.preview.trim() ? row.preview.replace(/\s+/g, ' ').slice(0, 320) : (all.get(row.turn)?.preview ?? '') });
            }
            return [...all.values()].sort((a, b) => a.turn - b.turn);
        };

        /** Single-line start, three-line maximum, blur-save without a text cap. */
        function MemoEditor(props) {
            const { t } = props;
            const [, redraw] = React.useState(0);
            const [menu, setMenu] = React.useState(false);
            const input = React.useRef(null);
            const root = React.useRef(null);
            const menuBox = React.useRef(null);
            const local = React.useRef(null);
            if (!props.controller && !local.current) local.current = memoDraft(props.sessionId, props.draftKey ?? 'editor',
                { id: props.id, text: props.initialText, turn: props.initialTurn },
                (text, turn, id) => props.onSave(text, turn, id));
            const draft = props.controller ?? local.current;
            if (!props.controller) draft.onSave = (text, turn, id) => props.onSave(text, turn, id);
            const fit = (node) => {
                if (!node) return;
                node.style.height = 'auto';
                const line = Number.parseFloat(window.getComputedStyle(node).lineHeight) || 20;
                // scrollHeight excludes the two one-pixel borders.
                node.style.height = `${Math.min(node.scrollHeight + 2, line * 3 + 10)}px`;
            };
            React.useLayoutEffect(() => { fit(input.current); }, [draft.text]);
            React.useEffect(() => {
                const listener = () => redraw((n) => n + 1);
                draft.listeners.add(listener);
                const node = input.current;
                return () => {
                    draft.listeners.delete(listener);
                    if (draft.composing) {
                        if (typeof node?.value === 'string') draft.change(node.value);
                        draft.endComposition();
                    }
                };
            }, [draft]);
            const inside = (node) => root.current?.contains?.(node) || menuBox.current?.contains?.(node);
            React.useEffect(() => {
                if (!menu) return undefined;
                const outside = (event) => { if (!inside(event.target)) { setMenu(false); void draft.flush(); } };
                const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); setMenu(false); input.current?.focus?.(); } };
                document.addEventListener('pointerdown', outside, true);
                document.addEventListener('keydown', key);
                return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', key); };
            }, [menu, draft]);
            const blur = (event) => {
                if (inside(event.relatedTarget)) return;
                // Pointer events can have no relatedTarget (notably Safari). Let
                // the menu action complete before deciding whether focus left.
                Promise.resolve().then(() => {
                    if (inside(typeof document === 'undefined' ? null : document.activeElement)) return;
                    setMenu(false);
                    void draft.flush();
                });
            };
            const options = [...(props.turns ?? [])].sort((a, b) => b.turn - a.turn);
            const latestTurn = options[0]?.turn;
            if (draft.followLatest && !draft.id && Number.isSafeInteger(latestTurn)) {
                draft.latestTurn = latestTurn;
                draft.turn = latestTurn;
                draft.savedTurn = latestTurn;
                if (draft.text.length > 0) draft.followLatest = false;
            }
            const stopScroll = (event) => { event.currentTarget.style?.setProperty('--memo-duration', '0s'); event.currentTarget.style?.setProperty('--memo-travel', '0px'); };
            const startScroll = (event) => {
                const node = event.currentTarget;
                const distance = Math.max(0, (node.firstElementChild?.scrollWidth || 0) - node.clientWidth);
                node.style?.setProperty('--memo-travel', '-' + distance + 'px');
                node.style?.setProperty('--memo-duration', Math.max(1, distance / 30) + 's');
            };
            const preview = (row) => h('span', { className: 'SessionRecap_turnPreview',
                onMouseEnter: startScroll, onMouseLeave: stopScroll }, h('span', null, row.preview || '…'));
            return h('div', { className: 'SessionRecap_memoEditor', ref: root, onBlur: blur,
                'data-memo-draft': draft.key, 'data-saving': draft.status === 'saving' ? 'true' : undefined },
                h('div', { className: 'SessionRecap_memoEditLine' },
                    h('textarea', { ref: input, className: 'SessionRecap_memoInput', rows: 1, value: draft.text,
                        autoFocus: props.autoFocus !== false, placeholder: t('memo.placeholder'), 'aria-label': t('memo.label'),
                        onChange: (event) => { draft.change(event.target.value); fit(event.target); },
                        onBlur: blur,
                        onCompositionStart: () => { draft.composing = true; },
                        onCompositionEnd: (event) => { if (event.target?.value !== undefined) draft.change(event.target.value); draft.endComposition();
                            if (!root.current?.contains?.(document.activeElement)) void draft.flush(); },
                        onKeyDown: (event) => {
                            if (event.nativeEvent?.isComposing || event.isComposing || draft.composing) return;
                            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void draft.flush(); }
                        } }),
                    (props.fixedTurn === undefined || props.fixedTurn === null || props.fixedTurn === false) && options.length ? h('div', { className: 'SessionRecap_turnPicker' },
                        h('button', { type: 'button', className: 'SessionRecap_memoTurn SessionRecap_turnTrigger',
                            'aria-label': t('memo.chooseTurn'), 'aria-expanded': Boolean(menu),
                            onClick: (event) => {
                                if (menu) { setMenu(false); return; }
                                const rect = event.currentTarget.getBoundingClientRect?.() ?? { left: 20, top: 300, bottom: 324 };
                                const vw = window.innerWidth || 1000;
                                const vh = window.innerHeight || 800;
                                const width = Math.min(520, vw - 24);
                                const above = rect.top > Math.max(120, vh - rect.bottom);
                                const dockRect = root.current?.closest?.('.SessionRecap_dock')?.getBoundingClientRect?.();
                                const rightEdge = dockRect?.right ?? rect.right ?? (rect.left + width);
                                setMenu({ left: Math.max(12, Math.min(rightEdge - width, vw - width - 12)) + 'px',
                                    ...(above ? { bottom: Math.max(12, vh - rect.top + 6) + 'px' } : { top: Math.min(vh - 80, rect.bottom + 6) + 'px' }),
                                    maxHeight: Math.max(48, Math.min(300, above ? rect.top - 20 : vh - rect.bottom - 20)) + 'px' });
                            } }, draft.followLatest && !draft.id ? t('memo.latest') : t('memo.turn').replace('{n}', String(draft.turn ?? latestTurn)), ' ▾'),
                        menu ? (() => {
                            const list = h('div', { className: 'SessionRecap_turnMenu', ref: menuBox, role: 'group',
                                style: menu, 'aria-label': t('memo.chooseTurn'), onBlur: blur,
                                onKeyDown: (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMenu(false); input.current?.focus?.(); } } },
                                options.map((row) => h('div', { key: row.turn, className: 'SessionRecap_turnOption', 'data-selected': draft.turn === row.turn ? 'true' : undefined },
                                    h('button', { type: 'button', className: 'SessionRecap_turnSelect',
                                        onFocus: (event) => { const node = event.currentTarget.querySelector?.('.SessionRecap_turnPreview'); if (node) startScroll({ currentTarget: node }); },
                                        onBlur: (event) => { const node = event.currentTarget.querySelector?.('.SessionRecap_turnPreview'); if (node) stopScroll({ currentTarget: node }); },
                                        onClick: () => { draft.choose(row.turn); setMenu(false); input.current?.focus?.(); } },
                                        h('span', { className: 'SessionRecap_turnNumber' }, row.turn === latestTurn ? t('memo.latest') : t('memo.turn').replace('{n}', String(row.turn))), preview(row)),
                                    h('button', { type: 'button', className: 'SessionRecap_turnView',
                                        onMouseDown: (event) => event.preventDefault(),
                                        onClick: () => { setMenu(false); input.current?.focus?.(); props.onViewTurn?.(row.turn); } }, t('memo.viewRaw')))));
                            return ReactDOM?.createPortal && typeof document !== 'undefined' ? ReactDOM.createPortal(list, document.body) : list;
                        })() : null) : null),
                draft.error ? h('span', { className: 'SessionRecap_memoStatus SessionRecap_planError', role: 'alert' },
                    t(draft.error === 'empty' ? 'memo.emptyKeep' : draft.error === 'noTurn' ? 'memo.noTurn' : 'memo.failed')) : null);
        }

        // Fence user text verbatim; even a line of arbitrary backticks cannot
        // terminate the block. The separator newline is outside the source text.
        function memoExportBlock(text) {
            let longest = 0;
            for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
            const fence = '`'.repeat(Math.max(3, longest + 1));
            return `${fence}\n${text}\n${fence}`;
        }
        function memoExportMarkdown(t, sessionId, sessionTitle, memos) {
            const title = typeof sessionTitle === 'string' && sessionTitle !== ''
                ? sessionTitle : t('memo.export.unnamed').replace('{id}', sessionId);
            const sections = [`# ${t('memo.export.title')}`, `${t('memo.export.session')}:\n\n${memoExportBlock(title)}`,
                `${t('memo.export.id')}:\n\n${memoExportBlock(sessionId)}`];
            for (const item of memos) {
                // Refuse malformed rows rather than silently omitting a saved memo
                // or inventing its turn/time. Never export chat/recap API fields.
                if (typeof item?.id !== 'string' || !Number.isSafeInteger(item.turn) || typeof item.text !== 'string'
                    || typeof item.at !== 'number' || !Number.isFinite(item.at) || !Number.isFinite(new Date(item.at).getTime())) {
                    throw new Error('invalid saved memo');
                }
                sections.push(`## ${t('memo.turn').replace('{n}', String(item.turn))}\n\n`
                    + `${t('memo.export.time')}: ${new Date(item.at).toISOString()} (${item.at})\n\n${memoExportBlock(item.text)}`);
            }
            return sections.join('\n\n') + '\n';
        }
        function memoExportFilename(sessionId, sessionTitle) {
            const safe = (value, budget) => {
                const clean = String(value).replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '_');
                let name = ''; let bytes = 0;
                for (const char of clean) {
                    const size = new TextEncoder().encode(char).length;
                    if (bytes + size > budget) break;
                    name += char; bytes += size;
                }
                return name.replace(/[. ]+$/g, '') || 'session';
            };
            // Byte budgets keep even emoji-heavy names portable; the fixed prefix
            // also avoids Windows device-name stems (CON, etc.).
            return `memos-${safe(sessionTitle || sessionId, 100)}-${safe(sessionId, 80)}.md`;
        }
        function downloadMemoMarkdown(markdown, filename) {
            const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
            let anchor;
            let clicked = false;
            try {
                anchor = document.createElement('a');
                anchor.href = url; anchor.download = filename; anchor.hidden = true;
                document.body.appendChild(anchor);
                anchor.click(); clicked = true;
            } finally {
                try { anchor?.remove(); }
                finally {
                    // Give the browser time to consume the URL, but never retain it.
                    if (clicked) setTimeout(() => URL.revokeObjectURL(url), 1000);
                    else URL.revokeObjectURL(url);
                }
            }
        }

        // One export operation shared by the record list and outline. Always
        // flush first, then read saved rows afresh; never export stale UI props.
        async function exportSessionMemos({ sessionId, sessionTitle, t, active, onError }) {
            try {
                if (!await flushMemoDrafts(sessionId)) {
                    if (active()) onError(t('memo.export.saveFailed'));
                    return false;
                }
                if (!active()) return false;
                const response = await fetch(`${MEMO_PATH}?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' });
                if (!active()) return false;
                if (!response.ok) throw new Error('memo export read failed');
                const data = await response.json();
                if (!active()) return false;
                if (data?.sessionId !== sessionId || data.subagent === true || !Array.isArray(data.memos)) throw new Error('invalid memo export response');
                if (data.memos.length === 0) { onError(t('memo.export.empty')); return false; }
                const markdown = memoExportMarkdown(t, sessionId, sessionTitle, data.memos);
                if (!active()) return false;
                downloadMemoMarkdown(markdown, memoExportFilename(sessionId, sessionTitle));
                return true;
            } catch {
                if (active()) onError(t('memo.export.failed'));
                return false;
            }
        }

        /** Anchored overlay; close waits for the same flush used by blur. */
        function MemoPanel(props) {
            const { t, items, sessionId } = props;
            const [editing, setEditing] = React.useState(props.editId ?? null);
            const [error, setError] = React.useState('');
            const [busy, setBusy] = React.useState(false);
            const [exporting, setExporting] = React.useState(false);
            const exportPending = React.useRef(false);
            const exportOwner = React.useRef(null);
            exportOwner.current = { sessionId, isActive: props.isActive };
            const mounted = React.useRef(true);
            React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
            const exportMemos = async () => {
                if (busy || exportPending.current) return;
                exportPending.current = true;
                setExporting(true); setError('');
                const active = () => mounted.current && exportOwner.current.sessionId === sessionId
                    && (typeof exportOwner.current.isActive !== 'function' || exportOwner.current.isActive());
                try {
                    await exportSessionMemos({ sessionId, sessionTitle: props.sessionTitle, t, active, onError: setError });
                } finally {
                    exportPending.current = false;
                    if (active()) setExporting(false);
                }
            };
            const box = React.useRef(null);
            React.useEffect(() => { setEditing(props.editId ?? null); }, [props.editId]);
            const close = async () => { if (await flushMemoDrafts(sessionId)) props.onClose(); };
            React.useEffect(() => {
                const onKey = (event) => { if (event.key === 'Escape' && !event.isComposing && !props.outlineActive && !event.defaultPrevented) { event.stopPropagation(); void close(); } };
                document.addEventListener('keydown', onKey);
                return () => document.removeEventListener('keydown', onKey);
            }, [props.onClose, props.outlineActive]);
            const choose = async (id) => {
                if (!await flushMemoDrafts(sessionId)) return;
                if (id === 'new') {
                    const old = memoDraftsFor(sessionId).get('panel:new');
                    if (old?.id) memoDraftsFor(sessionId).delete('panel:new');
                }
                setEditing(id);
            };
            const remove = async (id) => {
                if (busy || exportPending.current) return;
                // Delete is explicit; don't first save an intentionally cleared row.
                for (const draft of memoDraftsFor(sessionId).values()) if (draft.id === id && draft.pending) await draft.pending;
                setBusy(true); setError('');
                try { await props.onMutate('delete', id); forgetMemoDraft(sessionId, id); if (editing === id) setEditing(null); }
                catch { setError(t('memo.failed')); } finally { setBusy(false); }
            };
            const edited = items.find((item) => item.id === editing);
            const controller = editing === null ? null : props.getDraft(edited ? `memo:${edited.id}` : 'panel:new', edited);
            return h('section', { className: 'SessionRecap_memoPanel', role: 'dialog', 'aria-label': t('memo.name'), ref: box },
                h('div', { className: 'SessionRecap_memoPanelHead' }, t('memo.name'),
                    h('button', { type: 'button', className: 'SessionRecap_close', 'aria-label': t('memo.close'), onClick: close }, '×')),
                editing === null ? null : h(MemoEditor, { key: editing, t, sessionId, controller, turns: props.turns, onViewTurn: props.onViewTurn }),
                h('div', { className: 'SessionRecap_memoList' }, [...items].reverse().map((item) => h('div', { key: item.id, className: 'SessionRecap_memoItem' },
                    h('button', { type: 'button', className: 'SessionRecap_memoItemText', title: item.text, onClick: () => choose(item.id) }, item.text),
                    h('span', { className: 'SessionRecap_memoTurn' }, t('memo.turn').replace('{n}', String(item.turn))),
                    h('button', { type: 'button', className: 'SessionRecap_close SessionRecap_memoDelete', 'aria-label': t('memo.delete'), disabled: busy || exporting, onClick: () => remove(item.id) }, '×')))),
                error ? h('div', { className: 'SessionRecap_planError', role: 'alert' }, error) : null,
                h('button', { type: 'button', className: 'SessionRecap_memoAdd', onClick: () => choose('new') }, t('memo.add')),
                h('button', { type: 'button', className: 'SessionRecap_memoExport', disabled: busy || exporting,
                    'aria-busy': exporting, onClick: exportMemos }, t(exporting ? 'memo.export.busy' : 'memo.export')));
        }


		/**
		 * The outline window: every turn of the conversation as its note line
		 * (or its raw preview), a per-turn generate button, and a backfill plan
		 * that is shown, with its call count, before any model is called.
		 */
		function OutlinePanel(props) {
			const t = props.t;
			const sessionId = props.sessionId;
			const turns = props.turns;
            // Manual notes belong to their real turn number, independent of the
            // selected generated-note style and of the memo dock's folded state.
            const memosByTurn = new Map();
            for (const memo of Array.isArray(props.memos) ? props.memos : []) {
                if (!Number.isSafeInteger(memo?.turn) || typeof memo.text !== 'string') continue;
                if (!memosByTurn.has(memo.turn)) memosByTurn.set(memo.turn, []);
                memosByTurn.get(memo.turn).push(memo);
            }
			const textOf = (value) => (typeof value === 'string' ? value : '');
			const keyOf = (item) => `${item.provider}@${item.model}`;
			// The style this panel shows: null means "follow the setting".
			const [mode, setMode] = React.useState(null);
			const [effectiveMode, setEffectiveMode] = React.useState(null);
			// The configured models, so a run can pin one of them for this panel.
			const [models, setModels] = React.useState([]);
			const [target, setTarget] = React.useState(null);
			// The selected style's line per turn, the pre-style fallback, and the
			// turns the host says are finished (a running turn gets no action).
			const [lines, setLines] = React.useState({});
			const [legacy, setLegacy] = React.useState({});
			const [listed, setListed] = React.useState({});
			const [loaded, setLoaded] = React.useState(false);
			// turn → { loading, user, assistant, error }: full text, fetched only
			// when a raw row is opened. Keeping the map means a reopened row is free.
			const [details, setDetails] = React.useState({});
			const [view, setView] = React.useState(props.initialView === 'raw' ? 'raw' : 'notes');
			const [batch, setBatch] = React.useState(3);
			const [scope, setScope] = React.useState('missing');
			const [plan, setPlan] = React.useState(null);
			const [planning, setPlanning] = React.useState(false);
			const [run, setRun] = React.useState(null);
			const [error, setError] = React.useState('');
			const [busyTurn, setBusyTurn] = React.useState(null);
			// The panel opens at a comfortable width; this toggles the near-full-
			// screen size for reading long histories.
			const [expanded, setExpanded] = React.useState(false);
			// One global geometry (localStorage), not one per conversation. The
			// panel keeps a fixed size so opening a row scrolls inside it instead
			// of pushing the header up.
			const [box, setBox] = React.useState(loadOutlineBox);
			// A 「转到」 request and the row it should flash for one second.
			const [jump, setJump] = React.useState(null);
			const [highlight, setHighlight] = React.useState(null);
			const alive = React.useRef(true);
			/** turn → row element, so a jump can scroll to it without reopening it. */
			const rowRefs = React.useRef({});
			const currentMode = mode ?? effectiveMode ?? 'progress';

			const loadList = (modeValue) => {
				if (sessionId === undefined) return Promise.resolve();
				const body = { sessionId, action: 'list' };
				if (typeof modeValue === 'string') body.mode = modeValue;
				return postJson(HISTORY_PATH, body)
					.then(({ ok, data }) => {
						if (!alive.current || !ok) return;
						const next = {};
						const nextLegacy = {};
						const nextListed = {};
						for (const row of data?.turns ?? []) {
							if (typeof row?.turn !== 'number') continue;
							next[row.turn] = typeof row.line === 'string' ? row.line : null;
							nextLegacy[row.turn] = typeof row.legacy === 'string' ? row.legacy : null;
							nextListed[row.turn] = true;
						}
						setLines(next);
						setLegacy(nextLegacy);
						setListed(nextListed);
						setLoaded(true);
						if (typeof data?.mode === 'string') setEffectiveMode(data.mode);
						if (data?.batchSize !== undefined) setBatch(data.batchSize);
					})
					.catch(() => {});
			};

			React.useEffect(() => {
				alive.current = true;
				void loadList();
				return () => {
					alive.current = false;
				};
			}, [sessionId]);

			// The viewport changed: a remembered left/top may now be off screen.
			React.useEffect(() => {
				const onResize = () => setBox((current) => clampOutlineBox(current));
				window.addEventListener('resize', onResize);
				return () => window.removeEventListener('resize', onResize);
			}, []);

			// Cold navigation may arrive before the turn projection/memo read.
            // Wait for the actual target row, not merely the first render.
            const jumpTargetReady = jump !== null && turns.some((entry) => entry.turn === jump.turn);
			React.useEffect(() => {
				if (jump === null || !jumpTargetReady) return undefined;
				const scroll = () => {
					const row = rowRefs.current[jump.turn];
					if (row !== undefined && typeof row.scrollIntoView === 'function') {
						row.scrollIntoView({ block: 'center', behavior: 'smooth' });
					}
					setHighlight(jump.turn);
				};
				const frame = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
					? window.requestAnimationFrame(scroll)
					: setTimeout(scroll, 0);
				const timer = setTimeout(() => setHighlight(null), 1100);
				return () => {
					if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame);
					clearTimeout(frame);
					clearTimeout(timer);
				};
			}, [jump, jumpTargetReady]);

			// The model picker only needs what the settings card already knows; a
			// provider without a key is left out because it cannot be called.
			React.useEffect(() => {
				let live = true;
				fetch(SETTINGS_PATH, { headers: { accept: 'application/json' } })
					.then((response) => (response.ok ? response.json() : null))
					.then((data) => {
						if (!live || data === null || data.settings === undefined) return;
						const list = [];
						for (const provider of data.settings.providers ?? []) {
							if (provider?.keySet !== true) continue;
							for (const model of provider.models ?? []) {
								if (typeof model !== 'string' || model === '') continue;
								list.push({ provider: provider.id, providerName: provider.name || provider.id, model });
							}
						}
						setModels(list);
					})
					.catch(() => {});
				return () => {
					live = false;
				};
			}, []);

            const [memoEditing, setMemoEditing] = React.useState(null);
            const [finderOpen, setFinderOpen] = React.useState(false);
            const [exporting, setExporting] = React.useState(false);
            const [moreOpen, setMoreOpen] = React.useState(false);
            const moreBox = React.useRef(null);
            const moreTrigger = React.useRef(null);
            const exportPending = React.useRef(false);
            const exportActive = () => alive.current && (typeof props.isActive !== 'function' || props.isActive());
            const exportMemos = async () => {
                if (exportPending.current) return;
                moreTrigger.current?.focus();
                exportPending.current = true; setExporting(true); setError('');
                try {
                    await exportSessionMemos({ sessionId, sessionTitle: props.sessionTitle, t,
                        active: exportActive, onError: setError });
                } finally {
                    exportPending.current = false;
                    if (exportActive()) setExporting(false);
                }
            };
            React.useEffect(() => {
                if (!props.jumpRequest || !Number.isSafeInteger(props.jumpRequest.turn)) return;
                setView(props.jumpRequest.view === 'notes' ? 'notes' : 'raw');
                setJump({ turn: props.jumpRequest.turn, at: props.jumpRequest.at });
            }, [props.jumpRequest]);
            const flushOutlineDraft = () => memoEditing ? (memoDraftsFor(sessionId).get(memoEditing.key)?.flush() ?? Promise.resolve(true)) : Promise.resolve(true);
            const requestClose = async () => { if (await flushOutlineDraft()) props.onClose(); };
            React.useEffect(() => {
                const key = (event) => {
                    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || finderOpen) return;
                    event.stopPropagation();
                    if (moreOpen) { event.preventDefault(); setMoreOpen(false); moreTrigger.current?.focus(); }
                    else void requestClose();
                };
                document.addEventListener('keydown', key);
                return () => document.removeEventListener('keydown', key);
            }, [memoEditing, props.onClose, finderOpen, moreOpen]);
            React.useEffect(() => {
                if (!moreOpen) return undefined;
                const outside = (event) => { if (!moreBox.current?.contains(event.target)) setMoreOpen(false); };
                document.addEventListener('pointerdown', outside, true);
                return () => document.removeEventListener('pointerdown', outside, true);
            }, [moreOpen]);
            const changeView = async (value) => { if (await flushOutlineDraft()) { setMoreOpen(false); setView(value); } };

			const lineOf = (turn) => (Object.prototype.hasOwnProperty.call(lines, turn) ? lines[turn] : null);
			const legacyOf = (turn) => (Object.prototype.hasOwnProperty.call(legacy, turn) ? legacy[turn] : null);
			const listedOf = (turn) => listed[turn] === true;

			/** Fold one run response into the line map the rows read. */
			const applyLines = (data) => {
				const next = {};
				for (const line of data?.lines ?? []) {
					if (typeof line?.turn !== 'number') continue;
					next[line.turn] = typeof line.text === 'string' ? line.text : '';
				}
				setLines((previous) => ({ ...previous, ...next }));
			};

			/**
			 * Open or close one raw row. Opening reads that turn's whole text from
			 * the host; a turn already read toggles closed without another fetch.
			 */
			const toggleRaw = (turn) => {
				const open = Object.prototype.hasOwnProperty.call(details, turn);
				if (open) {
					setDetails((previous) => {
						const next = { ...previous };
						delete next[turn];
						return next;
					});
					return;
				}
				const note = { loading: true, user: '', assistant: '', error: false };
				setDetails((previous) => ({ ...previous, [turn]: note }));
				if (sessionId === undefined) {
					setDetails((previous) => ({ ...previous, [turn]: { ...note, loading: false, error: true } }));
					return;
				}
				fetch(`/api/sticky-recap/turn?sessionId=${encodeURIComponent(sessionId)}&turn=${encodeURIComponent(turn)}`, {
					headers: { accept: 'application/json' },
				})
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then((data) => {
						if (!alive.current) return;
						setDetails((previous) => ({
							...previous,
							[turn]: {
								loading: false,
								user: textOf(data?.user),
								assistant: textOf(data?.assistant),
								error: false,
							},
						}));
					})
					.catch(() => {
						if (!alive.current) return;
						setDetails((previous) => ({ ...previous, [turn]: { loading: false, user: '', assistant: '', error: true } }));
					});
			};

			/**
			 * 「转到」: show the raw view at that turn. Deliberately does not open
			 * the row — expanding changes how much room the neighbours get, and
			 * that is a separate decision the user makes with a second click.
			 */
			const jumpToTurn = async (turn, nextView = 'raw') => {
                if (!await flushOutlineDraft()) return;
				setView(nextView);
				setJump({ turn, at: Date.now() });
			};

            const getMemoDraft = (key, initial, turn) => typeof props.getDraft === 'function'
                ? props.getDraft(key, initial, turn)
                : memoDraft(sessionId, key, initial ?? { text: '', turn },
                    async (text, selectedTurn, id) => {
                        if (props.onMutate) return props.onMutate('save', id, text, selectedTurn);
                        const { ok, data } = await postJson(MEMO_PATH, { sessionId, action: 'save', text, turn: selectedTurn, ...(id ? { id } : {}) });
                        if (!ok) throw new Error('memo save failed');
                        return data;
                    });
            const editMemo = async (turn, memo) => {
                if (!await flushOutlineDraft()) return;
                const key = memo ? 'memo:' + memo.id : 'outline:new:' + turn;
                const previous = memoDraftsFor(sessionId).get(key);
                if (!memo && previous?.id) memoDraftsFor(sessionId).delete(key);
                setMemoEditing({ turn, key, memo });
            };
            const removeMemo = async (memo) => {
                for (const draft of memoDraftsFor(sessionId).values()) if (draft.id === memo.id && draft.pending) await draft.pending;
                try {
                    if (props.onMutate) await props.onMutate('delete', memo.id);
                    else { const { ok } = await postJson(MEMO_PATH, { sessionId, action: 'delete', id: memo.id }); if (!ok) throw new Error('delete failed'); }
                    forgetMemoDraft(sessionId, memo.id);
                    if (memoEditing?.memo?.id === memo.id) setMemoEditing(null);
                } catch { setError(t('memo.failed')); }
            };
            const memoEditor = (entry, memo) => h(MemoEditor, {
                key: memoEditing.key, t, sessionId, fixedTurn: true,
                controller: getMemoDraft(memoEditing.key, memo, entry.turn),
                onViewTurn: (turn) => jumpToTurn(turn),
            });

			/** Back to the default size and position; does not touch full screen. */
			const resetBox = () => {
				const next = defaultOutlineBox();
				setBox(next);
				saveOutlineBox(next);
			};

			const shell = box !== null && typeof box === 'object' ? box : defaultOutlineBox();

			/** Drag the window by its header. In full screen the first move leaves it. */
			const beginDrag = (event) => {
				if (event.button !== 0 && event.button !== undefined) return;
				const target = event.target;
				if (typeof target?.closest === 'function' && target.closest('button, input, select, textarea, a, [role="button"]') !== null) return;
				event.preventDefault?.();
				if (expanded) {
					setExpanded(false);
					return;
				}
				event.currentTarget?.setPointerCapture?.(event.pointerId);
				const startX = event.clientX;
				const startY = event.clientY;
				let next = shell;
				const move = (moveEvent) => {
					next = clampOutlineBox({
						...shell,
						left: shell.left + (moveEvent.clientX - startX),
						top: shell.top + (moveEvent.clientY - startY),
					});
					setBox(next);
				};
				const up = () => {
					window.removeEventListener('pointermove', move);
					window.removeEventListener('pointerup', up);
					window.removeEventListener('pointercancel', up);
					saveOutlineBox(next);
				};
				window.addEventListener('pointermove', move);
				window.addEventListener('pointerup', up);
				window.addEventListener('pointercancel', up);
			};

			/**
			 * Resize from a bottom corner. `sw` grows leftwards, `se` rightwards;
			 * both keep the top edge anchored.
			 */
			const beginResize = (corner) => (event) => {
				if (event.button !== 0 && event.button !== undefined) return;
				event.preventDefault?.();
				event.stopPropagation?.();
				if (expanded) {
					setExpanded(false);
					return;
				}
				event.currentTarget?.setPointerCapture?.(event.pointerId);
				const startX = event.clientX;
				const startY = event.clientY;
				const start = shell;
				const right = start.left + start.width;
				let next = start;
				const move = (moveEvent) => {
					const dx = moveEvent.clientX - startX;
					const dy = moveEvent.clientY - startY;
					const { width: vw, height: vh } = outlineViewport();
					let width = Math.round(corner === 'sw' ? start.width - dx : start.width + dx);
					let height = Math.round(start.height + dy);
					const maxWidth = corner === 'sw' ? right - 8 : vw - start.left - 8;
					width = Math.max(OUTLINE_MIN_WIDTH, Math.min(width, Math.max(OUTLINE_MIN_WIDTH, maxWidth)));
					height = Math.max(OUTLINE_MIN_HEIGHT, Math.min(height, Math.max(OUTLINE_MIN_HEIGHT, vh - start.top - 8)));
					next = {
						left: corner === 'sw' ? Math.round(right - width) : start.left,
						top: start.top,
						width,
						height,
					};
					setBox(next);
				};
				const up = () => {
					window.removeEventListener('pointermove', move);
					window.removeEventListener('pointerup', up);
					window.removeEventListener('pointercancel', up);
					saveOutlineBox(next);
				};
				window.addEventListener('pointermove', move);
				window.addEventListener('pointerup', up);
				window.addEventListener('pointercancel', up);
			};

			/** Plan (free) for a scope and batch size; never calls a model. */
			const makePlan = (size, scopeValue) => {
				if (sessionId === undefined) return;
				setPlanning(true);
				setError('');
				setRun(null);
				const body = { sessionId, action: 'plan', batch: size, scope: scopeValue, mode: currentMode };
				if (target !== null) body.target = target;
				postJson(HISTORY_PATH, body)
					.then(({ ok, data }) => {
						if (!alive.current) return;
						if (!ok) {
							setError(String(data?.error ?? t('recap.failed')));
							return;
						}
						setPlan(data);
					})
					.catch((cause) => {
						if (alive.current) setError(String(cause?.message ?? cause));
					})
					.finally(() => {
						if (alive.current) setPlanning(false);
					});
			};

			/** Run one batch, then the next, so the progress line always moves. */
			const runBatch = (index) => {
				const batches = plan?.batches ?? [];
				if (index >= batches.length) {
					setRun({ at: batches.length, total: batches.length, error: '' });
					void loadList(currentMode);
					return;
				}
				setRun({ at: index, total: batches.length, error: '' });
				const body = { sessionId, action: 'run', turns: batches[index].turns, mode: currentMode };
				if (target !== null) body.target = target;
				postJson(HISTORY_PATH, body)
					.then(({ ok, data }) => {
						if (!alive.current) return;
						if (!ok) {
							setRun({ at: index, total: batches.length, error: String(data?.error ?? t('recap.failed')) });
							return;
						}
						applyLines(data);
						runBatch(index + 1);
					})
					.catch((cause) => {
						if (alive.current) setRun({ at: index, total: batches.length, error: String(cause?.message ?? cause) });
					});
			};

			/** One turn from its own row: exactly one call. */
			const generateTurn = (turn) => {
				if (busyTurn !== null) return;
				setBusyTurn(turn);
				setError('');
				const body = { sessionId, action: 'run', turns: [turn], mode: currentMode };
				if (target !== null) body.target = target;
				postJson(HISTORY_PATH, body)
					.then(({ ok, data }) => {
						if (!alive.current) return;
						if (!ok) {
							setError(String(data?.error ?? t('recap.failed')));
							return;
						}
						applyLines(data);
					})
					.catch((cause) => {
						if (alive.current) setError(String(cause?.message ?? cause));
					})
					.finally(() => {
						if (alive.current) setBusyTurn(null);
					});
			};

			const rows = turns.length > 0
				? turns
				: Object.keys(lines).map((turn) => ({ turn: Number(turn), prompt: '', response: '' })).sort((a, b) => a.turn - b.turn);
			const ordinalOf = (turn) => {
				const index = rows.findIndex((row) => row.turn === turn);
				return index < 0 ? String(turn) : String(index + 1);
			};
			const batchIndex = Math.max(0, BATCH_STOPS.findIndex((stop) => stop === batch));
			const batchLabel = batch === 'all' ? t('recap.outline.all') : t('card.readout.batch').replace('{n}', String(batch));

			const resetPlan = () => {
				setPlan(null);
				setRun(null);
				setError('');
			};

			/** Change the style shown here only; the setting and the card stay put. */
			const changeMode = (value) => {
				setMode(value);
				resetPlan();
				void loadList(value);
			};

			const changeTarget = (value) => {
				const hit = models.find((item) => keyOf(item) === value);
				setTarget(hit === undefined ? null : { provider: hit.provider, model: hit.model });
				resetPlan();
			};

			const changeBatch = (value) => {
				const next = BATCH_STOPS[value] ?? 3;
				setBatch(next);
				void postJson(SETTINGS_PATH, { batchSize: next });
				if (plan !== null) makePlan(next, scope);
			};

			const changeScope = (value) => {
				setScope(value);
				setRun(null);
				if (plan !== null) makePlan(batch, value);
			};

			const planRows = plan === null ? null : (plan.batches ?? []).map((item, index) => {
				const first = item.turns[0];
				const last = item.turns[item.turns.length - 1];
				const label = item.turns.length > 1
					? t('recap.outline.batchLine')
						.replace('{a}', String(index + 1))
						.replace('{b}', ordinalOf(first))
						.replace('{c}', ordinalOf(last))
						.replace('{n}', Number(item.chars ?? 0).toLocaleString())
					: t('recap.outline.singleLine')
						.replace('{a}', String(index + 1))
						.replace('{b}', ordinalOf(first))
						.replace('{n}', Number(item.chars ?? 0).toLocaleString());
				return h('div', { key: index, className: 'SessionRecap_planRow' }, label);
			});

			const modeOptions = MODE_ORDER.map((value) => ({ value, label: t(`card.mode.${value}`) }));
			const modelOptions = [
				{ value: '', label: t('recap.outline.modelAuto') },
				...models.map((item) => ({ value: keyOf(item), label: `${item.providerName} / ${item.model}` })),
			];
			const targetValue = target === null ? '' : `${target.provider}@${target.model}`;
			const locked = run !== null || planning;

			/** Style and model only affect runs started from this panel. */
			const toolsRow = h('div', { className: 'SessionRecap_modalTools' },
				h('span', { className: 'SessionRecap_toolLabel' }, t('recap.outline.mode')),
				h(SelectPicker, {
					value: currentMode,
					options: modeOptions,
					disabled: locked,
					align: 'left',
					onPick: changeMode,
				}),
				h('span', { className: 'SessionRecap_toolLabel' }, t('recap.outline.model')),
				h(SelectPicker, {
					value: targetValue,
					options: modelOptions,
					disabled: locked,
					align: 'left',
					onPick: changeTarget,
				}),
			);

			const scopeSeg = h('div', { className: 'SessionRecap_planScope' },
				h('span', { className: 'SessionRecap_planLabel' }, t('recap.outline.scope')),
				h('div', { className: 'SessionRecap_seg' },
					[['missing', 'recap.outline.scopeMissing'], ['all', 'recap.outline.scopeAll']].map(([value, key]) => h('button', {
						key: value,
						type: 'button',
						className: 'SessionRecap_segBtn',
						'data-active': scope === value ? 'true' : undefined,
						disabled: locked,
						onClick: () => changeScope(value),
					}, t(key))),
				),
			);

			const panel = h('div', {
				className: 'SessionRecap_scrim',
				onMouseDown: (event) => {
					if (event.target === event.currentTarget) void requestClose();
				},
			},
				h('div', {
					className: 'SessionRecap_modal',
					role: 'dialog',
					'aria-modal': 'true',
					'aria-label': t('recap.outline.heading'),
					'data-expanded': expanded ? 'true' : undefined,
					// Full screen is CSS; the free window is this inline box.
					style: expanded ? undefined : {
						left: `${shell.left}px`,
						top: `${shell.top}px`,
						width: `${shell.width}px`,
						height: `${shell.height}px`,
					},
				},
					h('div', { className: 'SessionRecap_modalHead', onPointerDown: beginDrag },
						h('span', { className: 'SessionRecap_modalTitle' }, t('recap.outline.heading')),
						h('span', { className: 'SessionRecap_modalCount' }, t('recap.outline.count').replace('{n}', String(rows.length))),
						h('div', { className: 'SessionRecap_tabs' },
							['notes', 'raw'].map((value) => h('button', {
								key: value,
								type: 'button',
								className: 'SessionRecap_tab',
								'data-active': view === value ? 'true' : undefined,
								onClick: () => changeView(value),
							}, t(`recap.outline.${value}`))),
						),
                        h('div', { className: 'SessionRecap_outlineHeaderActions' },
                            view === 'notes' ? h('button', { type: 'button',
                                className: 'SessionRecap_outlineBtn SessionRecap_findOther',
                                onClick: () => { setMoreOpen(false); setFinderOpen(true); } }, t('memo.find.open')) : null,
                            h('div', { className: 'SessionRecap_outlineMore', ref: moreBox },
                                h('button', { type: 'button', ref: moreTrigger,
                                    className: 'SessionRecap_outlineBtn SessionRecap_outlineMoreTrigger',
                                    'aria-expanded': moreOpen, 'aria-label': t('recap.outline.more'), title: t('recap.outline.more'),
                                    onClick: () => setMoreOpen((value) => !value) }, '⋯'),
                                moreOpen ? h('div', { className: 'SessionRecap_outlineMoreList', role: 'group',
                                    'aria-label': t('recap.outline.more'), onPointerDown: (event) => event.stopPropagation() },
                                    rows.length > 0 ? h('button', { type: 'button', className: 'SessionRecap_outlineBtn SessionRecap_outlineBackfill',
                                        onClick: () => {
                                            setMoreOpen(false); moreTrigger.current?.focus();
                                            if (plan !== null) resetPlan();
                                            else void makePlan(batch, scope);
                                        } }, t(plan === null ? 'recap.outline.backfill' : 'recap.outline.cancel')) : null,
                                    view === 'notes' ? h('button', { type: 'button',
                                        className: 'SessionRecap_outlineBtn SessionRecap_outlineExport',
                                        disabled: exporting || (props.memos ?? []).length === 0,
                                        'aria-busy': exporting, onClick: exportMemos }, t(exporting ? 'memo.export.busy' : 'memo.export.short')) : null,
                                    h('button', { type: 'button', className: 'SessionRecap_outlineBtn SessionRecap_outlineResize',
                                        onClick: () => { setExpanded((value) => !value); setMoreOpen(false); moreTrigger.current?.focus(); } },
                                        t(expanded ? 'recap.outline.shrink' : 'recap.outline.maximize')),
                                    h('button', { type: 'button', className: 'SessionRecap_outlineBtn SessionRecap_resetBtn',
                                        title: t('recap.outline.reset.hint'),
                                        onClick: () => { resetBox(); setMoreOpen(false); moreTrigger.current?.focus(); } }, t('recap.outline.reset')),
                                ) : null),
                            h('button', { type: 'button', className: 'SessionRecap_modalClose',
                                'aria-label': t('recap.outline.close'), title: t('recap.outline.close'), onClick: requestClose }, '×')),
					),
					view === 'notes' ? toolsRow : null,
					plan === null ? null : h('div', { className: 'SessionRecap_plan' },
						h('div', { className: 'SessionRecap_planHead' }, t('recap.outline.plan')),
						h('div', { className: 'SessionRecap_planSummary' },
							plan.calls === 0
								? t('recap.outline.none')
								: `${t('recap.outline.calls').replace('{n}', String(plan.calls))} · ${t('recap.outline.chars').replace('{n}', Number(plan.chars ?? 0).toLocaleString())} · ${t('recap.outline.tokens').replace('{n}', Math.round((Number(plan.chars) || 0) / 2).toLocaleString())}`,
						),
						h('div', { className: 'SessionRecap_planModels' },
							(plan.targets ?? []).map((target) => h('span', {
								key: `${target.provider}@${target.model}`,
								className: 'SessionRecap_planModel',
								'data-cooling': target.cooling ? 'true' : undefined,
							},
								`${target.providerName ?? target.provider} / ${target.model}`,
								target.avgMs === null || target.avgMs === undefined ? null : ` · ${t('recap.outline.speed').replace('{n}', (target.avgMs / 1000).toFixed(1))}`,
								target.cooling ? ` · ${t('recap.outline.cooling')}` : null,
							)),
						),
						h('div', { className: 'SessionRecap_planSlider' },
							h('span', { className: 'SessionRecap_planLabel' }, batchLabel),
							h('input', {
								type: 'range',
								className: 'SessionRecap_range',
								min: 0,
								max: BATCH_STOPS.length - 1,
								step: 1,
								value: String(batchIndex),
								disabled: run !== null,
								'aria-label': t('card.batch'),
								onChange: (event) => changeBatch(Number(event.target.value)),
							}),
						),
						scopeSeg,
						planRows,
						run === null || run.error !== '' ? null : h('div', { className: 'SessionRecap_planHint' },
							run.at >= run.total
								? t('recap.outline.done').replace('{n}', String(run.total))
								: t('recap.outline.running').replace('{at}', String(run.at + 1)).replace('{total}', String(run.total))
						),
						run === null || run.error === '' ? null : h('div', { className: 'SessionRecap_planError' }, run.error),
						h('div', { className: 'SessionRecap_planActions' },
							run !== null && run.error !== '' ? h('button', {
								type: 'button',
								className: 'SessionRecap_btn SessionRecap_btnSmall',
								onClick: () => runBatch(run.at),
							}, t('recap.outline.retry')) : null,
							run === null ? h('button', {
								type: 'button',
								className: 'SessionRecap_btn SessionRecap_btnSmall SessionRecap_btnPrimary',
								disabled: planning || plan.calls === 0,
								onClick: () => runBatch(0),
							}, t('recap.outline.start')) : null,
							h('button', {
								type: 'button',
								className: 'SessionRecap_btn SessionRecap_btnSmall',
								onClick: () => {
									setPlan(null);
									setRun(null);
									setError('');
								},
							}, t('recap.outline.cancel')),
						),
					),
					error === '' ? null : h('div', { className: 'SessionRecap_planError SessionRecap_planErrorPad' }, error),
					h('div', { className: 'SessionRecap_outlineList' },
						rows.length === 0
							? h('div', { className: 'SessionRecap_outlineEmpty' }, t('recap.outline.empty'))
							: rows.map((entry, index) => {
								const prompt = textOf(entry.prompt);
								const response = textOf(entry.response);
								const line = lineOf(entry.turn);
								const legacyLine = legacyOf(entry.turn);
								// Before the first list read, actions are withheld: a running
								// turn must not offer a button that can only fail.
								const ended = loaded ? listedOf(entry.turn) : false;
								const missing = line === null || line === '';
								const rowKey = `${entry.turn}`;
								if (view === 'raw') {
									// No generate control here: raw is for reading the turn,
									// and a missing note belongs on the notes row instead.
									const detail = Object.prototype.hasOwnProperty.call(details, entry.turn) ? details[entry.turn] : null;
									return h('div', {
										key: rowKey,
										className: 'SessionRecap_outlineRow SessionRecap_outlineRawRow',
										'data-open': detail === null ? undefined : 'true',
										'data-highlight': highlight === entry.turn ? 'true' : undefined,
										ref: (node) => {
											if (node === null || node === undefined) delete rowRefs.current[entry.turn];
											else rowRefs.current[entry.turn] = node;
										},
									},
										h('button', {
											type: 'button',
											className: 'SessionRecap_rawHead',
											title: t('recap.outline.expand'),
											'aria-expanded': detail === null ? 'false' : 'true',
											onClick: () => toggleRaw(entry.turn),
										},
											h('span', { className: 'SessionRecap_outlineTurn' }, String(index + 1)),
											h('span', { className: 'SessionRecap_rawChevron' }, detail === null ? '▸' : '▾'),
											h('span', { className: 'SessionRecap_rawLines' },
												h('span', { className: 'SessionRecap_outlineLine' },
													h('span', { className: 'SessionRecap_outlineTag' }, t('recap.outline.ask')),
													h('span', { className: 'SessionRecap_outlineText' }, prompt === '' ? '…' : prompt),
												),
												h('span', { className: 'SessionRecap_outlineLine' },
													h('span', { className: 'SessionRecap_outlineTag' }, t('recap.outline.answer')),
													h('span', {
														className: 'SessionRecap_outlineText',
														'data-empty': response === '' ? 'true' : undefined,
													}, response === '' ? t('recap.outline.waiting') : response),
												),
											),
										),
                                        h('button', { type: 'button', className: 'SessionRecap_jumpBtn SessionRecap_backNotes',
                                            onClick: () => jumpToTurn(entry.turn, 'notes') }, t('memo.backNotes')),
										detail === null ? null : h('div', { className: 'SessionRecap_rawFull' },
											detail.loading
												? h('span', { className: 'SessionRecap_rawHint' }, t('recap.outline.loading'))
												: detail.error
													? h('span', { className: 'SessionRecap_rawError' }, t('recap.outline.loadFailed'))
													: h(React.Fragment, null,
														h('div', { className: 'SessionRecap_rawBlock' },
															h('span', { className: 'SessionRecap_outlineTag' }, t('recap.outline.ask')),
															h('div', {
																className: 'SessionRecap_rawText',
																'data-empty': detail.user === '' ? 'true' : undefined,
															}, detail.user === '' ? '…' : detail.user),
														),
														h('div', { className: 'SessionRecap_rawBlock' },
															h('span', { className: 'SessionRecap_outlineTag' }, t('recap.outline.answer')),
															h('div', {
																className: 'SessionRecap_rawText',
																'data-empty': detail.assistant === '' ? 'true' : undefined,
															}, detail.assistant === '' ? t('recap.outline.waiting') : detail.assistant),
														),
													),
										),
									);
								}
								// The row asks for the selected style: a legacy line is shown
								// until that style has one, and the button stays "Generate".
								const action = ended ? h('button', {
									type: 'button',
									className: 'SessionRecap_smallBtn',
									disabled: busyTurn !== null,
									onClick: () => generateTurn(entry.turn),
								}, busyTurn === entry.turn
									? t('recap.generating')
									: missing ? t('recap.outline.generate') : t('recap.outline.again')) : null;
								const content = !ended && loaded
									? h('span', { className: 'SessionRecap_outlineText', 'data-empty': 'true' }, t('recap.outline.waiting'))
									: missing
										? (legacyLine !== null && legacyLine !== ''
											? h('span', { className: 'SessionRecap_outlineText' }, legacyLine)
                                            : h(React.Fragment, null,
                                                h('span', { className: 'SessionRecap_outlineTag' }, t('recap.outline.missing')),
                                                h('span', { className: 'SessionRecap_outlineText SessionRecap_outlinePlaceholder', 'data-empty': 'true' }, t('recap.outline.noLine'))))
										: h('span', { className: 'SessionRecap_outlineText' }, line);
								return h('div', { key: rowKey, className: 'SessionRecap_outlineRow',
                                    'data-highlight': highlight === entry.turn ? 'true' : undefined,
                                    ref: (node) => { if (node) rowRefs.current[entry.turn] = node; else delete rowRefs.current[entry.turn]; } },
									h('span', { className: 'SessionRecap_outlineTurn' }, String(index + 1)),
									h('div', { className: 'SessionRecap_outlineLines' },
										h('div', { className: 'SessionRecap_outlineLine' },
											content,
											// A legacy line predates the per-style store: label it.
											missing && ended && legacyLine !== null && legacyLine !== ''
												? h('span', { className: 'SessionRecap_modeTag' }, t('recap.outline.legacy'))
												: null,
                                            h('div', { className: 'SessionRecap_outlineActions' },
                                                h('button', { type: 'button', className: 'SessionRecap_smallBtn SessionRecap_recordMemo',
                                                    onClick: () => editMemo(entry.turn) }, t('memo.record')),
                                                action,
                                                // A jump is still free and never expands a raw row.
                                                h('button', {
                                                    type: 'button', className: 'SessionRecap_jumpBtn',
                                                    title: t('recap.outline.goto.hint'), onClick: () => jumpToTurn(entry.turn),
                                                }, t('recap.outline.goto'))),
                                        ),
                                        memoEditing?.turn === entry.turn && !memoEditing.memo ? memoEditor(entry) : null,
                                        (memosByTurn.get(entry.turn) ?? []).map((memo) => h('div', {
                                            key: memo.id, className: 'SessionRecap_outlineMemo', role: 'note', 'data-turn': entry.turn, 'data-memo-id': memo.id,
                                        },
                                            props.showMemoLabel !== false ? h('span', { className: 'SessionRecap_label SessionRecap_outlineMemoLabel' }, t('memo.label')) : null,
                                            memoEditing?.memo?.id === memo.id ? memoEditor(entry, memo)
                                                : h('button', { type: 'button', className: 'SessionRecap_outlineMemoText', onClick: () => editMemo(entry.turn, memo) }, memo.text),
                                            h('button', { type: 'button', className: 'SessionRecap_close SessionRecap_memoDelete',
                                                'aria-label': t('memo.delete'), onClick: () => removeMemo(memo) }, '×'))),
                                    ),
								);
							}),
					),
					// Resize from either bottom corner; the top edge stays put.
					h('div', {
						className: 'SessionRecap_grip',
						'data-corner': 'sw',
						title: t('recap.outline.resize'),
						'aria-hidden': 'true',
						onPointerDown: beginResize('sw'),
					}),
					h('div', {
						className: 'SessionRecap_grip',
						'data-corner': 'se',
						title: t('recap.outline.resize'),
						'aria-hidden': 'true',
						onPointerDown: beginResize('se'),
					}),
				),
			);
            const content = h(React.Fragment, null, panel,
                finderOpen ? h(MemoFinder, { t, onClose: () => setFinderOpen(false),
                    beforeNavigate: () => flushMemoDrafts(sessionId), isActive: props.isActive }) : null);
			const body = typeof document === 'undefined' ? undefined : document.body;
			if (ReactDOM !== null && typeof ReactDOM.createPortal === 'function' && body !== undefined && body !== null) {
				return ReactDOM.createPortal(content, body);
			}
			return content;
		}

		/** One labeled row: text on the left, the control on the right. */
		function CfgRow(props) {
			return h('div', { className: 'SessionRecap_cfgRow' },
				h('div', { className: 'SessionRecap_cfgText' },
					h('div', { className: 'SessionRecap_cfgTitle' }, props.title),
					props.desc === undefined ? null : h('div', { className: 'SessionRecap_cfgDesc' }, props.desc),
					props.children,
				),
				props.control === undefined ? null : h('div', { className: 'SessionRecap_cfgCtl' }, props.control),
			);
		}

		/** Open/close state for a popover under `rootRef`; a pointer outside it or Esc closes it. */
		function usePopover(rootRef) {
			const [open, setOpen] = React.useState(false);
			React.useEffect(() => {
				if (!open) return undefined;
				const onPointer = (event) => {
					if (!rootRef.current?.contains(event.target)) setOpen(false);
				};
				const onKey = (event) => {
					if (event.key === 'Escape') setOpen(false);
				};
				document.addEventListener('pointerdown', onPointer, true);
				document.addEventListener('keydown', onKey);
				return () => {
					document.removeEventListener('pointerdown', onPointer, true);
					document.removeEventListener('keydown', onKey);
				};
			}, [open, rootRef]);
			return [open, setOpen];
		}

		/**
		 * Our own dropdown, drawn with the host's tokens instead of the browser's
		 * native popup — the native one picks its own colours and does not follow
		 * the theme, which is what made the model list look out of place.
		 */
		function Menu(props) {
			return h('div', {
				className: `SessionRecap_menu${props.align === 'left' ? ' SessionRecap_menuLeft' : ''}`,
				role: 'listbox',
			},
				props.options.map((option) => h('button', {
					key: option.value,
					type: 'button',
					role: 'option',
					'aria-selected': option.value === props.value ? 'true' : 'false',
					className: 'SessionRecap_option',
					'data-active': option.value === props.value ? 'true' : undefined,
					onMouseDown: (event) => event.preventDefault(),
					onClick: () => props.onPick(option.value),
				},
					h('span', { className: 'SessionRecap_check' }, option.value === props.value ? '✓' : ''),
					h('span', { className: 'SessionRecap_optionText' }, option.label),
				)));
		}

		/** A closed list of choices, styled like the rest of the card. */
		function SelectPicker(props) {
			const rootRef = React.useRef(null);
			const [open, setOpen] = usePopover(rootRef);
			const current = props.options.find((option) => option.value === props.value);
			return h('div', { className: `SessionRecap_picker${props.wide === true ? ' SessionRecap_pickerWide' : ''}`, ref: rootRef },
				h('button', {
					type: 'button',
					className: 'SessionRecap_trigger',
					'aria-haspopup': 'listbox',
					'aria-expanded': open ? 'true' : 'false',
					disabled: props.disabled === true,
					onClick: () => setOpen((value) => !value),
				},
					h('span', { className: 'SessionRecap_triggerLabel' }, current === undefined ? (props.placeholder ?? '') : current.label),
					h('span', { className: 'SessionRecap_chevron' }, '▾'),
				),
				open ? h(Menu, { options: props.options, value: props.value, align: props.align, onPick: (value) => {
					setOpen(false);
					props.onPick(value);
				} }) : null,
			);
		}

		/** Save-on-blur text field; Enter commits and blurs. */
		function TextField(props) {
			const [draft, setDraft] = React.useState(props.value ?? '');
			React.useEffect(() => {
				setDraft(props.value ?? '');
			}, [props.value]);
			return h('input', {
				className: 'SessionRecap_input',
				type: props.secret === true ? 'password' : 'text',
				spellCheck: false,
				autoComplete: 'off',
				readOnly: props.readOnly === true,
				placeholder: props.placeholder ?? '',
				value: draft,
				onChange: (event) => setDraft(event.target.value),
				onBlur: () => {
					if (props.onCommit === undefined) return;
					if (draft === (props.value ?? '')) return;
					props.onCommit(draft);
					if (props.secret === true) setDraft('');
				},
				onKeyDown: (event) => {
					if (event.key === 'Enter') event.currentTarget.blur();
				},
			});
		}

		/** One provider in the queue: collapsed summary, expanded editor. */
		function ProviderRow(props) {
			const t = props.t;
			const provider = props.provider;
			const [open, setOpen] = React.useState(props.initialOpen === true);
			const preset = PRESETS[provider.preset] ?? PRESETS.custom;
			const keyState = provider.keySet ? t('card.provider.key.set') : t('card.provider.key.unset');
			return h('div', { className: 'SessionRecap_provider' },
				h('div', { className: 'SessionRecap_providerHead', role: 'button', tabIndex: 0, 'aria-expanded': open ? 'true' : 'false', onClick: () => setOpen((value) => !value) },
					h('span', { className: 'SessionRecap_chevron' }, open ? '▾' : '▸'),
					h('span', { className: 'SessionRecap_providerName' }, provider.name),
					provider.baseUrl === '' ? null : h('span', { className: 'SessionRecap_providerAddr' }, provider.baseUrl),
					h('span', { className: 'SessionRecap_providerActions' },
						h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', title: t('card.provider.up'), 'aria-label': t('card.provider.up'), disabled: props.first === true, onClick: (event) => {
							event.stopPropagation();
							props.onMove(-1);
						} }, '↑'),
						h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', title: t('card.provider.down'), 'aria-label': t('card.provider.down'), disabled: props.last === true, onClick: (event) => {
							event.stopPropagation();
							props.onMove(1);
						} }, '↓'),
						h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', title: t('card.provider.remove'), 'aria-label': t('card.provider.remove'), onClick: (event) => {
							event.stopPropagation();
							props.onRemove();
						} }, '×'),
					),
				),
				open ? h('div', { className: 'SessionRecap_providerBody' },
					h('div', { className: 'SessionRecap_field' },
						h('span', { className: 'SessionRecap_fieldLabel' }, t('card.provider.preset')),
						h(SelectPicker, {
							value: provider.preset,
							options: Object.keys(PRESETS).map((id) => ({ value: id, label: PRESETS[id].name })),
							onPick: (value) => props.onPreset(value),
						}),
					),
					h('div', { className: 'SessionRecap_field' },
						h('span', { className: 'SessionRecap_fieldLabel' }, t('card.provider.baseUrl')),
						h(TextField, {
							value: provider.baseUrl,
							readOnly: provider.preset !== 'custom',
							placeholder: preset.baseUrl === '' ? 'https://example.com/v1' : preset.baseUrl,
							onCommit: (value) => props.onPatch({ baseUrl: value }),
						}),
					),
					h('div', { className: 'SessionRecap_field' },
						h('span', { className: 'SessionRecap_fieldLabel' }, t('card.provider.key')),
						h(TextField, {
							value: '',
							secret: true,
							placeholder: provider.keySet ? t('card.provider.key.set') : t('card.provider.key.unset'),
							onCommit: (value) => props.onKey(value),
						}),
						h('span', { className: 'SessionRecap_keyState' }, keyState),
					),
					h('div', { className: 'SessionRecap_field' },
						h('span', { className: 'SessionRecap_fieldLabel' }, t('card.provider.models')),
						h(TextField, {
							value: (provider.models ?? []).join(', '),
							placeholder: preset.models.join(', '),
							onCommit: (value) => props.onPatch({ models: value.split(/[,，\s]+/u).map((item) => item.trim()).filter(Boolean) }),
						}),
					),
				) : null,
			);
		}

		/** The speed-test table under the queue. */
		function BenchTable(props) {
			const t = props.t;
			if (props.rows === null) return null;
			if (props.rows.length === 0) return h('div', { className: 'SessionRecap_cfgDesc' }, t('card.bench.empty'));
			return h('div', { className: 'SessionRecap_bench' },
				props.rows.map((row) => h('div', { key: `${row.provider}@${row.model}`, className: 'SessionRecap_benchRow' },
					h('span', { className: `SessionRecap_benchMs ${row.ok ? 'SessionRecap_benchOk' : 'SessionRecap_benchErr'}` },
						row.ok ? `${row.ms} ms` : t('card.bench.failed')),
					h('span', { className: 'SessionRecap_benchName', title: `${row.providerName} / ${row.model}` }, `${row.providerName} / ${row.model}`),
					row.ok && row.ms === props.fastest ? h('span', { className: 'SessionRecap_benchOk' }, t('card.bench.fastest')) : null,
					row.ok ? h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', onClick: () => props.onPromote(row) }, t('card.bench.use')) : null,
					row.ok ? null : h('span', { className: 'SessionRecap_benchErr SessionRecap_benchName', title: row.error }, row.error ?? ''),
				)),
			);
		}

		/** In-memory counters since the host started. */
		function Diagnostics(props) {
			const t = props.t;
			const [open, setOpen] = React.useState(false);
			const [stats, setStats] = React.useState(null);
			const [error, setError] = React.useState('');
			const alive = React.useRef(true);

			const refresh = React.useCallback(() => {
				fetch(STATS_PATH, { headers: { accept: 'application/json' } })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
					.then((body) => {
						if (!alive.current) return;
						setStats(body);
						setError('');
					})
					.catch((reason) => {
						if (alive.current) setError(String(reason?.message ?? reason));
					});
			}, []);

			React.useEffect(() => {
				alive.current = true;
				if (!open) return () => { alive.current = false; };
				refresh();
				// While the panel is open it follows the counters, so a manual
				// speed test shows up without pressing Refresh first.
				const timer = window.setInterval(() => {
					if (document.visibilityState === 'visible') refresh();
				}, 5000);
				return () => {
					alive.current = false;
					window.clearInterval(timer);
				};
			}, [open, refresh]);

			/** The two clear buttons post the same route with a different target. */
			const clear = (what) => {
				fetch('/api/sticky-recap/clear', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ what }),
				})
					.then(() => refresh())
					.catch(() => {});
			};

			const exportLog = () => {
				fetch(STATS_PATH, { headers: { accept: 'application/json' } })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
					.then((body) => {
						const payload = {
							exportedAt: new Date().toISOString(),
							settings: props.settings ?? null,
							stats: body,
						};
						const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
						const url = URL.createObjectURL(blob);
						const link = document.createElement('a');
						link.href = url;
						link.download = `sticky-recap-diagnostics-${Date.now()}.json`;
						document.body?.append(link);
						link.click();
						link.remove();
						window.setTimeout(() => URL.revokeObjectURL(url), 1000);
					})
					.catch((reason) => setError(String(reason?.message ?? reason)));
			};

			const totals = stats?.totals ?? [];
			const calls = totals.reduce((sum, row) => sum + row.calls, 0);
			const ok = totals.reduce((sum, row) => sum + row.ok, 0);
			const failed = totals.reduce((sum, row) => sum + row.failed, 0);
			const ms = calls === 0 ? 0 : Math.round(totals.reduce((sum, row) => sum + row.totalMs, 0) / calls);
			const input = totals.reduce((sum, row) => sum + row.inputTokens, 0);
			const output = totals.reduce((sum, row) => sum + row.outputTokens, 0);
			const summary = calls === 0
				? t('card.diag.empty')
				: t('card.diag.summary')
					.replace('{calls}', String(calls))
					.replace('{ok}', String(ok))
					.replace('{failed}', String(failed))
					.replace('{ms}', String(ms))
					.replace('{input}', String(input))
					.replace('{output}', String(output));

			// Newest first, one row per call: a turn and a speed test never hide
			// each other, and the source column says which conversation it was.
			const recent = (stats?.recent ?? []).slice().reverse();
			const compatMissing = [
				...(stats?.compat ?? []).filter((row) => row?.ok !== true),
				...(clientCompat.turnOutline === false ? [{ label: t('card.diag.turnOutline') }] : []),
			];
			const skipped = Number(stats?.skippedSubagents) || 0;
			const sourceOf = (row) => {
				if (row.kind === 'test') return t('card.diag.test');
				if (typeof row.sessionTitle === 'string' && row.sessionTitle !== '') return row.sessionTitle;
				if (typeof row.sessionId === 'string' && row.sessionId !== '') return row.sessionId.slice(0, 8);
				return t('card.diag.untitled');
			};

			return h('div', { className: 'SessionRecap_cfgRow' },
				h('div', { className: 'SessionRecap_cfgText' },
					h('button', { type: 'button', className: 'SessionRecap_diagHead', 'aria-expanded': open ? 'true' : 'false', onClick: () => setOpen((value) => !value) },
						h('span', { className: 'SessionRecap_chevron' }, open ? '▾' : '▸'),
						h('span', { className: 'SessionRecap_cfgTitle' }, t('card.diag')),
					),
					h('div', { className: 'SessionRecap_cfgDesc' }, t('card.diag.hint')),
					h('div', { className: 'SessionRecap_diagSummary' }, summary),
					open ? h('div', { className: 'SessionRecap_diag' },
						error === '' ? null : h('div', { className: 'SessionRecap_benchErr' }, error),
						// A silent contract break (subagent header, a renamed
						// projection) is the failure mode this line exists for.
						h('div', {
							className: 'SessionRecap_diagCompat',
							'data-bad': compatMissing.length > 0 ? 'true' : undefined,
						},
							compatMissing.length === 0
								? t('card.diag.compatOk')
								: `${t('card.diag.compatBad').replace('{n}', String(compatMissing.length))}：${compatMissing.map((row) => row.label).join('、')}`,
						),
						h('div', { className: 'SessionRecap_diagSummary' }, t('card.diag.skipped').replace('{n}', String(skipped))),
						totals.length === 0 ? null : h('table', { className: 'SessionRecap_table' },
							h('thead', null, h('tr', null,
								h('th', null, t('card.diag.model')),
								h('th', null, t('card.diag.calls')),
								h('th', null, t('card.diag.avg')),
								h('th', null, t('card.diag.input')),
								h('th', null, t('card.diag.output')),
							)),
							h('tbody', null, totals.map((row) => h('tr', { key: `${row.provider}@${row.model}` },
								h('td', { title: `${row.providerName} / ${row.model}` }, row.model),
								h('td', null, String(row.calls)),
								h('td', null, `${row.calls === 0 ? 0 : Math.round(row.totalMs / row.calls)} ms`),
								h('td', null, String(row.inputTokens)),
								h('td', null, String(row.outputTokens)),
							))),
						),
						recent.length === 0 ? null : h('div', { className: 'SessionRecap_recent' },
							h('div', { className: 'SessionRecap_fieldLabel' }, t('card.diag.recent')),
							recent.map((row, index) => h('div', { key: `${row.at}-${index}`, className: 'SessionRecap_recentRow' },
								h('span', { className: 'SessionRecap_recentTime' }, new Date(row.at).toTimeString().slice(0, 8)),
								h('span', { className: 'SessionRecap_recentSource', title: row.sessionId ?? '' }, sourceOf(row)),
								h('span', { className: 'SessionRecap_recentModel', title: `${row.providerName ?? ''} / ${row.model}` }, row.model),
								h('span', { className: row.ok ? 'SessionRecap_benchOk' : 'SessionRecap_recentErr' }, row.ok ? `${row.ms} ms` : t('card.diag.failed')),
								h('span', { className: 'SessionRecap_recentTime', title: 'input/output tokens' }, `${row.input}/${row.output}`),
								row.ok ? null : h('span', { className: 'SessionRecap_recentErr SessionRecap_recentModel', title: row.error }, row.error ?? ''),
							)),
						),
						(stats?.failures ?? []).length === 0 ? null : h('div', { className: 'SessionRecap_recent' },
							h('div', { className: 'SessionRecap_fieldLabel' }, t('card.diag.failures').replace('{minutes}', '10')),
							stats.failures.map((row) => h('div', { key: row.key, className: 'SessionRecap_recentRow' },
								h('span', { className: 'SessionRecap_recentModel' }, row.key),
								h('span', { className: 'SessionRecap_recentErr SessionRecap_recentModel', title: row.error }, row.error ?? ''),
							)),
						),
						h('div', { className: 'SessionRecap_inline' },
							h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', onClick: refresh }, t('card.diag.refresh')),
							h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', onClick: () => clear('stats') }, t('card.diag.clearStats')),
							h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', onClick: () => clear('cache') }, t('card.diag.clearCache')),
							h('button', { type: 'button', className: 'SessionRecap_btn SessionRecap_btnSmall', onClick: exportLog }, t('card.diag.export')),
						),
					) : null,
				),
			);
		}

		/**
		 * Conversation board at the bottom of the settings card: every visible
		 * conversation grouped by workspace, its per-conversation switch state,
		 * and two bulk actions — restore the filtered set to `open`, or undo the
		 * restores this page made.
		 *
		 * Folding a workspace is visual only: the restore range follows the
		 * filter, never the rows currently on screen. The board keeps nothing
		 * on disk — closing the settings page and coming back starts unfolded,
		 * and its undo memory is gone too.
		 */
		function SessionBoard(props) {
			const t = typeof props?.t === 'function' ? props.t : (key) => FALLBACK[key] ?? key;
			const [data, setData] = React.useState(props?.initialData ?? null);
			const [failure, setFailure] = React.useState('');
			const [filter, setFilter] = React.useState(
				props?.initialView?.filter === 'folded' || props?.initialView?.filter === 'muted'
					? props.initialView.filter
					: 'all',
			);
			const [showArchived, setShowArchived] = React.useState(props?.initialView?.archived === true);
			const [collapsed, setCollapsed] = React.useState(() => new Set(Array.isArray(props?.initialView?.collapsed) ? props.initialView.collapsed : []));
			// Undo lives only in this page: id -> the mode before the page
			// restored it. It is state, never written, so closing the settings
			// page forgets it (and nothing needs renaming or moving).
			const [undo, setUndo] = React.useState(() => new Map());
			const [confirm, setConfirm] = React.useState(null);
			const [busy, setBusy] = React.useState('');
			const alive = React.useRef(true);

			const load = React.useCallback(() => (
				fetch(BOARD_PATH, { headers: { accept: 'application/json' } })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
					.then((body) => {
						if (!alive.current) return;
						if (body?.ok !== true) throw new Error(String(body?.error ?? 'bad board response'));
						setData(body);
						setFailure('');
					})
					.catch((error) => {
						if (alive.current) setFailure(String(error?.message ?? error));
					})
			), []);

			React.useEffect(() => {
				alive.current = true;
				// Tests seed the first render; the real card always reads once.
				if (props?.initialData === undefined) void load();
				return () => { alive.current = false; };
			}, [load, props?.initialData]);

			if (data === null) {
				return h('div', { className: 'SessionRecap_board' },
					h('div', { className: 'SessionRecap_boardTitle' }, t('card.board')),
					h('div', { className: 'SessionRecap_boardLoading' },
						failure === '' ? t('card.board.loading') : t('card.board.failed').replace('{error}', failure)),
				);
			}

			const groups = Array.isArray(data.groups) ? data.groups : [];
			const archived = Array.isArray(data.archived) ? data.archived : [];
			const groupRows = groups.flatMap((group) => group.sessions ?? []);
			const archivedRows = archived.map((row) => ({ ...row, archived: true }));
			const allRows = [...groupRows, ...archivedRows];
			// The archive is opt-in: while it is hidden its rows join neither the
			// counts nor the restore range, so a bulk button never changes a row
			// the page is not showing.
			const scopeRows = showArchived ? allRows : groupRows;
			const counts = {
				all: scopeRows.length,
				folded: scopeRows.filter((row) => row.mode === 'folded').length,
				muted: scopeRows.filter((row) => row.mode === 'muted').length,
			};
			const matches = (row) => filter === 'all' || row.mode === filter;
			const visibleGroups = groups
				.map((group) => ({ ...group, sessions: (group.sessions ?? []).filter(matches) }))
				.filter((group) => group.sessions.length > 0);
			const visibleArchived = archived.filter(matches);
			const archivedIds = new Set(archived.map((row) => row.id));
			const restoreTargets = scopeRows.filter((row) => row.mode !== 'open' && matches(row));
			const restoreIds = restoreTargets.map((row) => row.id);
			// Undo cannot follow the mode filter: after a restore those rows are
			// `open` and no longer match the folded/muted view they came from.
			// It still follows the archive checkbox, so hidden archives stay put.
			const undoTargets = allRows.filter((row) => row.mode === 'open'
				&& undo.has(row.id)
				&& (showArchived || !archivedIds.has(row.id)));
			const undoIds = undoTargets.map((row) => row.id);
			const modeOfRow = (id) => allRows.find((row) => row.id === id)?.mode;
			const groupCount = (n) => (filter === 'all' ? t('card.board.groupAll') : t('card.board.groupMatch')).replace('{n}', String(n));
			const stateLabel = (mode) => (mode === 'folded'
				? t('card.board.stateFolded')
				: mode === 'muted'
					? t('card.board.stateMuted')
					: t('card.board.open'));

			const toggle = (key) => {
				setCollapsed((previous) => {
					const next = new Set(previous);
					if (next.has(key)) next.delete(key);
					else next.add(key);
					return next;
				});
			};

			const postMode = (sessionId, mode) => fetch(PREFS_PATH, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ sessionId, mode }),
			}).then((response) => {
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
			});

			const restoreRows = (ids) => {
				if (busy !== '' || ids.length === 0) return;
				setBusy('restore');
				setFailure('');
				const before = new Map();
				for (const id of ids) {
					const mode = modeOfRow(id);
					if (mode !== undefined && mode !== 'open') before.set(id, mode);
				}
				const run = async () => {
					let problem = '';
					const changed = [];
					try {
						for (const id of ids) {
							await postMode(id, 'open');
							changed.push(id);
						}
					} catch (error) {
						problem = String(error?.message ?? error);
					}
					// Record only what really changed, so a failed POST cannot
					// leave a false "undo" behind.
					if (changed.length > 0) {
						setUndo((previous) => {
							const next = new Map(previous);
							for (const id of changed) {
								const mode = before.get(id);
								if (mode !== undefined) next.set(id, mode);
							}
							return next;
						});
					}
					// Reload even after a partial restore, but keep the failure
					// visible: a successful reload clears it by itself.
					await load();
					if (alive.current) {
						if (problem !== '') setFailure(problem);
						setBusy('');
					}
				};
				void run();
			};

			const undoRows = (ids) => {
				if (busy !== '' || ids.length === 0) return;
				setBusy('undo');
				setFailure('');
				const before = new Map();
				for (const id of ids) {
					const mode = undo.get(id);
					if (mode !== undefined) before.set(id, mode);
				}
				const run = async () => {
					let problem = '';
					const changed = [];
					try {
						for (const id of ids) {
							const mode = before.get(id);
							if (mode === undefined) continue;
							await postMode(id, mode);
							changed.push(id);
						}
					} catch (error) {
						problem = String(error?.message ?? error);
					}
					if (changed.length > 0) {
						setUndo((previous) => {
							const next = new Map(previous);
							for (const id of changed) next.delete(id);
							return next;
						});
					}
					await load();
					if (alive.current) {
						if (problem !== '') setFailure(problem);
						setBusy('');
					}
				};
				void run();
			};

			const openConfirm = (kind, ids) => {
				const modes = ids.map((id) => (kind === 'restore' ? modeOfRow(id) : undo.get(id)));
				setConfirm({
					kind,
					ids: [...ids],
					archived: ids.filter((id) => archivedIds.has(id)).length,
					folded: modes.filter((mode) => mode === 'folded').length,
					muted: modes.filter((mode) => mode === 'muted').length,
				});
			};
			const askRestoreAll = () => {
				if (busy !== '' || restoreIds.length === 0) return;
				// One row behaves like the single-row button: no dialog.
				if (restoreIds.length === 1) { restoreRows(restoreIds); return; }
				openConfirm('restore', restoreIds);
			};
			const askUndoAll = () => {
				if (busy !== '' || undoIds.length === 0) return;
				if (undoIds.length === 1) { undoRows(undoIds); return; }
				openConfirm('undo', undoIds);
			};
			const acceptConfirm = () => {
				if (confirm === null) return;
				const { kind, ids } = confirm;
				setConfirm(null);
				if (kind === 'restore') restoreRows(ids);
				else undoRows(ids);
			};

			const rowNode = (row, archivedRow) => h('div', { key: `${archivedRow ? 'a' : 'r'}:${row.id}`, className: 'SessionRecap_boardRow' },
				h('span', { className: 'SessionRecap_boardRowTitle', title: row.title }, row.title),
				archivedRow && typeof row.workspaceTitle === 'string' && row.workspaceTitle !== ''
					? h('span', { className: 'SessionRecap_boardWhere', title: row.workspaceTitle }, t('card.board.where').replace('{name}', row.workspaceTitle))
					: null,
				h('span', { className: 'SessionRecap_boardState', 'data-mode': row.mode }, stateLabel(row.mode)),
				row.mode === 'open'
					? (undo.has(row.id)
						? h('button', {
							type: 'button',
							className: 'SessionRecap_boardUndo',
							disabled: busy !== '',
							onClick: () => undoRows([row.id]),
						}, t('card.board.undo'))
						: h('span', { className: 'SessionRecap_boardNoAction' }))
					: h('button', {
						type: 'button',
						className: 'SessionRecap_boardRestore',
						disabled: busy !== '',
						onClick: () => restoreRows([row.id]),
					}, t('card.board.restore')),
			);

			const groupKey = (group) => (group.id === null || group.id === undefined ? '__ungrouped__' : String(group.id));
			const archiveKey = '__archived__';
			const archiveOpen = !collapsed.has(archiveKey);
			// Only the current view participates; hidden groups keep their state.
			// Changing these keys is purely visual and never changes the range.
			const visibleGroupKeys = visibleGroups.map(groupKey);
			if (showArchived && visibleArchived.length > 0) visibleGroupKeys.push(archiveKey);
			const allCollapsed = visibleGroupKeys.length > 0 && visibleGroupKeys.every((key) => collapsed.has(key));
			const toggleAllGroups = () => {
				setCollapsed((previous) => {
					const next = new Set(previous);
					for (const key of visibleGroupKeys) {
						if (allCollapsed) next.delete(key);
						else next.add(key);
					}
					return next;
				});
			};
			const chip = (value, label, count) => h('button', {
				key: value,
				type: 'button',
				className: 'SessionRecap_boardChip',
				'data-active': filter === value ? 'true' : undefined,
				'aria-pressed': filter === value ? 'true' : 'false',
				onClick: () => setFilter(value),
			}, label, h('span', { className: 'SessionRecap_boardCount' }, String(count)));

			const dialog = confirm === null ? null : h('div', {
				className: 'SessionRecap_boardScrim',
				onMouseDown: (event) => {
					if (event.target === event.currentTarget) setConfirm(null);
				},
			},
				h('div', {
					className: 'SessionRecap_boardDialog',
					role: 'dialog',
					'aria-modal': 'true',
					'data-warn': confirm.archived > 0 ? 'true' : undefined,
				},
					h('div', { className: 'SessionRecap_boardDialogTitle' }, t(confirm.kind === 'restore' ? 'card.board.restoreAll' : 'card.board.undoAll')),
					h('div', { className: 'SessionRecap_boardDialogBody' },
						t(confirm.kind === 'restore' ? 'card.board.confirmRestore' : 'card.board.confirmUndo')
							.replace('{n}', String(confirm.ids.length))
							.replace('{folded}', String(confirm.folded))
							.replace('{muted}', String(confirm.muted))),
					confirm.archived > 0
						? h('div', { className: 'SessionRecap_boardDialogWarn' },
							t(confirm.kind === 'restore' ? 'card.board.confirmArchivedRestore' : 'card.board.confirmArchivedUndo')
								.replace('{n}', String(confirm.archived)))
						: null,
					h('div', { className: 'SessionRecap_boardDialogNote' }, t('card.board.confirmNoSideFx')),
					h('div', { className: 'SessionRecap_boardDialogActions' },
						h('button', {
							type: 'button',
							className: 'SessionRecap_boardDialogBtn',
							onClick: () => setConfirm(null),
						}, t('card.board.cancel')),
						h('button', {
							type: 'button',
							className: 'SessionRecap_boardDialogBtn SessionRecap_boardDialogGo',
							'data-warn': confirm.archived > 0 ? 'true' : undefined,
							onClick: acceptConfirm,
						}, t(confirm.kind === 'restore' ? 'card.board.doRestore' : 'card.board.doUndo').replace('{n}', String(confirm.ids.length))),
					),
				),
			);
			// Portal so a transformed or clipped settings ancestor cannot cut the
			// dialog; a host without react-dom renders it inline instead.
			const dialogBody = typeof document === 'undefined' ? undefined : document.body;
			const dialogNode = dialog === null
				|| dialogBody === undefined
				|| dialogBody === null
				|| ReactDOM === null
				|| typeof ReactDOM.createPortal !== 'function'
				? dialog
				: ReactDOM.createPortal(dialog, dialogBody);

			return h('div', { className: 'SessionRecap_board' },
				h('div', { className: 'SessionRecap_boardTitleRow' },
					h('div', { className: 'SessionRecap_boardTitle' }, t('card.board')),
					h('button', {
						type: 'button',
						className: 'SessionRecap_boardToggleAll',
						disabled: visibleGroupKeys.length === 0,
						onClick: toggleAllGroups,
					},
						h('span', { className: 'SessionRecap_chevron', 'aria-hidden': 'true' }, allCollapsed ? '▾' : '▴'),
						h('span', null, allCollapsed ? t('card.board.expandAll') : t('card.board.collapseAll')),
					),
				),
				h('div', { className: 'SessionRecap_boardHint' }, t('card.board.hint')),
				data.degraded === true ? h('div', { className: 'SessionRecap_boardWarn' }, t('card.board.degraded')) : null,
				failure === '' ? null : h('div', { className: 'SessionRecap_boardWarn' }, t('card.board.failed').replace('{error}', failure)),
				h('div', { className: 'SessionRecap_boardToolbar' },
					h('div', { className: 'SessionRecap_boardChips' },
						chip('all', t('card.board.all'), counts.all),
						chip('folded', t('card.board.folded'), counts.folded),
						chip('muted', t('card.board.muted'), counts.muted),
					),
					h('span', { className: 'SessionRecap_boardSpacer' }),
					h('label', { className: 'SessionRecap_boardCheck' },
						h('input', {
							type: 'checkbox',
							checked: showArchived,
							onChange: (event) => setShowArchived(event.target.checked),
						}),
						h('span', null, t('card.board.showArchived')),
					),
					h('button', {
						type: 'button',
						className: 'SessionRecap_boardRestoreAll',
						disabled: busy !== '' || restoreIds.length === 0,
						title: restoreIds.length === 0
							? t('card.board.restoreAllNone')
							: t('card.board.restoreAllTip').replace('{n}', String(restoreIds.length)),
						onClick: askRestoreAll,
					}, busy === 'restore' ? t('card.board.restoring') : t('card.board.restoreAll')),
					h('button', {
						type: 'button',
						className: 'SessionRecap_boardUndoAll',
						disabled: busy !== '' || undoIds.length === 0,
						title: undoIds.length === 0
							? t('card.board.undoAllNone')
							: t('card.board.undoAllTip').replace('{n}', String(undoIds.length)),
						onClick: askUndoAll,
					}, busy === 'undo' ? t('card.board.undoing') : t('card.board.undoAll')),
				),
				h('div', { className: 'SessionRecap_boardList' },
					visibleGroups.length === 0 && (!showArchived || visibleArchived.length === 0)
						? h('div', { className: 'SessionRecap_boardEmpty' },
							t('card.board.empty'),
							undoIds.length === 0
								? null
								: h('div', { className: 'SessionRecap_boardEmptyUndo' }, t('card.board.emptyUndo').replace('{n}', String(undoIds.length))))
						: null,
					visibleGroups.map((group) => {
						const key = groupKey(group);
						const open = !collapsed.has(key);
						const title = group.id === null || group.id === undefined
							? t('card.board.ungrouped')
							: (typeof group.title === 'string' && group.title !== '' ? group.title : t('card.board.ungrouped'));
						return h('div', { key, className: 'SessionRecap_boardGroupWrap' },
							h('button', {
								type: 'button',
								className: 'SessionRecap_boardGroup',
								'aria-expanded': open ? 'true' : 'false',
								onClick: () => toggle(key),
							},
								h('span', { className: 'SessionRecap_chevron' }, open ? '▾' : '▸'),
								h('span', { className: 'SessionRecap_boardGroupName' }, title),
								h('span', { className: 'SessionRecap_boardGroupCount' }, groupCount(group.sessions.length)),
								open ? null : h('span', { className: 'SessionRecap_boardGroupHint' }, t('card.board.collapsed')),
							),
							open
								? h('div', { className: 'SessionRecap_boardGroupBody' },
									group.sessions.map((row) => rowNode(row, false)))
								: null,
						);
					}),
					showArchived && visibleArchived.length > 0
						? h('div', { key: archiveKey, className: 'SessionRecap_boardGroupWrap' },
							h('button', {
								type: 'button',
								className: 'SessionRecap_boardGroup SessionRecap_boardArchiveHead',
								'aria-expanded': archiveOpen ? 'true' : 'false',
								onClick: () => toggle(archiveKey),
							},
								h('span', { className: 'SessionRecap_chevron' }, archiveOpen ? '▾' : '▸'),
								h('span', { className: 'SessionRecap_boardGroupName' }, t('card.board.archived').replace('{n}', String(visibleArchived.length))),
								h('span', { className: 'SessionRecap_boardGroupHint' }, t('card.board.archivedNote')),
							),
							archiveOpen
								? h('div', { className: 'SessionRecap_boardGroupBody' },
									visibleArchived.map((row) => rowNode(row, true)))
								: null,
						)
						: null,
				),
				h('div', { className: 'SessionRecap_boardFoot' }, t('card.board.foot')),
				dialogNode,
			);
		}

		/**
		 * Settings card on the Plugins page. Reads and writes through the host's
		 * own routes; keys never come back, only whether one is stored.
		 */
		/** Finder helpers intentionally search only the title and handwritten text. */
		const memoFindTime = (value) => {
			const time = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
			return Number.isFinite(time) ? time : 0;
		};
		function memoFindRows(sessions, query) {
			const keyword = String(query ?? '').trim().toLocaleLowerCase();
			const rows = [];
			for (const session of Array.isArray(sessions) ? sessions : []) {
				if (typeof session?.sessionId !== 'string' || !session.sessionId) continue;
				const memos = (Array.isArray(session.memos) ? session.memos : []).filter((memo) =>
					typeof memo?.id === 'string' && typeof memo.text === 'string' && memo.text.trim()
					&& Number.isSafeInteger(memo.turn));
				memos.sort((a, b) => memoFindTime(b.at) - memoFindTime(a.at) || b.turn - a.turn || a.id.localeCompare(b.id));
				if (!memos.length) continue;
				const matches = keyword ? memos.filter((memo) => memo.text.toLocaleLowerCase().includes(keyword)) : [];
				const titleMatch = keyword && String(session.title ?? '').toLocaleLowerCase().includes(keyword);
				// Text matches expose every matching turn, never an unrelated latest memo.
				const selected = !keyword ? [memos[0]] : matches.length ? matches : titleMatch ? [memos[0]] : [];
				for (const memo of selected) rows.push({ session, memo });
			}
			return rows.sort((a, b) => memoFindTime(b.memo.at) - memoFindTime(a.memo.at)
				|| a.session.sessionId.localeCompare(b.session.sessionId) || b.memo.turn - a.memo.turn);
		}
		function memoFindSnippet(text, query, limit = 220) {
			const characters = Array.from(String(text ?? ''));
			if (characters.length <= limit) return characters.join('');
			const keyword = String(query ?? '').trim().toLocaleLowerCase();
			const position = keyword ? String(text).toLocaleLowerCase().indexOf(keyword) : -1;
			const matchAt = position < 0 ? 0 : Array.from(String(text).slice(0, position)).length;
			const start = Math.max(0, Math.min(characters.length - limit, matchAt - 55));
			return `${start ? '…' : ''}${characters.slice(start, start + limit).join('')}${start + limit < characters.length ? '…' : ''}`;
		}

		/** One shared read-only finder, mounted only while either entry is open. */
		function MemoFinder(props) {
			const t = typeof props?.t === 'function' ? props.t : (key) => FALLBACK[key] ?? key;
			const [query, setQuery] = React.useState('');
			const [data, setData] = React.useState(null);
			const [failure, setFailure] = React.useState('');
			const [attempt, setAttempt] = React.useState(0);
			const [busy, setBusy] = React.useState(false);
			const [jumpFailure, setJumpFailure] = React.useState('');
			const panel = React.useRef(null);
			const search = React.useRef(null);
			const alive = React.useRef(true);
			const navigating = React.useRef(false);
			const closeRef = React.useRef(props.onClose);
			closeRef.current = props.onClose;

			React.useEffect(() => {
				alive.current = true;
				const previousFocus = typeof document === 'undefined' ? null : document.activeElement;
				search.current?.focus();
				const onKey = (event) => {
                    if (event.isComposing) return;
					if (event.key === 'Escape') {
						event.preventDefault();
						event.stopPropagation();
						event.stopImmediatePropagation();
						closeRef.current?.();
					} else if (event.key === 'Tab') {
						const nodes = Array.from(panel.current?.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex="0"]') ?? []);
						if (!nodes.length) return;
						const first = nodes[0], last = nodes[nodes.length - 1];
						const active = document.activeElement;
						if (!panel.current?.contains(active) || (event.shiftKey ? active === first : active === last)) {
							event.preventDefault();
							(event.shiftKey ? last : first).focus();
						}
					}
				};
				// Capture shields the parent outline's Escape listener as well.
				window.addEventListener('keydown', onKey, true);
				return () => {
					alive.current = false;
					window.removeEventListener('keydown', onKey, true);
					if (previousFocus?.isConnected) previousFocus.focus?.();
				};
			}, []);

			React.useEffect(() => {
				let live = true;
				const controller = new AbortController();
				setData(null);
				setFailure('');
				fetch(MEMO_SEARCH_PATH, { headers: { accept: 'application/json' }, signal: controller.signal })
					.then((response) => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
					.then((body) => {
						if (body?.ok !== true || !Array.isArray(body.sessions)) throw new Error('invalid memo search response');
						if (live) setData({ sessions: body.sessions, degraded: body.degraded === true });
					})
					.catch((error) => { if (live && error?.name !== 'AbortError') setFailure('memo.find.failed'); });
				return () => { live = false; controller.abort(); };
			}, [attempt]);

			const rows = memoFindRows(data?.sessions, query);
			const cannotOpen = (session) => session.navigationUnavailable === true || session.archived !== false;
			const navigate = async ({ session, memo }) => {
				if (navigating.current || cannotOpen(session) || !memoNavigator) return;
				const active = () => alive.current && (typeof props.isActive !== 'function' || props.isActive() !== false);
				if (!active()) return;
				navigating.current = true;
				setBusy(true);
				setJumpFailure('');
				try {
					if (typeof props.beforeNavigate === 'function') {
						let saved = false;
						try { saved = await props.beforeNavigate(); } catch { /* Current drafts remain owned by their editor. */ }
						if (!active()) return;
						if (saved === false) { setJumpFailure('memo.failed'); return; }
					}
					if (!active()) return;
					requestMemoJump(session.sessionId, memo);
					closeRef.current?.();
				} catch {
					if (active()) setJumpFailure('memo.find.navigateFailed');
				} finally {
					navigating.current = false;
					if (alive.current) setBusy(false);
				}
			};

			const content = failure ? h('div', { className: 'SessionRecap_findState', role: 'alert' },
				h('p', null, t(failure)), h('button', { type: 'button', className: 'SessionRecap_findEntry', onClick: () => setAttempt((value) => value + 1) }, t('memo.find.retry')))
				: !data ? h('div', { className: 'SessionRecap_findState', role: 'status' }, t('memo.find.loading'))
				: !rows.length ? h('div', { className: 'SessionRecap_findState', role: 'status' }, t(query.trim() ? 'memo.find.noMatches' : 'memo.find.empty'))
				: rows.map(({ session, memo }) => {
					const time = memoFindTime(memo.at);
					const archived = session.archived === true;
					const unavailable = cannotOpen(session);
					const hint = archived ? 'memo.find.archivedHint' : unavailable ? 'memo.find.sessionUnavailable' : null;
					return h('article', { key: `${session.sessionId}:${memo.id}`, className: 'SessionRecap_findResult' },
						h('div', { className: 'SessionRecap_findMain' },
							h('div', { className: 'SessionRecap_findResultHead' },
								h('span', { className: 'SessionRecap_findResultTitle' }, session.title || t('memo.find.unnamed').replace('{id}', session.sessionId.slice(0, 8))),
								session.workspaceTitle ? h('span', { className: 'SessionRecap_findWorkspace' }, session.workspaceTitle) : null,
								archived ? h('span', { className: 'SessionRecap_findArchived' }, t('memo.find.archived')) : null),
							h('p', { className: 'SessionRecap_findExcerpt' }, memoFindSnippet(memo.text, query)),
							h('div', { className: 'SessionRecap_findMeta' }, h('span', null, t('memo.turn').replace('{n}', String(memo.turn))),
								time ? h('time', { dateTime: new Date(time).toISOString() }, new Date(time).toLocaleString()) : null),
							hint ? h('div', { className: 'SessionRecap_findArchivedHint' }, t(hint)) : null),
						h('button', { type: 'button', className: 'SessionRecap_findVisit', disabled: busy || unavailable || !memoNavigator,
							title: hint ? t(hint) : !memoNavigator ? t('memo.find.navigationUnavailable') : undefined,
							onClick: () => { void navigate({ session, memo }); } }, t(busy ? 'memo.find.navigating' : 'memo.find.visit')));
				});
			const overlay = h('div', { className: 'SessionRecap_findBackdrop',
				onClick: (event) => { event.stopPropagation(); if (event.target === event.currentTarget) closeRef.current?.(); },
				onMouseDown: (event) => event.stopPropagation() },
				h('section', { className: 'SessionRecap_findWindow', ref: panel, role: 'dialog', 'aria-modal': true, 'aria-label': t('memo.find.open') },
					h('header', { className: 'SessionRecap_findHead' }, h('div', null, h('h2', { className: 'SessionRecap_findTitle' }, t('memo.find.open')),
						h('p', { className: 'SessionRecap_findHint' }, t('memo.find.hint'))),
						h('button', { type: 'button', className: 'SessionRecap_findClose', 'aria-label': t('memo.find.close'), onClick: () => closeRef.current?.() }, '×')),
					h('input', { ref: search, className: 'SessionRecap_findSearch', type: 'search', value: query, 'aria-label': t('memo.find.search'),
						placeholder: t('memo.find.placeholder'), onChange: (event) => setQuery(event.target.value) }),
					h('div', { className: 'SessionRecap_findSort' }, h('span', null, t('memo.find.scope')), h('span', null, t('memo.find.sort'))),
					data?.degraded ? h('p', { className: 'SessionRecap_findNotice', role: 'status' }, t('memo.find.degraded')) : null,
					!memoNavigator ? h('p', { className: 'SessionRecap_findNotice', role: 'status' }, t('memo.find.navigationUnavailable')) : null,
					jumpFailure ? h('p', { className: 'SessionRecap_findNotice SessionRecap_findError', role: 'alert' }, t(jumpFailure)) : null,
					h('div', { className: 'SessionRecap_findResults', 'aria-busy': !data && !failure }, content),
					h('footer', { className: 'SessionRecap_findFoot' }, t('memo.find.foot'))));
			return ReactDOM?.createPortal && typeof document !== 'undefined' ? ReactDOM.createPortal(overlay, document.body) : overlay;
		}

		function SettingsCard(props) {
			const t = typeof props?.t === 'function' ? props.t : (key) => FALLBACK[key] ?? key;
			const [form, setForm] = React.useState(null);
			const [failure, setFailure] = React.useState('');
			const [status, setStatus] = React.useState('');
			const [bench, setBench] = React.useState(null);
			const [benchBusy, setBenchBusy] = React.useState(false);
			const [expanded, setExpanded] = React.useState('');
			const [advancedOpen, setAdvancedOpen] = React.useState(props?.initialAdvanced === true);
			const [advStats, setAdvStats] = React.useState(null);
			const alive = React.useRef(true);
			const pendingSave = React.useRef(null);

			/** Queue size and average call time for the collapsed group's summary. */
			const refreshAdvStats = React.useCallback(() => {
				fetch(STATS_PATH, { headers: { accept: 'application/json' } })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
					.then((body) => {
						if (alive.current) setAdvStats(body);
					})
					.catch(() => {});
			}, []);

			React.useEffect(() => {
				alive.current = true;
				refreshAdvStats();
				fetch(SETTINGS_PATH, { headers: { accept: 'application/json' } })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
					.then((data) => {
						if (!alive.current) return;
						if (data?.settings !== undefined) setForm(data.settings);
						else setFailure(t('card.unavailable'));
					})
					.catch((error) => {
						if (alive.current) setFailure(t('card.unavailable') + ' ' + String(error?.message ?? error));
					});
				return () => {
					alive.current = false;
					if (pendingSave.current !== null) {
						window.clearTimeout(pendingSave.current);
						pendingSave.current = null;
					}
				};
			}, [refreshAdvStats]);

			// Append finder state after existing settings hooks to preserve their order.
			const [finderOpen, setFinderOpen] = React.useState(false);

			const save = (patch) => {
				setStatus(t('card.saving'));
				setFailure('');
				return fetch(SETTINGS_PATH, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(patch),
				})
					.then((response) => response.json().then((body) => ({ ok: response.ok, body })))
					.then(({ ok, body }) => {
						if (!alive.current) return false;
						if (!ok || body?.settings === undefined) {
							setStatus(t('card.saveFailed'));
							setFailure(String(body?.error ?? ''));
							return false;
						}
						setForm(body.settings);
						setStatus(t('card.saved'));
						return true;
					})
					.catch((error) => {
						if (!alive.current) return false;
						setStatus(t('card.saveFailed'));
						setFailure(String(error?.message ?? error));
						return false;
					});
			};

			/** Slider drags: paint immediately, write to the host once the hand rests. */
			const saveSoon = (patch) => {
				setForm((previous) => ({ ...previous, ...patch }));
				if (pendingSave.current !== null) window.clearTimeout(pendingSave.current);
				pendingSave.current = window.setTimeout(() => {
					pendingSave.current = null;
					void save(patch);
				}, 350);
			};

			if (failure !== '' && form === null) {
				return h('div', { className: 'SessionRecap_cfg' }, h('div', { className: 'SessionRecap_cfgDesc' }, failure));
			}
			if (form === null) {
				return h('div', { className: 'SessionRecap_cfg' }, h('div', { className: 'SessionRecap_cfgDesc' }, t('card.loading')));
			}

			const update = (patch) => setForm((previous) => ({ ...previous, ...patch }));

			/**
			 * A labelled slider with a live readout. Every numeric setting uses
			 * this, so the card reads the same whether you drag turns, the cap,
			 * the opacity or the font size.
			 */
			const sliderRow = (props) => h(CfgRow, {
				key: props.id,
				title: props.title,
				desc: props.desc,
				control: h('div', { className: 'SessionRecap_slider' },
					h('input', {
						type: 'range',
						className: 'SessionRecap_range',
						min: props.min,
						max: props.max,
						step: props.step,
						value: String(props.value),
						'aria-label': props.title,
						onChange: (event) => props.onInput(Number(event.target.value)),
					}),
					h('span', { className: 'SessionRecap_sliderValue' }, props.readout),
				),
			});

			const own = form.source === 'own';
			const providers = form.providers ?? [];

			/** Persist the queue as a whole; keys are never part of it. */
			const saveProviders = (list) => {
				const payload = list.map((provider) => ({
					id: provider.id,
					preset: provider.preset,
					name: provider.name,
					baseUrl: provider.baseUrl,
					models: provider.models,
				}));
				update({ providers: list });
				return save({ providers: payload });
			};

			const patchProvider = (id, patch) => {
				const list = providers.map((provider) => (provider.id === id ? { ...provider, ...patch } : provider));
				return saveProviders(list);
			};

			const moveProvider = (id, by) => {
				const index = providers.findIndex((provider) => provider.id === id);
				const target = index + by;
				if (index < 0 || target < 0 || target >= providers.length) return;
				const list = [...providers];
				const [provider] = list.splice(index, 1);
				list.splice(target, 0, provider);
				return saveProviders(list);
			};

			const removeProvider = (id) => {
				const list = providers.filter((provider) => provider.id !== id);
				setExpanded('');
				return saveProviders(list);
			};

			const addProvider = () => {
				const id = `p-${Date.now().toString(36)}`;
				const provider = { id, preset: 'custom', name: PRESETS.custom.name, baseUrl: '', models: [], keySet: false };
				setExpanded(id);
				return saveProviders([...providers, provider]);
			};

			const changePreset = (id, value) => {
				const info = PRESETS[value] ?? PRESETS.custom;
				const current = providers.find((provider) => provider.id === id);
				const patch = { preset: value };
				if (info.baseUrl !== '') patch.baseUrl = info.baseUrl;
				if (info.name !== '' && (current === undefined || current.name === PRESETS.custom.name)) patch.name = info.name;
				if (info.models.length > 0 && (current === undefined || current.models.length === 0)) patch.models = [info.models[0]];
				return patchProvider(id, patch);
			};

			const saveKey = (providerId, value) => {
				const key = String(value ?? '').trim();
				if (key === '') return Promise.resolve(false);
				if (!KEY_PATTERN.test(key)) {
					setStatus(t('card.saveFailed'));
					setFailure(t('card.provider.keyInvalid'));
					return Promise.resolve(false);
				}
				return save({ apiKeys: { [providerId]: key } }).then((ok) => {
					if (ok === true) update({ providers: providers.map((provider) => (provider.id === providerId ? { ...provider, keySet: true } : provider)) });
					return ok;
				});
			};

			const runBench = () => {
				setBenchBusy(true);
				setBench(null);
				fetch(BENCH_PATH, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{}',
				})
					.then((response) => response.json())
					.then((body) => {
						if (!alive.current) return;
						setBench(Array.isArray(body?.rows) ? body.rows : []);
						if (typeof body?.error === 'string' && body.error !== '') setFailure(body.error);
					})
					.catch((error) => {
						if (alive.current) setFailure(String(error?.message ?? error));
					})
					.then(() => {
						if (alive.current) setBenchBusy(false);
					});
			};

			const promote = (row) => {
				const index = providers.findIndex((provider) => provider.id === row.provider);
				if (index < 0) return;
				const list = providers.map((provider) => ({ ...provider, models: [...(provider.models ?? [])] }));
				const [provider] = list.splice(index, 1);
				provider.models = [row.model, ...provider.models.filter((model) => model !== row.model)];
				list.unshift(provider);
				return saveProviders(list);
			};

			const fastest = bench === null || bench.length === 0 ? undefined : bench.find((row) => row.ok)?.ms;
			const firstProviders = h('div', { className: 'SessionRecap_providers' },
				providers.length === 0 ? h('div', { className: 'SessionRecap_cfgDesc' }, t('card.providers.empty')) : null,
				providers.map((provider, index) => h(ProviderRow, {
					key: provider.id,
					t,
					provider,
					first: index === 0,
					last: index === providers.length - 1,
					initialOpen: expanded === provider.id,
					onMove: (by) => moveProvider(provider.id, by),
					onRemove: () => removeProvider(provider.id),
					onPreset: (value) => changePreset(provider.id, value),
					onPatch: (patch) => patchProvider(provider.id, patch),
					onKey: (value) => saveKey(provider.id, value),
				})),
				h('div', null, h('button', { type: 'button', className: 'SessionRecap_btn', disabled: providers.length >= 8, onClick: addProvider }, `+ ${t('card.provider.add')}`)),
			);

			// Upkeep rather than everyday knobs: the queue, the speed test and the
			// stats panel share one collapsed group. Each row keeps its old shape;
			// only its home changes.
			const advancedRows = [];
			if (own) {
				advancedRows.push(h(CfgRow, {
					key: 'providers',
					title: t('card.providers'),
					desc: t('card.providers.hint'),
					children: firstProviders,
				}));
				advancedRows.push(h(CfgRow, {
					key: 'bench',
					title: t('card.bench'),
					desc: t('card.bench.hint'),
					control: h('button', { type: 'button', className: 'SessionRecap_btn', disabled: benchBusy, onClick: runBench },
						benchBusy ? t('card.bench.running') : t('card.bench.run')),
					children: h(BenchTable, { t, rows: bench, fastest, onPromote: promote }),
				}));
			}
			advancedRows.push(h(Diagnostics, { key: 'diag', t, settings: form }));

			// The summary is what the collapsed row is worth opening for: how many
			// providers and how slow a call has been this run. Stats is a host read
			// route, so refreshing it costs nothing.
			const advCalls = (advStats?.totals ?? []).reduce((sum, row) => sum + (Number(row.calls) || 0), 0);
			const advMs = advCalls === 0
				? null
				: Math.round((advStats?.totals ?? []).reduce((sum, row) => sum + (Number(row.totalMs) || 0), 0) / advCalls);
			const advSpeed = advMs === null ? '' : advMs >= 1000 ? `${(advMs / 1000).toFixed(1)}s` : `${advMs}ms`;
			const advMeta = own
				? [
					providers.length === 0
						? t('card.adv.noProviders')
						: t('card.adv.providers').replace('{n}', String(providers.length)),
					advSpeed === '' ? null : t('card.adv.avg').replace('{s}', advSpeed),
				].filter((part) => part !== null).join(' · ')
				: '';
			const advanced = h('div', { key: 'advanced', className: 'SessionRecap_adv', 'data-open': advancedOpen ? 'true' : undefined },
				h('button', {
					type: 'button',
					className: 'SessionRecap_advHead',
					'aria-expanded': advancedOpen ? 'true' : 'false',
					onClick: () => {
						// Closing is the moment the summary should catch up with a
						// speed test or with cleared counters.
						if (advancedOpen) refreshAdvStats();
						setAdvancedOpen((value) => !value);
					},
				},
					h('span', { className: 'SessionRecap_chevron' }, advancedOpen ? '▾' : '▸'),
					h('span', { className: 'SessionRecap_advTitle' }, t('card.adv')),
					h('span', { className: 'SessionRecap_advSub' }, own ? t('card.adv.sub') : t('card.adv.subSession')),
					advMeta === '' ? null : h('span', { className: 'SessionRecap_advMeta' }, advMeta),
				),
				advancedOpen ? h('div', { className: 'SessionRecap_advBody' }, advancedRows) : null,
			);

			const rows = [
				h(CfgRow, {
					key: 'enabled',
					title: t('card.enabled'),
					desc: t('card.enabled.hint'),
					control: h('input', {
						type: 'checkbox',
						className: 'SessionRecap_switch',
						checked: form.enabled === true,
						onChange: (event) => {
							update({ enabled: event.target.checked });
							void save({ enabled: event.target.checked });
						},
					}),
				}),
				h(CfgRow, {
					key: 'source',
					title: t('card.source'),
					desc: t('card.source.hint'),
					control: h('div', { className: 'SessionRecap_seg', role: 'radiogroup', 'aria-label': t('card.source') },
						['session', 'own'].map((value) => h('button', {
							key: value,
							type: 'button',
							role: 'radio',
							className: 'SessionRecap_segBtn',
							'aria-checked': form.source === value,
							'data-active': form.source === value ? 'true' : undefined,
							onClick: () => {
								update({ source: value });
								void save({ source: value });
							},
						}, t(`card.source.${value}`))),
					),
				}),
				h(CfgRow, {
					key: 'mode',
					title: t('card.mode'),
					desc: t('card.mode.hint'),
					control: h(SelectPicker, {
						value: form.mode ?? 'progress',
						options: MODE_ORDER.map((value) => ({ value, label: t(`card.mode.${value}`) })),
						onPick: (value) => {
							update({ mode: value });
							void save({ mode: value });
						},
					}),
				}),
			];

			rows.push(sliderRow({
				id: 'maxChars',
				title: t('card.maxChars'),
				desc: t('card.maxChars.hint'),
				min: 20,
				max: 80,
				step: 5,
				value: form.maxChars ?? 30,
				readout: t('card.readout.chars').replace('{cap}', String(form.maxChars ?? 30)),
				onInput: (value) => saveSoon({ maxChars: value }),
			}));

			rows.push(sliderRow({
				id: 'turns',
				title: t('card.turns'),
				desc: t('card.turns.hint'),
				min: 1,
				max: 6,
				step: 1,
				value: form.turns ?? 2,
				readout: t('card.readout.turns').replace('{turns}', String(form.turns ?? 2)),
				onInput: (value) => saveSoon({ turns: value }),
			}));

			// Backfill batch size: the same setting the outline's plan slider edits,
			// so the call count is chosen once and applies everywhere.
			const batchIndex = Math.max(0, BATCH_STOPS.findIndex((stop) => stop === (form.batchSize ?? 3)));
			rows.push(sliderRow({
				id: 'batchSize',
				title: t('card.batch'),
				desc: t('card.batch.hint'),
				min: 0,
				max: BATCH_STOPS.length - 1,
				step: 1,
				value: batchIndex < 0 ? 2 : batchIndex,
				readout: (form.batchSize ?? 3) === 'all'
					? t('card.batch.all')
					: t('card.readout.batch').replace('{n}', String(form.batchSize ?? 3)),
				onInput: (value) => saveSoon({ batchSize: BATCH_STOPS[value] ?? 3 }),
			}));

			// Appearance: how the line itself is drawn. The card is themed by the
			// host's color tokens, so light/dark follow automatically.
			rows.push(sliderRow({
				id: 'opacity',
				title: t('card.opacity'),
				desc: t('card.opacity.hint'),
				min: 10,
				max: 100,
				step: 5,
				value: Math.round((form.opacity ?? 1) * 100),
				readout: `${Math.round((form.opacity ?? 1) * 100)}%`,
				onInput: (value) => saveSoon({ opacity: value / 100 }),
			}));
			rows.push(sliderRow({
				id: 'fontSize',
				title: t('card.fontSize'),
				desc: t('card.fontSize.hint'),
				min: 0,
				max: 2,
				step: 1,
				value: FONT_ORDER.indexOf(form.fontSize ?? 'normal') < 0 ? 1 : FONT_ORDER.indexOf(form.fontSize),
				readout: t('card.readout.font').replace('{size}', t(`card.fontSize.${form.fontSize ?? 'normal'}`)),
				onInput: (value) => saveSoon({ fontSize: FONT_ORDER[value] ?? 'normal' }),
			}));
			rows.push(h(CfgRow, {
				key: 'showLabel',
				title: t('card.showLabel'),
				desc: t('card.showLabel.hint'),
				control: h('input', {
					type: 'checkbox',
					className: 'SessionRecap_switch',
					checked: form.showLabel !== false,
					onChange: (event) => {
						update({ showLabel: event.target.checked });
						void save({ showLabel: event.target.checked });
					},
				}),
			}));

            // Keep one settings page. Memos have their own visible group and
            // sample, independent of recap mode, length and label visibility.
            rows.push(h('section', { key: 'memoSettings', className: 'SessionRecap_settingsMemoGroup', 'aria-label': t('card.settingsMemo.title') },
                h('div', { className: 'SessionRecap_findSettingsHead' },
                    h('div', null,
                        h('h3', { className: 'SessionRecap_settingsMemoTitle' }, t('card.settingsMemo.title')),
                        h('div', { className: 'SessionRecap_cfgDesc' }, t('card.settingsMemo.hint'))),
                    h('button', { type: 'button', className: 'SessionRecap_findEntry', onClick: () => setFinderOpen(true) }, t('memo.find.open'))),
                h(CfgRow, {
                    key: 'showMemoLabel', title: t('card.showMemoLabel'), desc: t('card.showMemoLabel.hint'),
                    control: h('input', { type: 'checkbox', className: 'SessionRecap_switch', checked: form.showMemoLabel !== false,
                        onChange: (event) => { update({ showMemoLabel: event.target.checked }); void save({ showMemoLabel: event.target.checked }); } }),
                }),
                h('div', { className: 'SessionRecap_settingsMemoPreview' },
                    h('div', { className: 'SessionRecap_previewHint' }, t('card.settingsMemo.preview')),
                    h('div', {
                        className: 'SessionRecap_band', role: 'note', 'aria-label': t('card.settingsMemo.preview'),
                        style: { fontSize: `${LINE_FONT_PX[form.fontSize] ?? 13}px`, '--SessionRecap_alpha': String(form.opacity ?? 1) },
                    },
                        h('div', { className: 'SessionRecap_memoRow' },
                            form.showMemoLabel !== false ? h('span', { className: 'SessionRecap_label' }, t('memo.label')) : null,
                            h('span', { className: 'SessionRecap_memoLatest' }, t('card.settingsMemo.sample')),
                        ),
                    ),
                ),
            ));

			// One collapsed group carries the queue, the speed test and diagnostics;
			// batch size and price stay outside because they are single rows people
			// look for directly.
			rows.push(advanced);

			// The line only shows on the conversation page, so the settings page
			// draws the same component with the values being edited: the style
			// sliders change it here first, the mode picks which sample line is
			// shown, and the cap cuts that sample — a too-short cap is visible
			// before it costs a model call.
			const previewMode = MODE_ORDER.indexOf(form.mode) < 0 ? 'progress' : form.mode;
			const previewFull = t(`card.preview.text.${previewMode}`);
			const previewCap = Number(form.maxChars) > 0 ? Number(form.maxChars) : 30;
			const previewChars = Array.from(previewFull);
			const previewText = previewChars.length > previewCap
				? `${previewChars.slice(0, previewCap).join('')}…`
				: previewFull;
			const previewReadout = t('card.preview.readout')
				.replace('{n}', String(previewChars.length))
				.replace('{cap}', String(previewCap))
				.replace('{turns}', String(form.turns ?? 2));

			const memoSettingsIndex = rows.findIndex((row) => row.props?.className === 'SessionRecap_settingsMemoGroup');
			rows.splice(memoSettingsIndex < 0 ? rows.length : memoSettingsIndex, 0, h('div', { key: 'preview', className: 'SessionRecap_preview' },
				h('div', { className: 'SessionRecap_previewHint' }, t('card.preview')),
				h('div', {
					className: 'SessionRecap_card SessionRecap_previewCard',
					role: 'note',
					style: {
						fontSize: `${LINE_FONT_PX[form.fontSize] ?? 13}px`,
						'--SessionRecap_alpha': String(form.opacity ?? 1),
					},
				},
					h('span', { className: 'SessionRecap_body' },
						form.showLabel !== false ? h('span', { className: 'SessionRecap_label' }, t('recap.label')) : null,
						h('span', { className: 'SessionRecap_text' }, previewText),
					),
				),
				h('div', { className: 'SessionRecap_previewHint' }, previewReadout),
			));

			// A default, not a per-conversation switch: it sits above the board
			// because that section owns opening and closing conversations.
			rows.push(h(CfgRow, {
				key: 'scheduledMuted',
				title: t('card.scheduledMuted'),
				desc: t('card.scheduledMuted.hint'),
				control: h('input', {
					type: 'checkbox',
					className: 'SessionRecap_switch',
					checked: form.scheduledMuted !== false,
					onChange: (event) => {
						update({ scheduledMuted: event.target.checked });
						void save({ scheduledMuted: event.target.checked });
					},
				}),
			}));

			// The board reads its own route and owns its own filter/fold state,
			// so restoring a conversation never re-renders the settings form.
			rows.push(h(SessionBoard, {
				key: 'board',
				t,
				initialData: props?.initialBoard,
				initialView: props?.initialBoardView,
			}));

			return h('div', { className: 'SessionRecap_cfg' },
				rows,
				h('div', { className: 'SessionRecap_status' }, status === '' ? (failure === '' ? '' : failure) : status),
				finderOpen ? h(MemoFinder, { t, onClose: () => setFinderOpen(false) }) : null,
			);
		}

		/** Official uiWorkspace service owns Session navigation; never synthesize URLs. */
		const inject = ['slots', 'locale', 'uiWorkspace'];

		function apply(ctx) {
			ctx.effect(() => {
				const navigator = ctx.uiWorkspace;
				memoNavigator = navigator;
				return () => {
					if (memoNavigator === navigator) {
						memoNavigator = null;
						pendingMemoJump = null;
						memoJumpListeners.clear();
					}
				};
			}, 'sticky-recap: memo navigation');
			ctx.effect(() => installStyles(), 'sticky-recap: styles');
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'sticky-recap: dictionaries');
			ctx.slots.inject('conversation.input.dock', () =>
				ctx.slots.register({
					name: 'conversation.input.dock',
					id: 'sticky-recap',
					order: 5,
					locale: NS,
				}, ResumeCard));
			// The Plugins page keys a bundle's own configuration card by the
			// bundle's package name.
			ctx.slots.inject('plugins.bundle.config', () =>
				ctx.slots.register({
					name: 'plugins.bundle.config',
					key: 'dsh-sticky-recap',
					locale: NS,
				}, SettingsCard));
		}

		exports.inject = inject;
		exports.apply = apply;
		return module.exports;
	},
});
