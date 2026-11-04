/**
 * dsh-cost-meter client half.
 *
 * Hand-written DSH browser bundle (no build step): it registers one
 * __ModuleLoader__ factory, whose exports are the Cordis plugin mounted as a
 * dynamic client package (see package.json "dsh.client"). The plugin replaces
 * the composer usage pill with a token+cost pill, augments every turn's usage
 * action/dialog with its CNY cost, and adds a compact-mode per-turn cost chip.
 *
 * Contract: DESIGN.md sections 1, 4, 4.5, 5.1 and 6. No network requests other
 * than the /dsh-cost-meter/status diagnostics POSTs, no session writes, and no
 * changes to DSH-owned markup beyond the documented augmentations.
 */
window.__ModuleLoader__.load({ id: 'dsh-cost-meter', factory: (require) => {
	var module = { exports: {} };
	var exports = module.exports;

	/** Locale namespace owned by this plugin. */
	var NS = 'dsh-cost-meter';
	/** Version reported to the host status file. */
	var VERSION = '0.2.0';
	/** Plugin name exposed to the Cordis loader. */
	var PLUGIN_NAME = 'dsh-cost-meter-client';

	// ---------------------------------------------------------------------------
	// Module table requires (defensive: a missing module must not blank the app).
	// ---------------------------------------------------------------------------

	var React = null;
	var reactDom = null;
	var primitives = null;
	var primitivesOk = false;

	try {
		React = require('react');
	} catch (error) {
		React = null;
	}

	try {
		reactDom = require('react-dom');
	} catch (error) {
		reactDom = null;
	}

	try {
		primitives = require('@deepseek-ai/dsh-client-ui-primitives');
		primitivesOk = primitives !== null && typeof primitives === 'object';
	} catch (error) {
		primitives = null;
		primitivesOk = false;
	}

	// ---------------------------------------------------------------------------
	// Small utilities.
	// ---------------------------------------------------------------------------

	var warnedKeys = Object.create(null);

	/** Warn once per key; console methods themselves may be unavailable. */
	function warnOnce(key, message, error) {
		if (warnedKeys[key]) return;
		warnedKeys[key] = true;
		try {
			console.warn('[dsh-cost-meter] ' + message, error === undefined ? '' : error);
		} catch (ignored) {}
	}

	/** True for a finite number in any realm representation. */
	function isFiniteNumber(value) {
		return typeof value === 'number' && value === value && value !== Infinity && value !== -Infinity;
	}

	/** Coerce a value to a finite number, defaulting to zero. */
	function safeNumber(value) {
		return isFiniteNumber(value) ? value : 0;
	}

	/** Extract a readable message from an unknown thrown value. */
	function messageOf(error) {
		try {
			if (error && typeof error.message === 'string') return error.message;
			return String(error);
		} catch (ignored) {
			return 'unknown error';
		}
	}

	// ---------------------------------------------------------------------------
	// Formatting helpers (DESIGN 4.4).
	// ---------------------------------------------------------------------------

	/**
	 * Round a number to a fixed number of decimals, normalizing the binary
	 * representation first so values like 6.005 round the way people expect.
	 */
	function roundDecimal(value, digits) {
		if (!isFiniteNumber(value)) return 0;
		var scale = Math.pow(10, digits);
		var scaled = value * scale;
		if (isFiniteNumber(scaled)) scaled = Number(scaled.toPrecision(15));
		return Math.round(scaled) / scale;
	}

	/** CNY money text: 2/3/4 decimals by magnitude, at least 2 kept. */
	function formatMoney(value) {
		var amount = isFiniteNumber(value) ? value : 0;
		if (amount < 0) amount = 0;
		var digits = amount >= 1 ? 2 : amount >= 0.1 ? 3 : 4;
		var text = roundDecimal(amount, digits).toFixed(digits);
		var dot = text.indexOf('.');
		if (dot !== -1) {
			while (text.length - 1 - dot > 2) {
				if (text.charAt(text.length - 1) !== '0') break;
				text = text.slice(0, -1);
			}
		}
		return '¥' + text;
	}

	/** Compact token count: 517 / 12.2K / 517K / 1.2M (DSH formatTokens semantics). */
	function formatTokensCompact(value) {
		var count = isFiniteNumber(value) ? value : 0;
		if (count < 0) count = 0;
		if (count < 1000) return String(count);
		var scaled = count < 1000000 ? count / 1000 : count / 1000000;
		var unit = count < 1000000 ? 'K' : 'M';
		var rounded = scaled >= 100 ? String(Math.round(scaled)) : String(Math.round(scaled * 10) / 10);
		return rounded + unit;
	}

	/** Exact token count with thousands separators. */
	function formatTokensExact(value) {
		var count = isFiniteNumber(value) ? Math.round(value) : 0;
		var negative = count < 0;
		var digits = String(Math.abs(count));
		var groups = [];
		for (var end = digits.length; end > 0; end -= 3) {
			groups.unshift(digits.slice(Math.max(0, end - 3), end));
		}
		return (negative ? '-' : '') + groups.join(',');
	}

	/** Cache-hit ratio as percent text (integer when possible, else one decimal). */
	function formatPercent(ratio) {
		if (!isFiniteNumber(ratio)) return null;
		var clamped = ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
		var percent = roundDecimal(clamped * 100, 1);
		if (Math.abs(percent - Math.round(percent)) < 0.000000001) return String(Math.round(percent));
		return percent.toFixed(1);
	}

	/** Price-per-million-token text without needless trailing zeros. */
	function formatRateNumber(value) {
		var amount = isFiniteNumber(value) ? value : 0;
		var text = roundDecimal(amount, 4).toFixed(4);
		while (text.charAt(text.length - 1) === '0') text = text.slice(0, -1);
		if (text.charAt(text.length - 1) === '.') text = text.slice(0, -1);
		return text;
	}

	// ---------------------------------------------------------------------------
	// Locale.
	// ---------------------------------------------------------------------------

	var ZH = {
		'usage.tokens': '{count} tok',
		'usage.cost': '费用',
		'usage.turnCost': '本轮费用',
		'usage.sessionTotal': '会话累计',
		'usage.billing': '计费时段',
		'usage.peak': '高峰',
		'usage.valley': '空闲',
		'usage.mixed': '高峰/空闲混合',
		'usage.now': '当前',
		'usage.cacheHit': '缓存命中',
		'usage.input': '未缓存输入',
		'usage.cacheRead': '缓存读取',
		'usage.cacheWrite': '缓存写入',
		'usage.output': '输出',
		'usage.dialogTitle': '用量与费用',
		'usage.modelCosts': '模型费用明细',
		'usage.estimated': '金额按官方价目估算，仅供参考',
		'usage.fallbackNote': '按 Flash 价目估算',
		'usage.rates': '谷 {hit}/{miss}/{out} · 峰 {peakHit}/{peakMiss}/{peakOut} 元/M',
		'usage.ratesHint': '依次为：缓存命中/未命中输入/输出',
		'usage.roundNote': '第 {turn} 轮',
		'usage.subagents': '子智能体',
		'usage.subagentCost': '子智能体费用',
		'usage.subagentNone': '无子智能体',
		'usage.subagentLoading': '正在统计子智能体费用…',
		'usage.subagentError': '子智能体费用获取失败',
		'usage.grandTotal': '合计（主会话 + 子智能体）'
	};

	var EN = {
		'usage.tokens': '{count} tok',
		'usage.cost': 'Cost',
		'usage.turnCost': 'Turn cost',
		'usage.sessionTotal': 'Session total',
		'usage.billing': 'Billing period',
		'usage.peak': 'Peak',
		'usage.valley': 'Off-peak',
		'usage.mixed': 'Peak/off-peak mixed',
		'usage.now': 'Now',
		'usage.cacheHit': 'Cache hit',
		'usage.input': 'Uncached input',
		'usage.cacheRead': 'Cache read',
		'usage.cacheWrite': 'Cache write',
		'usage.output': 'Output',
		'usage.dialogTitle': 'Usage & cost',
		'usage.modelCosts': 'Cost by model',
		'usage.estimated': 'Estimated from official pricing; for reference only',
		'usage.fallbackNote': 'Estimated with Flash pricing',
		'usage.rates': 'off-peak {hit}/{miss}/{out} · peak {peakHit}/{peakMiss}/{peakOut} CNY/M',
		'usage.ratesHint': 'cache hit / uncached input / output',
		'usage.roundNote': 'Turn {turn}',
		'usage.subagents': 'Subagents',
		'usage.subagentCost': 'Subagent cost',
		'usage.subagentNone': 'No subagents',
		'usage.subagentLoading': 'Collecting subagent cost…',
		'usage.subagentError': 'Failed to load subagent cost',
		'usage.grandTotal': 'Total (session + subagents)'
	};

	/** Current active locale id, mirrored from ctx.locale for number typography. */
	var activeLocaleId = 'en';

	/** Minimal {name} interpolation used only when ctx.locale is unavailable. */
	function fallbackTranslate(key, params) {
		var template = ZH[key] !== undefined ? ZH[key] : key;
		if (!params) return template;
		var result = '';
		var index = 0;
		while (index < template.length) {
			var open = template.indexOf('{', index);
			if (open === -1) {
				result += template.slice(index);
				break;
			}
			var close = template.indexOf('}', open);
			if (close === -1) {
				result += template.slice(index);
				break;
			}
			result += template.slice(index, open);
			var name = template.slice(open + 1, close);
			result += Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : template.slice(open, close + 1);
			index = close + 1;
		}
		return result;
	}

	/** Resolve the slot-provided translate seat, falling back to the zh dictionary. */
	function resolveTranslate(props) {
		try {
			if (props && typeof props.t === 'function') return props.t;
		} catch (ignored) {}
		return fallbackTranslate;
	}

	/** Chinese copy uses full-width parentheses; English uses ASCII ones. */
	function parenWrap(text) {
		return activeLocaleId === 'zh' ? '（' + text + '）' : ' (' + text + ')';
	}

	/** Localized peak / valley / mixed label. */
	function periodLabel(t, peak, mixed) {
		if (mixed) return t('usage.mixed');
		return peak ? t('usage.peak') : t('usage.valley');
	}

	// ---------------------------------------------------------------------------
	// Pricing helpers (client mirror of DESIGN 3.4; the wire rules win).
	// ---------------------------------------------------------------------------

	/**
	 * Peak/off-peak decision for one instant using the host-provided rules.
	 * Beijing time is UTC+8; weekends (after the valley cutoff) and statutory
	 * holidays are off-peak regardless of hour.
	 */
	function isPeakAt(timeMs, pricing) {
		if (!isFiniteNumber(timeMs)) return false;
		var rules = pricing && typeof pricing === 'object' ? pricing : {};
		var peakHours = Array.isArray(rules.peakHours) && rules.peakHours.length > 0 ? rules.peakHours : [[9, 12], [14, 18]];
		var beijing = new Date(timeMs + 8 * 3600000);
		var dayOfWeek = beijing.getUTCDay();
		var weekendValley = rules.weekendValley !== false;
		var weekendFrom = isFiniteNumber(rules.weekendValleyFrom) ? rules.weekendValleyFrom : -Infinity;
		if (weekendValley && timeMs >= weekendFrom && (dayOfWeek === 0 || dayOfWeek === 6)) return false;
		var holidays = Array.isArray(rules.holidays) ? rules.holidays : [];
		if (holidays.length > 0) {
			var dateKey = beijing.toISOString().slice(0, 10);
			if (holidays.indexOf(dateKey) !== -1) return false;
		}
		var hour = beijing.getUTCHours();
		for (var index = 0; index < peakHours.length; index += 1) {
			var range = peakHours[index];
			if (!Array.isArray(range) || range.length < 2) continue;
			if (hour >= range[0] && hour < range[1]) return true;
		}
		return false;
	}

	/** Exact or normalized model key inside pricing.models, else null. */
	function findModelKey(models, model) {
		if (!models || typeof models !== 'object') return null;
		var name = model === undefined || model === null ? '' : String(model);
		if (name === '') return null;
		if (Object.prototype.hasOwnProperty.call(models, name)) return name;
		var lower = name.toLowerCase();
		var keys = Object.keys(models);
		for (var index = 0; index < keys.length; index += 1) {
			if (keys[index].toLowerCase() === lower) return keys[index];
		}
		var sorted = keys.slice().sort(function (left, right) { return right.length - left.length; });
		for (var sortedIndex = 0; sortedIndex < sorted.length; sortedIndex += 1) {
			var key = sorted[sortedIndex];
			if (key !== '' && lower.indexOf(key.toLowerCase()) !== -1) return key;
		}
		return null;
	}

	/**
	 * Resolve one model's price buckets from the wire pricing view.
	 * @returns {{ known: boolean, price: object|null, key: string|null }}
	 */
	function modelPriceFor(pricing, model) {
		var rules = pricing && typeof pricing === 'object' ? pricing : {};
		var models = rules.models && typeof rules.models === 'object' ? rules.models : null;
		if (!models) return { known: false, price: null, key: null };
		var key = findModelKey(models, model);
		if (key !== null) return { known: true, price: models[key], key: key };
		var fallbackKey = findModelKey(models, typeof rules.fallback === 'string' ? rules.fallback : '');
		if (fallbackKey !== null) return { known: false, price: models[fallbackKey], key: fallbackKey };
		var keys = Object.keys(models);
		if (keys.length > 0) return { known: false, price: models[keys[0]], key: keys[0] };
		return { known: false, price: null, key: null };
	}

	/** Localized "off-peak a/b/c · peak d/e/f CNY/M" line for one model. */
	function ratesTextFor(t, pricing, model) {
		try {
			var resolved = modelPriceFor(pricing, model);
			var price = resolved.price;
			if (!price || typeof price !== 'object') return '';
			var hit = Array.isArray(price.hit) ? price.hit : [];
			var miss = Array.isArray(price.miss) ? price.miss : [];
			var out = Array.isArray(price.out) ? price.out : [];
			return t('usage.rates', {
				hit: formatRateNumber(hit[0]),
				miss: formatRateNumber(miss[0]),
				out: formatRateNumber(out[0]),
				peakHit: formatRateNumber(hit[1]),
				peakMiss: formatRateNumber(miss[1]),
				peakOut: formatRateNumber(out[1])
			});
		} catch (error) {
			return '';
		}
	}

	// ---------------------------------------------------------------------------
	// Token-usage projection helpers (dsh-token-meter fields).
	// ---------------------------------------------------------------------------

	/** Sum every billed input bucket plus output; null when no projection. */
	function tokenUsageTotal(usage) {
		if (!usage || typeof usage !== 'object') return null;
		return safeNumber(usage.uncachedInputTokens) + safeNumber(usage.cacheReadTokens) + safeNumber(usage.cacheWriteTokens) + safeNumber(usage.outputTokens);
	}

	/** Cache-read share of every prompt-side bucket; null without prompt input. */
	function tokenUsageCacheRatio(usage) {
		if (!usage || typeof usage !== 'object') return null;
		var denominator = safeNumber(usage.uncachedInputTokens) + safeNumber(usage.cacheReadTokens) + safeNumber(usage.cacheWriteTokens);
		if (denominator <= 0) return null;
		return safeNumber(usage.cacheReadTokens) / denominator;
	}

	// ---------------------------------------------------------------------------
	// usageCost projection helpers (DESIGN 3.3 wire view).
	// ---------------------------------------------------------------------------

	/** Session total cost in CNY, or null when the projection is absent. */
	function costTotalValue(cost) {
		if (!cost || typeof cost !== 'object') return null;
		if (cost.total && isFiniteNumber(cost.total.cost)) return cost.total.cost;
		if (isFiniteNumber(cost.cost)) return cost.cost;
		return null;
	}

	/** Session total token count from the wire view, or null. */
	function costTokenTotal(cost) {
		if (!cost || !cost.total || typeof cost.total !== 'object') return null;
		if (isFiniteNumber(cost.total.tokens)) return cost.total.tokens;
		if (!isFiniteNumber(cost.total.input) && !isFiniteNumber(cost.total.cacheRead) && !isFiniteNumber(cost.total.cacheWrite) && !isFiniteNumber(cost.total.output)) return null;
		return safeNumber(cost.total.input) + safeNumber(cost.total.cacheRead) + safeNumber(cost.total.cacheWrite) + safeNumber(cost.total.output);
	}

	/** Session cache-read share from the wire view, or null. */
	function costCacheRatio(cost) {
		if (!cost || !cost.total || typeof cost.total !== 'object') return null;
		var denominator = safeNumber(cost.total.input) + safeNumber(cost.total.cacheRead) + safeNumber(cost.total.cacheWrite);
		if (denominator <= 0) return null;
		return safeNumber(cost.total.cacheRead) / denominator;
	}

	/** Model with the largest recorded spend; used for the rate line fallback. */
	function dominantModel(cost) {
		try {
			if (cost && Array.isArray(cost.models) && cost.models.length > 0) {
				var first = cost.models[0];
				if (first && typeof first.model === 'string' && first.model !== '') return first.model;
			}
			if (cost && cost.pricing && typeof cost.pricing.fallback === 'string') return cost.pricing.fallback;
		} catch (error) {}
		return '';
	}

	// ---------------------------------------------------------------------------
	// Module-level state shared between React entries and the DOM observer.
	// ---------------------------------------------------------------------------

	/** turn number -> localized augmentation payload for that turn. */
	var turnCostMap = new Map();
	/** Latest pricing rules seen on the wire (DOM refresh needs no React props). */
	var latestPricing = null;
	/** Module-level MutationObserver installed by apply; restored after refreshes. */
	var domObserver = null;
	var domObserveTarget = null;
	/** rAF batching flag for DOM refreshes. */
	var refreshScheduled = false;
	/** Diagnostics kinds already posted to /dsh-cost-meter/status. */
	var diagnosticsSent = Object.create(null);
	/** turn -> inline cost text already reported once (DOM augmentation proof). */
	var inlineReported = Object.create(null);
	/** pill label change reports (first few updates are posted as evidence). */
	var pillUpdateReports = 0;
	/** Registration ledger posted with client-active. */
	var registrations = [];
	/** Registration failures posted with client-active. */
	var registrationErrors = [];

	// ---------------------------------------------------------------------------
	// Diagnostics POSTs (DESIGN 5.1). Every call is fire-and-forget and silent.
	// ---------------------------------------------------------------------------

	/** POST one JSON body to the host status route; never throws, never rejects. */
	function postStatus(kind, payload) {
		try {
			if (typeof fetch !== 'function') return;
			var body = { kind: kind };
			if (payload && typeof payload === 'object') {
				for (var key in payload) {
					if (Object.prototype.hasOwnProperty.call(payload, key)) body[key] = payload[key];
				}
			}
			var request = fetch('/dsh-cost-meter/status', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			if (request && typeof request.catch === 'function') request.catch(function () {});
		} catch (error) {
			warnOnce('status-post', 'status POST failed (ignored)', error);
		}
	}

	/** POST once per kind for the lifetime of this bundle materialization. */
	function postStatusOnce(kind, payload) {
		if (diagnosticsSent[kind]) return;
		diagnosticsSent[kind] = true;
		postStatus(kind, payload);
	}

	// ---------------------------------------------------------------------------
	// performanceUsage observable: mirrors ui-chat's PerformanceUsagePolicy,
	// reading the 'ui-chat' configForms namespace when it can be reached.
	// ---------------------------------------------------------------------------

	/**
	 * Build the observable the slot registrations expose as usePerformanceUsage.
	 * Defaults to 'detailed' and adopts 'ui-chat' performanceUsage whenever the
	 * configForms service becomes reachable (apply retries once per 500ms).
	 */
	function createPerformanceUsage(ctx) {
		var listeners = [];
		var mode = 'detailed';
		var host = null;
		var unsubscribeHost = null;
		var attached = false;

		function notify() {
			var copy = listeners.slice();
			for (var index = 0; index < copy.length; index += 1) {
				try {
					copy[index]();
				} catch (error) {
					warnOnce('perf-listener', 'performanceUsage listener failed', error);
				}
			}
		}

		function setMode(next) {
			if (next !== 'compact' && next !== 'detailed') return;
			if (next === mode) return;
			mode = next;
			notify();
		}

		function adopt() {
			try {
				if (!host) return;
				var snapshot = host.getSnapshot();
				var accepted = snapshot && snapshot.value ? snapshot.value.performanceUsage : undefined;
				if (accepted === 'compact' || accepted === 'detailed') setMode(accepted);
			} catch (error) {
				warnOnce('perf-adopt', 'reading ui-chat performanceUsage failed', error);
			}
		}

		var store = {
			getSnapshot: function () { return mode; },
			subscribe: function (listener) {
				if (typeof listener !== 'function') return function () {};
				listeners.push(listener);
				return function () {
					var index = listeners.indexOf(listener);
					if (index !== -1) listeners.splice(index, 1);
				};
			}
		};

		/** Try to adopt the live configForms source; true once a subscription exists. */
		function attach() {
			if (attached) return true;
			try {
				var configForms = ctx && typeof ctx.get === 'function' ? ctx.get('configForms') : undefined;
				if (!configForms || typeof configForms.get !== 'function') return false;
				host = configForms.get('ui-chat');
				if (!host || typeof host.getSnapshot !== 'function' || typeof host.subscribe !== 'function') return false;
				adopt();
				var stop = host.subscribe(adopt);
				unsubscribeHost = typeof stop === 'function' ? stop : null;
				attached = true;
				return true;
			} catch (error) {
				warnOnce('perf-attach', 'configForms ui-chat performanceUsage unavailable; using detailed', error);
				return false;
			}
		}

		/** Release the live subscription, if any. */
		function dispose() {
			if (unsubscribeHost) {
				try {
					unsubscribeHost();
				} catch (error) {}
				unsubscribeHost = null;
			}
			attached = false;
			host = null;
		}

		return { store: store, attach: attach, dispose: dispose };
	}

	// ---------------------------------------------------------------------------
	// DOM augmentation (DESIGN 4.3b). All helpers are defensive: they run after
	// React commits and must never throw into the host renderer.
	// ---------------------------------------------------------------------------

	/** Current document, or null outside a browser (or in tests without DOM). */
	function getDocument() {
		try {
			return typeof document === 'undefined' ? null : document;
		} catch (error) {
			return null;
		}
	}

	/** rAF-batched DOM refresh; the mutation observer only marks work dirty. */
	function scheduleDomRefresh() {
		if (refreshScheduled) return;
		refreshScheduled = true;
		var run = function () {
			refreshScheduled = false;
			var doc = getDocument();
			if (doc) {
				try {
					applyDomAugmentation(doc);
				} catch (error) {
					warnOnce('dom-refresh', 'turn cost DOM refresh failed', error);
				}
			}
		};
		try {
			if (typeof requestAnimationFrame === 'function') {
				requestAnimationFrame(run);
				return;
			}
		} catch (error) {}
		try {
			if (typeof setTimeout === 'function') setTimeout(run, 16);
		} catch (error) {}
	}

	/** Remove one DOM node regardless of the removal API the document offers. */
	function removeElement(element) {
		try {
			if (!element) return;
			if (element.parentNode && typeof element.parentNode.removeChild === 'function') {
				element.parentNode.removeChild(element);
				return;
			}
			if (typeof element.remove === 'function') element.remove();
		} catch (error) {}
	}

	/** Read the turn number a [data-turn-tail] root stands for. */
	function readTurnFromElement(element) {
		if (!element) return null;
		try {
			var raw = typeof element.getAttribute === 'function' ? element.getAttribute('data-turn-tail') : null;
			if ((raw === null || raw === undefined || raw === '') && element.dataset && element.dataset.turn !== undefined) raw = element.dataset.turn;
			if (raw === null || raw === undefined || raw === '') return null;
			var turn = Number(raw);
			return isFiniteNumber(turn) ? turn : null;
		} catch (error) {
			return null;
		}
	}

	/** Find a child by class name, tolerating querySelector-less fakes. */
	function findElementByClass(container, className) {
		try {
			if (container && typeof container.querySelector === 'function') {
				var found = container.querySelector('span.' + className);
				if (found) return found;
			}
		} catch (error) {}
		try {
			var children = container && container.children ? container.children : [];
			for (var index = 0; index < children.length; index += 1) {
				var child = children[index];
				if (child && typeof child.className === 'string' && child.className.split(' ').indexOf(className) !== -1) return child;
			}
		} catch (error) {}
		return null;
	}

	/** Append our inline cost text after the turn's shipped usage trigger. */
	function augmentTurnTail(root, doc) {
		var turn = readTurnFromElement(root);
		if (turn === null) return;
		var button = null;
		try {
			button = typeof root.querySelector === 'function' ? root.querySelector('button[aria-haspopup="dialog"]') : null;
		} catch (error) {
			button = null;
		}
		if (!button) return;
		var info = turnCostMap.get(turn) || null;
		var inline = findElementByClass(button, 'dsh-cost-inline');
		if (!info) {
			removeElement(inline);
			return;
		}
		if (!inline) {
			var ownerDocument = doc || getDocument();
			if (!ownerDocument || typeof ownerDocument.createElement !== 'function') return;
			inline = ownerDocument.createElement('span');
			inline.className = 'dsh-cost-inline';
			if (typeof inline.setAttribute === 'function') inline.setAttribute('data-dsh-cost-inline', String(turn));
			try {
				if (typeof button.appendChild === 'function') button.appendChild(inline);
				else return;
			} catch (error) {
				return;
			}
		}
		var text = ' · ' + formatMoney(info.cost);
		if (inline.textContent !== text) inline.textContent = text;
		if (!inlineReported[turn]) {
			inlineReported[turn] = true;
			postStatusOnce('inline-cost-applied', { turn: turn, cost: info.cost });
		}
		if (info.title) {
			try {
				if (inline.title !== info.title) inline.title = info.title;
			} catch (error) {}
		}
	}

	/** Remove every row our dialog augmentation appended. */
	function removeCostRows(doc) {
		try {
			var rows = doc.querySelectorAll('[data-dsh-cost-row]');
			if (!rows) return;
			var copy = [];
			for (var index = 0; index < rows.length; index += 1) copy.push(rows[index]);
			for (var copyIndex = 0; copyIndex < copy.length; copyIndex += 1) removeElement(copy[copyIndex]);
		} catch (error) {}
	}

	/** Append one dt/dd pair carrying the cost rows of the open usage dialog. */
	function appendCostRow(detailsList, ownerDocument, label, value) {
		try {
			if (!ownerDocument || typeof ownerDocument.createElement !== 'function' || typeof detailsList.appendChild !== 'function') return;
			var term = ownerDocument.createElement('dt');
			if (typeof term.setAttribute === 'function') term.setAttribute('data-dsh-cost-row', 'turn');
			term.textContent = label;
			var definition = ownerDocument.createElement('dd');
			if (typeof definition.setAttribute === 'function') definition.setAttribute('data-dsh-cost-row', 'turn');
			definition.textContent = value;
			detailsList.appendChild(term);
			detailsList.appendChild(definition);
		} catch (error) {}
	}

	/** Add our rows to the open per-turn usage dialog, if one is open. */
	function augmentOpenUsageDialog(doc) {
		var openButton = null;
		try {
			openButton = doc.querySelector('[data-turn-tail] button[aria-expanded="true"][aria-haspopup="dialog"]');
		} catch (error) {
			openButton = null;
		}
		var detailsList = null;
		try {
			detailsList = doc.querySelector('dl[data-turn-usage-details]');
		} catch (error) {
			detailsList = null;
		}
		removeCostRows(doc);
		if (!openButton || !detailsList) return;
		var root = null;
		try {
			root = typeof openButton.closest === 'function' ? openButton.closest('[data-turn-tail]') : null;
		} catch (error) {
			root = null;
		}
		var turn = readTurnFromElement(root);
		if (turn === null) return;
		var info = turnCostMap.get(turn) || null;
		if (!info) return;
		var ownerDocument = detailsList.ownerDocument || doc;
		appendCostRow(detailsList, ownerDocument, info.dtTurn, info.ddTurn);
		appendCostRow(detailsList, ownerDocument, info.dtTotal, info.ddTotal);
		appendCostRow(detailsList, ownerDocument, info.dtBilling, info.ddBilling);
	}

	/**
	 * Reconcile every turn tail and the open usage dialog with the last React
	 * commit. Disconnects the observer while it mutates so its own writes cannot
	 * schedule another pass (avoids a feedback loop).
	 */
	function applyDomAugmentation(doc) {
		if (!doc) return;
		var observer = domObserver;
		if (observer) {
			try {
				observer.disconnect();
			} catch (error) {}
		}
		try {
			var tails = null;
			try {
				tails = doc.querySelectorAll('[data-turn-tail]');
			} catch (error) {
				tails = null;
			}
			if (tails && typeof tails.length === 'number') {
				for (var index = 0; index < tails.length; index += 1) {
					try {
						augmentTurnTail(tails[index], doc);
					} catch (error) {
						warnOnce('dom-tail', 'turn cost DOM augmentation failed', error);
					}
				}
			}
			try {
				augmentOpenUsageDialog(doc);
			} catch (error) {
				warnOnce('dom-dialog', 'usage dialog augmentation failed', error);
			}
		} finally {
			if (observer && domObserveTarget) {
				try {
					observer.observe(domObserveTarget, { childList: true, subtree: true });
				} catch (error) {}
			}
		}
	}

	/** Report what the real DOM currently shows (evidence without screenshots). */
	function reportDomProbe(kind) {
		try {
			var doc = getDocument();
			if (!doc) {
				postStatus(kind, { hasDocument: false });
				return;
			}
			var counts = {
				hasDocument: true,
				ourPills: 0,
				shippedUsage: 0,
				composerDock: 0,
				turnTails: 0,
				inlineCosts: 0,
				dialogs: 0,
			};
			try { counts.ourPills = doc.querySelectorAll('[data-dsh-cost-pill]').length; } catch (error) {}
			try { counts.shippedUsage = doc.querySelectorAll('[data-composer-stat="usage"]').length; } catch (error) {}
			try { counts.composerDock = doc.querySelectorAll('[data-composer-dock]').length; } catch (error) {}
			try { counts.turnTails = doc.querySelectorAll('[data-turn-tail]').length; } catch (error) {}
			try { counts.inlineCosts = doc.querySelectorAll('.dsh-cost-inline').length; } catch (error) {}
			try { counts.dialogs = doc.querySelectorAll('[data-dsh-cost-dialog]').length; } catch (error) {}
			counts.pillLabel = null;
			try {
				var label = doc.querySelector('[data-dsh-cost-pill] .dsh-cost-pill-label');
				if (label && typeof label.textContent === 'string') counts.pillLabel = label.textContent;
			} catch (error) {}
			postStatus(kind, counts);
		} catch (error) {
			postStatus(kind, { error: messageOf(error) });
		}
	}

	/** Install the module-level observer; disposal is owned by the plugin fiber. */
	function installDomObserver(ctx) {
		try {
			if (typeof MutationObserver !== 'function') return;
			var doc = getDocument();
			if (!doc) return;
			var target = doc.body || doc.documentElement || null;
			if (!target) return;
			var observer = new MutationObserver(function () {
				scheduleDomRefresh();
			});
			observer.observe(target, { childList: true, subtree: true });
			domObserver = observer;
			domObserveTarget = target;
			ctx.effect(function () {
				return function () {
					try {
						observer.disconnect();
					} catch (error) {}
					if (domObserver === observer) {
						domObserver = null;
						domObserveTarget = null;
					}
				};
			}, 'dsh-cost-meter: turn cost DOM observer');
		} catch (error) {
			warnOnce('dom-observer', 'turn cost DOM observer unavailable', error);
		}
	}

	// ---------------------------------------------------------------------------
	// Component helpers.
	// ---------------------------------------------------------------------------

	/** Database glyph shared with the shipped usage pill; absent-safe. */
	function iconElement() {
		try {
			if (primitives && typeof primitives.IconDatabaseOutlineRegular === 'function') {
				return React.createElement(primitives.IconDatabaseOutlineRegular, {});
			}
		} catch (error) {}
		return null;
	}

	/** Bind the slot-provided performanceUsage selector hook. */
	function usePerformanceMode(props) {
		try {
			if (props && typeof props.usePerformanceUsage === 'function') {
				return props.usePerformanceUsage(function (value) { return value; });
			}
		} catch (error) {
			warnOnce('perf-hook', 'usePerformanceUsage failed; using detailed', error);
		}
		return 'detailed';
	}

	/** Read one session projection, or undefined when the seat is absent. */
	function useProjectionValue(props, key) {
		try {
			if (props && typeof props.useProjection === 'function') return props.useProjection(key);
		} catch (error) {
			warnOnce('projection-hook', 'useProjection failed for ' + key, error);
		}
		return undefined;
	}

	/** Build the pill's visible label from the two projections. */
	function buildPillLabel(t, mode, totalTokens, costTotal, cachePercent) {
		if (mode === 'compact') {
			if (costTotal === null && totalTokens === null) return null;
			if (costTotal !== null) {
				var compactText = formatMoney(costTotal);
				if (cachePercent !== null) compactText = compactText + ' · ' + t('usage.cacheHit') + ' ' + cachePercent + '%';
				return compactText;
			}
			return t('usage.tokens', { count: formatTokensCompact(totalTokens) });
		}
		var tokenText = totalTokens === null ? null : t('usage.tokens', { count: formatTokensCompact(totalTokens) });
		if (tokenText !== null && costTotal !== null) return tokenText + ' · ' + formatMoney(costTotal);
		if (costTotal !== null) return t('usage.cost') + ' ' + formatMoney(costTotal);
		if (tokenText !== null) return tokenText;
		return null;
	}

	/** Compute the open dialog's viewport placement above the anchor pill. */
	function computeDialogPosition(rootRef) {
		try {
			var viewportWidth = typeof window !== 'undefined' && isFiniteNumber(window.innerWidth) ? window.innerWidth : 1024;
			var viewportHeight = typeof window !== 'undefined' && isFiniteNumber(window.innerHeight) ? window.innerHeight : 768;
			var width = Math.min(420, Math.max(280, viewportWidth - 24));
			var anchor = rootRef && rootRef.current;
			if (anchor && typeof anchor.getBoundingClientRect === 'function') {
				var rect = anchor.getBoundingClientRect();
				var left = Math.max(12, Math.min(rect.left, viewportWidth - width - 12));
				var bottom = Math.max(12, viewportHeight - rect.top + 8);
				return { position: 'fixed', left: left, bottom: bottom, width: width, zIndex: 1100 };
			}
			return { position: 'fixed', left: Math.max(12, (viewportWidth - width) / 2), bottom: 12, width: width, zIndex: 1100 };
		} catch (error) {
			return { position: 'fixed', left: 12, bottom: 12, zIndex: 1100 };
		}
	}

	/** One <dl> of term/definition pairs. */
	function detailsElement(rows, extraClassName, dataAttribute) {
		if (!rows || rows.length === 0) return null;
		var children = [];
		for (var index = 0; index < rows.length; index += 1) {
			children.push(React.createElement('dt', { key: 'dt-' + index }, rows[index][0]));
			children.push(React.createElement('dd', { key: 'dd-' + index }, rows[index][1]));
		}
		var props = { className: 'dsh-cost-details' + (extraClassName ? ' ' + extraClassName : ''), key: dataAttribute };
		props[dataAttribute] = 'true';
		return React.createElement('dl', props, children);
	}

	/** Model breakdown rows: spend plus its off-peak/peak rate line. */
	function modelDetailsElement(t, cost, pricing) {
		var entries = cost && Array.isArray(cost.models) ? cost.models : [];
		if (entries.length === 0) return null;
		var children = [];
		for (var index = 0; index < entries.length; index += 1) {
			var entry = entries[index] || {};
			var resolved = modelPriceFor(pricing, entry.model);
			var label = typeof entry.model === 'string' && entry.model !== '' ? entry.model : t('usage.cost');
			var termChildren = [React.createElement('span', { key: 'model', className: 'dsh-cost-model-name' }, label)];
			if (!resolved.known) termChildren.push(React.createElement('span', { key: 'note', className: 'dsh-cost-model-note' }, t('usage.fallbackNote')));
			children.push(React.createElement('dt', { key: 'model-dt-' + index }, termChildren));
			var definitionChildren = [React.createElement('span', { key: 'money' }, formatMoney(entry.cost))];
			var rates = ratesTextFor(t, pricing, entry.model);
			if (rates !== '') {
				definitionChildren.push(React.createElement('span', { key: 'rates', className: 'dsh-cost-model-rate', title: t('usage.ratesHint') }, rates));
			}
			children.push(React.createElement('dd', { key: 'model-dd-' + index }, definitionChildren));
		}
		return React.createElement('dl', { className: 'dsh-cost-details dsh-cost-model-details', 'data-dsh-cost-model-costs': 'true' }, children);
	}

	/** Build the full dialog tree (portaled by the caller). */
	function buildDialogContent(t, tokenUsage, cost, totalTokens, cachePercent, panelRef, position, subagent) {
		try {
			var costTotal = costTotalValue(cost);
			var pricing = cost && cost.pricing && typeof cost.pricing === 'object' ? cost.pricing : latestPricing;
			var currentPeriod = pricing ? (isPeakAt(Date.now(), pricing) ? t('usage.peak') : t('usage.valley')) : null;
			var tokenRows = [];
			if (cachePercent !== null) tokenRows.push([t('usage.cacheHit'), cachePercent + '%']);
			var buckets = null;
			if (tokenUsage && typeof tokenUsage === 'object') {
				buckets = {
					input: safeNumber(tokenUsage.uncachedInputTokens),
					cacheRead: safeNumber(tokenUsage.cacheReadTokens),
					cacheWrite: safeNumber(tokenUsage.cacheWriteTokens),
					output: safeNumber(tokenUsage.outputTokens)
				};
			} else if (cost && cost.total && typeof cost.total === 'object') {
				buckets = {
					input: safeNumber(cost.total.input),
					cacheRead: safeNumber(cost.total.cacheRead),
					cacheWrite: safeNumber(cost.total.cacheWrite),
					output: safeNumber(cost.total.output)
				};
			}
			if (buckets) {
				tokenRows.push([t('usage.input'), t('usage.tokens', { count: formatTokensExact(buckets.input) })]);
				tokenRows.push([t('usage.cacheRead'), t('usage.tokens', { count: formatTokensExact(buckets.cacheRead) })]);
				if (buckets.cacheWrite > 0) tokenRows.push([t('usage.cacheWrite'), t('usage.tokens', { count: formatTokensExact(buckets.cacheWrite) })]);
				tokenRows.push([t('usage.output'), t('usage.tokens', { count: formatTokensExact(buckets.output) })]);
			}
			var costRows = [];
			if (costTotal !== null) costRows.push([t('usage.sessionTotal'), formatMoney(costTotal)]);
			if (currentPeriod !== null) costRows.push([t('usage.billing'), t('usage.now') + ': ' + currentPeriod]);
			var children = [];
			children.push(React.createElement('div', { className: 'dsh-cost-dialog-title', key: 'title' }, React.createElement('span', { className: 'dsh-cost-dialog-title-label' }, iconElement(), React.createElement('span', null, t('usage.dialogTitle'))), totalTokens === null ? null : React.createElement('span', { className: 'dsh-cost-dialog-title-value' }, formatTokensExact(totalTokens))));
			children.push(React.createElement('div', { className: 'dsh-cost-dialog-rule', key: 'rule-1', 'aria-hidden': 'true' }));
			var tokenDetails = detailsElement(tokenRows, '', 'data-dsh-cost-session-details');
			if (tokenDetails) children.push(tokenDetails);
			if (costRows.length > 0) {
				children.push(React.createElement('div', { className: 'dsh-cost-dialog-rule', key: 'rule-2', 'aria-hidden': 'true' }));
				var costDetails = detailsElement(costRows, '', 'data-dsh-cost-session-costs');
				if (costDetails) children.push(costDetails);
			}
			var modelDetails = modelDetailsElement(t, cost, pricing);
			if (modelDetails) {
				children.push(React.createElement('div', { className: 'dsh-cost-dialog-rule', key: 'rule-3', 'aria-hidden': 'true' }));
				children.push(React.createElement('div', { className: 'dsh-cost-dialog-subtitle', key: 'model-title' }, t('usage.modelCosts')));
				children.push(modelDetails);
			}
			var subagentBlock = buildSubagentSection(t, subagent, costTotal);
			if (subagentBlock !== null) {
				children.push(React.createElement('div', { className: 'dsh-cost-dialog-rule', key: 'rule-4', 'aria-hidden': 'true' }));
				children.push(subagentBlock);
			}
			children.push(React.createElement('div', { className: 'dsh-cost-note', key: 'note' }, t('usage.estimated')));
			return React.createElement('div', {
				ref: panelRef,
				className: 'dsh-cost-dialog',
				role: 'dialog',
				'aria-label': t('usage.dialogTitle'),
				'data-dsh-cost-dialog': 'true',
				style: position
			}, children);
		} catch (error) {
			warnOnce('dialog-build', 'usage dialog content build failed', error);
			return null;
		}
	}

	/** Fetch the host's subagent cost aggregation for one session (never rejects). */
	function fetchSubagentCosts(sessionId) {
		return new Promise(function (resolve) {
			try {
				if (typeof fetch !== 'function' || typeof sessionId !== 'string' || sessionId === '') { resolve({ ok: false }); return; }
				var controller = typeof AbortController === 'function' ? new AbortController() : null;
				var timer = null;
				if (controller !== null) {
					try { timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, 8000); } catch (e) { timer = null; }
				}
				var options = controller === null ? {} : { signal: controller.signal };
				fetch('/dsh-cost-meter/subagents?sessionId=' + encodeURIComponent(sessionId), options)
					.then(function (response) { return response && response.ok === true && typeof response.json === 'function' ? response.json() : { ok: false }; })
					.then(function (data) { if (timer !== null) { try { clearTimeout(timer); } catch (e) {} } resolve(data && data.ok === true ? data : { ok: false }); })
					.catch(function () { if (timer !== null) { try { clearTimeout(timer); } catch (e) {} } resolve({ ok: false }); });
			} catch (error) {
				resolve({ ok: false });
			}
		});
	}

	/** Build the subagent-cost section of the usage dialog (separate from the session total). */
	function buildSubagentSection(t, subagent, mainCostTotal) {
		try {
			var state = subagent !== null && typeof subagent === 'object' ? subagent : { status: 'idle', data: null };
			var children = [];
			children.push(React.createElement('div', { className: 'dsh-cost-dialog-subtitle', key: 'sub-title' }, t('usage.subagentCost')));
			if (state.status === 'idle' || (state.status === 'loading' && state.data === null)) {
				children.push(React.createElement('div', { className: 'dsh-cost-note', key: 'sub-loading' }, t('usage.subagentLoading')));
				return React.createElement('div', { className: 'dsh-cost-subagents', key: 'subagents', 'data-dsh-cost-subagents': 'loading' }, children);
			}
			if (state.status === 'error' || state.data === null || state.data === undefined) {
				children.push(React.createElement('div', { className: 'dsh-cost-note', key: 'sub-error' }, t('usage.subagentError')));
				return React.createElement('div', { className: 'dsh-cost-subagents', key: 'subagents', 'data-dsh-cost-subagents': 'error' }, children);
			}
			var data = state.data;
			var entries = Array.isArray(data.children) ? data.children : [];
			if (entries.length === 0) {
				children.push(React.createElement('div', { className: 'dsh-cost-note', key: 'sub-none' }, t('usage.subagentNone')));
			} else {
				var rows = [];
				for (var index = 0; index < entries.length; index += 1) {
					var child = entries[index] !== null && typeof entries[index] === 'object' ? entries[index] : {};
					var indent = (isFiniteNumber(child.depth) ? child.depth : 1) - 1;
					var label = typeof child.label === 'string' && child.label !== '' ? child.label : String(child.id);
					var prefix = indent > 0 ? '↳ ' : '';
					rows.push(React.createElement('dt', { key: 'sub-dt-' + index, title: String(child.id), className: 'dsh-cost-subagent-name', style: indent > 0 ? { paddingLeft: indent * 12 } : undefined }, prefix + label));
					rows.push(React.createElement('dd', { key: 'sub-dd-' + index }, formatMoney(child.cost) + ' · ' + t('usage.tokens', { count: formatTokensCompact(child.tokens) })));
				}
				children.push(React.createElement('dl', { className: 'dsh-cost-details dsh-cost-subagent-details', key: 'sub-details' }, rows));
				var subtotal = data.subtotal !== null && typeof data.subtotal === 'object' ? data.subtotal : {};
				children.push(React.createElement('div', { className: 'dsh-cost-subagent-total', key: 'sub-total' }, t('usage.subagentCost') + ' ' + formatMoney(isFiniteNumber(subtotal.cost) ? subtotal.cost : 0)));
				if (isFiniteNumber(mainCostTotal)) {
					children.push(React.createElement('div', { className: 'dsh-cost-subagent-total dsh-cost-grand-total', key: 'grand-total' }, t('usage.grandTotal') + ' ' + formatMoney(mainCostTotal + (isFiniteNumber(subtotal.cost) ? subtotal.cost : 0))));
				}
			}
			return React.createElement('div', { className: 'dsh-cost-subagents', key: 'subagents', 'data-dsh-cost-subagents': String(entries.length), 'data-dsh-cost-subagent-total': String(isFiniteNumber(data.subtotal && data.subtotal.cost) ? data.subtotal.cost : 0) }, children);
		} catch (error) {
			warnOnce('subagent-section', 'subagent section render failed', error);
			return null;
		}
	}

	// ---------------------------------------------------------------------------
	// UsageCostPill: replaces conversation.composer.dock id 'usage' (order 1).
	// ---------------------------------------------------------------------------

	/** Session-wide token+cost pill with its own dialog (detailed) or text (compact). */
	function UsageCostPill(props) {
		try {
			return renderUsageCostPill(props || {});
		} catch (error) {
			warnOnce('pill-render', 'usage cost pill render failed', error);
			postStatusOnce('pill-render-error', { message: messageOf(error) });
			return null;
		}
	}

	function renderUsageCostPill(props) {
		var t = resolveTranslate(props);
		var mode = usePerformanceMode(props);
		var tokenUsage = useProjectionValue(props, 'tokenUsage');
		var cost = useProjectionValue(props, 'usageCost');
		var rootRef = React.useRef(null);
		var panelRef = React.useRef(null);
		var openState = React.useState(false);
		var open = openState[0];
		var setOpen = openState[1];
		var totalTokens = tokenUsageTotal(tokenUsage);
		if (totalTokens === null) totalTokens = costTokenTotal(cost);
		var costTotal = costTotalValue(cost);
		var cacheRatio = tokenUsage !== null && tokenUsage !== undefined ? tokenUsageCacheRatio(tokenUsage) : costCacheRatio(cost);
		var cachePercent = cacheRatio === null ? null : formatPercent(cacheRatio);
		if (cost && cost.pricing && typeof cost.pricing === 'object') latestPricing = cost.pricing;
		var label = buildPillLabel(t, mode, totalTokens, costTotal, cachePercent);
		var hasTokenUsage = tokenUsage !== null && tokenUsage !== undefined;
		var hasUsageCost = cost !== null && cost !== undefined;		var subagentState = React.useState({ status: 'idle', data: null });
		var subagent = subagentState[0];
		var setSubagent = subagentState[1];
		React.useEffect(function () {
			var alive = true;
			var timer = null;
			function load() {
				fetchSubagentCosts(props.sessionId).then(function (data) {
					if (!alive) return;
					setSubagent(data && data.ok === true ? { status: 'ready', data: data } : { status: 'error', data: null });
					if (data && data.ok === true) {
						try {
							var mainTotal = costTotalValue(cost);
							var subtotalCost = data.subtotal && isFiniteNumber(data.subtotal.cost) ? data.subtotal.cost : 0;
							postStatusOnce('subagents-fetched', {
								count: Array.isArray(data.children) ? data.children.length : 0,
								subtotalCost: subtotalCost,
								grandTotalCost: isFiniteNumber(mainTotal) ? mainTotal + subtotalCost : null,
							});
						} catch (error) {}
					}
				});
			}
			load();
			if (open) {
				try { timer = setInterval(load, 4000); } catch (error) { timer = null; }
			}
			return function () {
				alive = false;
				if (timer !== null) { try { clearInterval(timer); } catch (error) {} }
			};
		}, [open, props.sessionId]);
		React.useEffect(function () {
			if (label !== null && label !== '') {
				postStatusOnce('usage-pill-mounted', { label: label, hasTokenUsage: hasTokenUsage, hasUsageCost: hasUsageCost });
			}
		}, [label]);
		React.useEffect(function () {
			if (hasUsageCost && label !== null && label !== '') {
				postStatusOnce('usage-pill-cost', { label: label, tokens: totalTokens });
			}
			if (label !== null && label !== '' && pillUpdateReports < 3) {
				pillUpdateReports += 1;
				postStatus('usage-pill-updated', { n: pillUpdateReports, label: label, hasUsageCost: hasUsageCost, hasTokenUsage: hasTokenUsage });
			}
		}, [hasUsageCost, label]);
		React.useEffect(function () {
			if (!open) return undefined;
			var doc = getDocument();
			if (!doc) return undefined;
			var onKeyDown = function (event) {
				try {
					if (event && event.key === 'Escape') setOpen(false);
				} catch (error) {}
			};
			var onPointerDown = function (event) {
				try {
					var target = event ? event.target : null;
					var rootNode = rootRef.current;
					var panelNode = panelRef.current;
					var inside = false;
					if (rootNode && typeof rootNode.contains === 'function' && rootNode.contains(target)) inside = true;
					if (panelNode && typeof panelNode.contains === 'function' && panelNode.contains(target)) inside = true;
					if (!inside) setOpen(false);
				} catch (error) {
					setOpen(false);
				}
			};
			try {
				doc.addEventListener('keydown', onKeyDown);
				doc.addEventListener('mousedown', onPointerDown, true);
			} catch (error) {}
			return function () {
				try {
					doc.removeEventListener('keydown', onKeyDown);
					doc.removeEventListener('mousedown', onPointerDown, true);
				} catch (error) {}
			};
		}, [open]);
		if (label === null) return null;
		var interactive = mode !== 'compact';
		var pillTitle = label;
		try {
			if (subagent.status === 'ready' && subagent.data !== null && Array.isArray(subagent.data.children) && subagent.data.children.length > 0) {
				var subagentTotal = subagent.data.subtotal && isFiniteNumber(subagent.data.subtotal.cost) ? subagent.data.subtotal.cost : 0;
				pillTitle = label + ' · ' + t('usage.subagentCost') + ' ' + formatMoney(subagentTotal);
			}
		} catch (error) {}
		var pillChildren = [iconElement(), React.createElement('span', { key: 'label', className: 'dsh-cost-pill-label' }, label)];
		var trigger = null;
		if (interactive) {
			trigger = React.createElement('button', {
				type: 'button',
				className: 'dsh-cost-pill',
				'aria-haspopup': 'dialog',
				'aria-expanded': open ? 'true' : 'false',
				'aria-label': label,
				title: pillTitle,
				onClick: function () { setOpen(!open); }
			}, pillChildren);
		} else {
			trigger = React.createElement('span', { className: 'dsh-cost-pill dsh-cost-pill-plain', title: pillTitle }, pillChildren);
		}
		var dialog = null;
		if (interactive && open) {
			try {
				var doc = getDocument();
				if (doc && doc.body && reactDom && typeof reactDom.createPortal === 'function') {
					var position = computeDialogPosition(rootRef);
					var content = buildDialogContent(t, tokenUsage, cost, totalTokens, cachePercent, panelRef, position, subagent);
					if (content) dialog = reactDom.createPortal(content, doc.body);
				}
			} catch (error) {
				warnOnce('dialog-portal', 'usage dialog portal failed', error);
			}
		}
		return React.createElement('span', { className: 'dsh-cost-pill-anchor', ref: rootRef, 'data-dsh-cost-pill': 'true' }, trigger, dialog);
	}

	/** Normalize the turnTail owner prop: DSH passes a TurnLocation object, not a bare number. */
	function normalizeTurnProp(value) {
		if (isFiniteNumber(value)) return value;
		if (value !== null && typeof value === 'object') {
			if (isFiniteNumber(value.turn)) return value.turn;
			if (value.location !== null && typeof value.location === 'object' && isFiniteNumber(value.location.turn)) return value.location.turn;
		}
		return null;
	}

	// ---------------------------------------------------------------------------
	// TurnCostAugmenter: conversation.chat.turnTail id 'usage-cost' (order 100).
	// ---------------------------------------------------------------------------

	/** Invisible marker that keeps the turn's cost in the shared module map. */
	function TurnCostAugmenter(props) {
		try {
			return renderTurnCostAugmenter(props || {});
		} catch (error) {
			warnOnce('augmenter-render', 'turn cost augmenter render failed', error);
			postStatusOnce('augmenter-render-error', { message: messageOf(error) });
			return null;
		}
	}

	function renderTurnCostAugmenter(props) {
		var t = resolveTranslate(props);
		var turn = normalizeTurnProp(props.turn);
		var cost = useProjectionValue(props, 'usageCost');
		var markerRef = React.useRef(null);
		var info = turn === null ? null : computeTurnInfo(cost, turn, t);
		if (cost && cost.pricing && typeof cost.pricing === 'object') latestPricing = cost.pricing;
		React.useEffect(function () {
			if (turn === null) return;
			if (info) turnCostMap.set(turn, info);
			else turnCostMap.delete(turn);
			scheduleDomRefresh();
		});
		React.useEffect(function () {
			postStatusOnce('turn-augmenter-mounted', { turn: turn, hasCost: info !== null });
		}, []);
		React.useEffect(function () {
			if (info !== null) {
				postStatusOnce('turn-cost-available', { turn: turn, cost: info.cost, cumulative: info.cumulative });
			}
		}, [info === null]);
		if (info === null) return null;
		return React.createElement('span', { ref: markerRef, className: 'dsh-cost-marker', style: { display: 'none' }, 'data-dsh-cost-marker': String(turn) });
	}

	/**
	 * Build the localized augmentation payload for one turn from the usageCost
	 * wire view; the DOM refresh consumes the already-rendered strings.
	 */
	function computeTurnInfo(cost, turn, t) {
		if (!cost || !isFiniteNumber(turn) || !Array.isArray(cost.turns)) return null;
		var entry = null;
		for (var index = 0; index < cost.turns.length; index += 1) {
			var candidate = cost.turns[index];
			if (candidate && candidate.turn === turn) {
				entry = candidate;
				break;
			}
		}
		if (entry === null || !isFiniteNumber(entry.cost)) return null;
		var pricing = cost.pricing && typeof cost.pricing === 'object' ? cost.pricing : latestPricing;
		if (pricing) latestPricing = pricing;
		var peak = entry.peak === true;
		var mixed = entry.mixed === true;
		var cumulative = costTotalValue(cost);
		var period = periodLabel(t, peak, mixed);
		var rates = ratesTextFor(t, pricing, dominantModel(cost));
		var title = t('usage.turnCost') + ' ' + formatMoney(entry.cost) + parenWrap(period);
		if (cumulative !== null) title = title + ' · ' + t('usage.sessionTotal') + ' ' + formatMoney(cumulative);
		return {
			turn: turn,
			cost: entry.cost,
			peak: peak,
			mixed: mixed,
			cumulative: cumulative,
			title: title,
			dtTurn: t('usage.turnCost'),
			ddTurn: formatMoney(entry.cost) + parenWrap(period),
			dtTotal: t('usage.sessionTotal'),
			ddTotal: cumulative === null ? '—' : formatMoney(cumulative),
			dtBilling: t('usage.billing'),
			ddBilling: period + (rates === '' ? '' : ' · ' + rates)
		};
	}

	// ---------------------------------------------------------------------------
	// TurnCostChip: conversation.chat.assistant-actions id 'usage-cost-chip'.
	// ---------------------------------------------------------------------------

	/** Compact-mode per-turn cost chip; the turn number comes from the tail DOM. */
	function TurnCostChip(props) {
		try {
			return renderTurnCostChip(props || {});
		} catch (error) {
			warnOnce('chip-render', 'turn cost chip render failed', error);
			postStatusOnce('chip-render-error', { message: messageOf(error) });
			return null;
		}
	}

	function renderTurnCostChip(props) {
		var t = resolveTranslate(props);
		var mode = usePerformanceMode(props);
		var cost = useProjectionValue(props, 'usageCost');
		var markerRef = React.useRef(null);
		var turnState = React.useState(null);
		var turn = turnState[0];
		var setTurn = turnState[1];
		React.useEffect(function () {
			try {
				var marker = markerRef.current;
				var root = marker && typeof marker.closest === 'function' ? marker.closest('[data-turn-tail]') : null;
				var resolvedTurn = readTurnFromElement(root);
				if (resolvedTurn !== null) setTurn(resolvedTurn);
			} catch (error) {}
		}, []);
		if (mode !== 'compact') return null;
		var info = turn === null ? null : computeTurnInfo(cost, turn, t);
		if (info === null && turn !== null) info = turnCostMap.get(turn) || null;
		if (info === null) return React.createElement('span', { ref: markerRef, className: 'dsh-cost-chip-marker', style: { display: 'none' }, 'data-dsh-cost-chip-anchor': 'true' });
		return React.createElement('span', { className: 'dsh-cost-chip', title: info.title, 'data-dsh-cost-chip': String(turn) }, formatMoney(info.cost));
	}

	// ---------------------------------------------------------------------------
	// apply()
	// ---------------------------------------------------------------------------

	/** Mirrors ctx.locale.getLocale().active so parentheses match the language. */
	function adoptLocale(ctx) {
		try {
			var locale = ctx ? ctx.locale : null;
			if (!locale) return;
			if (typeof locale.getLocale === 'function') {
				var snapshot = locale.getLocale();
				if (snapshot && typeof snapshot.active === 'string') activeLocaleId = snapshot.active;
			}
			if (typeof locale.subscribe === 'function') {
				var unsubscribe = locale.subscribe(function () {
					try {
						var next = locale.getLocale();
						if (next && typeof next.active === 'string') activeLocaleId = next.active;
					} catch (error) {}
				});
				if (typeof unsubscribe === 'function') {
					ctx.effect(function () { return unsubscribe; }, 'dsh-cost-meter: locale adoption');
				}
			}
		} catch (error) {
			warnOnce('locale-adopt', 'locale adoption failed', error);
		}
	}

	/** Record one successful registration for the client-active diagnostics POST. */
	function recordRegistration(entry) {
		if (registrations.indexOf(entry) === -1) registrations.push(entry);
	}

	/** Record one registration failure (also surfaced to the console once). */
	function recordRegistrationError(scope, error) {
		registrationErrors.push(scope + ': ' + messageOf(error));
		warnOnce('registration:' + scope, scope + ' registration failed (skipped)', error);
	}

	/** Send the client-active event once, after every slot seat has resolved. */
	function sendClientActive() {
		if (diagnosticsSent['client-active']) return;
		var href = '';
		var ua = '';
		try {
			if (typeof location !== 'undefined' && location && typeof location.href === 'string') href = location.href;
		} catch (error) {}
		try {
			if (typeof navigator !== 'undefined' && navigator && typeof navigator.userAgent === 'string') ua = navigator.userAgent;
		} catch (error) {}
		postStatusOnce('client-active', {
			version: VERSION,
			href: href,
			ua: ua,
			primitivesOk: primitivesOk,
			registrations: registrations.slice(),
			errors: registrationErrors.slice()
		});
	}

	/** Install one slot registration behind inject(); resolves the ready ledger. */
	function installSlot(ctx, seat, optionsFactory, component, onReady) {
		try {
			ctx.slots.inject(seat.name, function () {
				try {
					var dispose = ctx.slots.register(optionsFactory(), component);
					recordRegistration(seat.id + '#' + seat.slot);
					onReady();
					return dispose;
				} catch (error) {
					recordRegistrationError(seat.id + '#' + seat.slot, error);
					onReady();
					return function () {};
				}
			});
		} catch (error) {
			recordRegistrationError(seat.id + '#' + seat.slot, error);
			onReady();
		}
	}

	/** Forward renderer errors to the host status file once each (diagnostic; never blocks). */
	function installErrorHooks() {
		try {
			if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
			if (window.__DSH_COST_ERROR_HOOK__ === true) return;
			window.__DSH_COST_ERROR_HOOK__ = true;
			window.addEventListener('error', function (event) {
				try { postStatusOnce('client-error', { message: String(event && (event.message !== undefined ? event.message : event.error)).slice(0, 2000) }); } catch (error) {}
			});
			window.addEventListener('unhandledrejection', function (event) {
				try { postStatusOnce('client-unhandled', { message: String(event && event.reason).slice(0, 2000) }); } catch (error) {}
			});
		} catch (error) {}
	}

	/** Mount every contribution; each registration is isolated by try/catch. */
	function apply(ctx) {
		try {
			installErrorHooks();
			if (!React) {
				warnOnce('react-missing', 'react is unavailable; dsh-cost-meter client is disabled');
				return;
			}
			// Locale dictionaries first: every component seat resolves through them.
			try {
				ctx.effect(function () { return ctx.locale.register(NS, { zh: ZH, en: EN }); }, 'dsh-cost-meter: dictionaries');
				recordRegistration('locale:' + NS);
			} catch (error) {
				recordRegistrationError('locale:' + NS, error);
			}
			try {
				adoptLocale(ctx);
			} catch (error) {
				warnOnce('locale-adopt-scope', 'locale adoption failed', error);
			}

			// performanceUsage: default 'detailed', adopt 'ui-chat' config when reachable.
			var performance = null;
			try {
				performance = createPerformanceUsage(ctx);
			} catch (error) {
				warnOnce('perf-create', 'performanceUsage observable creation failed', error);
				performance = createPerformanceUsage(null);
			}
			try {
				var attached = performance.attach();
				ctx.effect(function () { return function () { performance.dispose(); }; }, 'dsh-cost-meter: performanceUsage subscription');
				if (!attached) {
					var attempts = 0;
					var timer = null;
					var retry = function () {
						attempts += 1;
						if (performance.attach()) return;
						if (attempts >= 20) return;
						try { timer = setTimeout(retry, 500); } catch (error) {}
					};
					try { timer = setTimeout(retry, 500); } catch (error) {}
					ctx.effect(function () {
						return function () {
							if (timer !== null) {
								try { clearTimeout(timer); } catch (error) {}
							}
						};
					}, 'dsh-cost-meter: performanceUsage retry');
				}
			} catch (error) {
				warnOnce('perf-attach-apply', 'performanceUsage attach failed', error);
			}

			var pendingSeats = primitivesOk ? 3 : 0;
			var readySeats = 0;
			var noteSeatReady = function () {
				readySeats += 1;
				if (readySeats >= pendingSeats) sendClientActive();
			};
			if (pendingSeats === 0) sendClientActive();
			else {
				// Safety net: report activation even if one owner never declares its seat.
				try {
					var fallbackTimer = setTimeout(function () { sendClientActive(); }, 8000);
					ctx.effect(function () { return function () { try { clearTimeout(fallbackTimer); } catch (error) {} }; }, 'dsh-cost-meter: client-active fallback');
				} catch (error) {}
			}

			if (!primitivesOk) {
				warnOnce('primitives-missing', 'ui primitives are unavailable; dsh-cost-meter client registrations skipped');
				return;
			}

			// (a) Replace the composer dock usage pill (same id, order 1; the host
			// needs an explicit lower priority: this is a dsh.client static graph row, not a
			// cordis-client-runner dynamic package, so no priority is auto-assigned).
			installSlot(ctx, { slot: 'conversation.composer.dock', id: 'usage', name: 'conversation.composer.dock' }, function () {
				return {
					name: 'conversation.composer.dock',
					id: 'usage',
					order: 1,
					priority: -1,
					locale: NS,
					inject: function () { return { hooks: { performanceUsage: performance.store } }; }
				};
			}, UsageCostPill, noteSeatReady);

			// (b) Append the per-turn cost after the shipped usage action.
			installSlot(ctx, { slot: 'conversation.chat.turnTail', id: 'usage-cost', name: 'conversation.chat.turnTail' }, function () {
				return {
					name: 'conversation.chat.turnTail',
					id: 'usage-cost',
					order: 100,
					locale: NS
				};
			}, TurnCostAugmenter, noteSeatReady);

			// (c) Compact-mode fallback chip in the assistant actions row.
			installSlot(ctx, { slot: 'conversation.chat.assistant-actions', id: 'usage-cost-chip', name: 'conversation.chat.assistant-actions' }, function () {
				return {
					name: 'conversation.chat.assistant-actions',
					id: 'usage-cost-chip',
					order: 100,
					locale: NS,
					inject: function () { return { hooks: { performanceUsage: performance.store } }; }
				};
			}, TurnCostChip, noteSeatReady);

			installDomObserver(ctx);
			try {
				setTimeout(function () { reportDomProbe('dom-probe'); }, 2500);
				setTimeout(function () { reportDomProbe('dom-probe-late'); }, 9000);
			} catch (error) {}
		} catch (error) {
			warnOnce('apply', 'dsh-cost-meter client apply failed', error);
		}
	}

	// ---------------------------------------------------------------------------
	// Stylesheet: injected at materialization, auto-claimed by the module system.
	// Styles only target this plugin's own dsh-cost-* classes.
	// ---------------------------------------------------------------------------

	var CSS = '.dsh-cost-pill-anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}.dsh-cost-pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm);max-width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}button.dsh-cost-pill{cursor:pointer}button.dsh-cost-pill:hover,button.dsh-cost-pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}.dsh-cost-pill svg{flex:none;width:14px;height:14px}.dsh-cost-pill-label{text-overflow:ellipsis;min-width:0;overflow:hidden}.dsh-cost-dialog{position:fixed;z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);min-width:min(320px,100vw - 24px);max-width:min(440px,100vw - 24px);backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);cursor:default;border:0;padding:16px;font-size:12px;line-height:18px}.dsh-cost-dialog-title{color:var(--dsw-alias-label-primary);justify-content:space-between;gap:16px;margin-bottom:8px;font-weight:500;display:flex}.dsh-cost-dialog-title-label{align-items:center;gap:6px;min-width:0;display:inline-flex}.dsh-cost-dialog-title-label svg{flex:none;width:14px;height:14px}.dsh-cost-dialog-title-value{font-variant-numeric:tabular-nums}.dsh-cost-dialog-rule{border-top:.5px solid var(--dsw-alias-border-l2);margin:8px 0 10px}.dsh-cost-details{color:var(--dsw-alias-label-tertiary);grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;display:grid}.dsh-cost-details dt,.dsh-cost-details dd{min-width:0;margin:0}.dsh-cost-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}.dsh-cost-dialog-subtitle{color:var(--dsw-alias-label-primary);font-weight:500;margin-bottom:8px}.dsh-cost-model-note{color:var(--dsw-alias-label-tertiary);margin-left:6px;font-weight:400}.dsh-cost-model-rate{color:var(--dsw-alias-label-tertiary);white-space:nowrap;display:block}.dsh-cost-note{color:var(--dsw-alias-label-tertiary);margin-top:10px;font-size:11px}.dsh-cost-inline{white-space:nowrap;font-variant-numeric:tabular-nums}.dsh-cost-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}.dsh-cost-marker,.dsh-cost-chip-marker{display:none}.dsh-cost-subagents{margin-top:2px}.dsh-cost-subagent-details dt,.dsh-cost-subagent-details dd{margin:0}.dsh-cost-subagent-name{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dsh-cost-subagent-total{margin-top:6px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.dsh-cost-grand-total{margin-top:2px;color:var(--dsw-alias-label-primary);font-weight:500}.dsh-cost-details.dsh-cost-subagent-details{grid-template-columns:minmax(0,1fr) auto;display:grid;column-gap:16px;row-gap:2px}.dsh-cost-details.dsh-cost-subagent-details dd{text-align:right;font-variant-numeric:tabular-nums}';

	/** Inject the plugin stylesheet through the module system's style claimer. */
	function injectStyles() {
		try {
			var doc = getDocument();
			if (!doc || !doc.head || typeof doc.createElement !== 'function') return;
			if (typeof doc.querySelector === 'function' && doc.querySelector('style[data-plugin-css="dsh-cost-meter"]') !== null) return;
			var tag = doc.createElement('style');
			if (typeof tag.setAttribute === 'function') tag.setAttribute('data-plugin-css', 'dsh-cost-meter');
			tag.textContent = CSS;
			doc.head.appendChild(tag);
		} catch (error) {
			warnOnce('styles', 'stylesheet injection failed', error);
		}
	}

	injectStyles();

	// ---------------------------------------------------------------------------
	// Public surface.
	// ---------------------------------------------------------------------------

	module.exports.name = PLUGIN_NAME;
	module.exports.inject = ['slots', 'locale'];
	module.exports.apply = apply;
	/**
	 * Test/diagnostic surface: pure formatters, pricing predicates, the locale
	 * dictionaries, the React components, and the DOM reconciler. Nothing here is
	 * part of the slot contract and the renderer never reads it.
	 */
	module.exports._internals = {
		NS: NS,
		VERSION: VERSION,
		locale: { zh: ZH, en: EN },
		formatMoney: formatMoney,
		formatTokensCompact: formatTokensCompact,
		formatTokensExact: formatTokensExact,
		formatPercent: formatPercent,
		formatRateNumber: formatRateNumber,
		isPeakAt: isPeakAt,
		modelPriceFor: modelPriceFor,
		ratesTextFor: ratesTextFor,
		computeTurnInfo: computeTurnInfo,
		buildSubagentSection: buildSubagentSection,
		tokenUsageTotal: tokenUsageTotal,
		tokenUsageCacheRatio: tokenUsageCacheRatio,
		costTotalValue: costTotalValue,
		costTokenTotal: costTokenTotal,
		fallbackTranslate: fallbackTranslate,
		UsageCostPill: UsageCostPill,
		TurnCostAugmenter: TurnCostAugmenter,
		TurnCostChip: TurnCostChip,
		applyDomAugmentation: applyDomAugmentation,
		scheduleDomRefresh: scheduleDomRefresh,
		getTurnCostMap: function () { return turnCostMap; },
		getRegistrations: function () { return registrations.slice(); },
		getRegistrationErrors: function () { return registrationErrors.slice(); },
		setActiveLocale: function (id) { activeLocaleId = id; }
	};

	return module.exports;
} });
