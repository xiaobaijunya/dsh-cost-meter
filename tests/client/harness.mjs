/**
 * dsh-cost-meter client harness.
 *
 * Proves the browser bundle without a browser:
 *  - installs a globalThis.window.__ModuleLoader__ mock, imports client/client.js
 *    and materializes its factory with a mock module table (mini React, mock
 *    react-dom, mock ui-primitives);
 *  - runs apply() against a fake Cordis ctx that records ctx.effect,
 *    ctx.locale.register/bind, ctx.slots.inject/register;
 *  - asserts the three slot registrations, the locale dictionaries, the
 *    _internals formatters and the isPeakAt boundaries from DESIGN 3.5/4.4;
 *  - renders the components through a small hook runtime and exercises the
 *    DOM reconciler against a jsdom-free fake document;
 *  - verifies the DESIGN 5.1 diagnostics POSTs (each kind exactly once).
 *
 * Run with: harness program imports this file through run_code (node ESM).
 */
const CLIENT_PATH = new URL('../../client/client.js', import.meta.url);
const NS = 'dsh-cost-meter';

// ---------------------------------------------------------------------------
// Result accounting.
// ---------------------------------------------------------------------------

let passed = 0;
const failures = [];
const notes = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(name + ' :: ' + (error && error.message ? error.message : String(error)));
  }
}
function eq(actual, expected, label) {
  if (!Object.is(actual, expected)) throw new Error((label || 'value') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}
function ok(condition, label) {
  if (!condition) throw new Error(label || 'expected a truthy value');
}
function includes(haystack, needle, label) {
  if (String(haystack).indexOf(needle) === -1) throw new Error((label || 'text') + ': ' + JSON.stringify(needle) + ' not found in ' + JSON.stringify(String(haystack)));
}

// ---------------------------------------------------------------------------
// Globals used by the bundle (installed before importing it).
// ---------------------------------------------------------------------------

const loaderCalls = [];
const rafQueue = [];
const posted = [];

globalThis.window = {
  __ModuleLoader__: {
    load(registration) {
      loaderCalls.push(registration);
    }
  },
  innerWidth: 1280,
  innerHeight: 800
};
globalThis.requestAnimationFrame = (callback) => {
  rafQueue.push(callback);
  return rafQueue.length;
};
globalThis.fetch = (url, init) => {
  posted.push({ url: url, init: init, body: init && init.body ? JSON.parse(init.body) : null });
  return Promise.resolve({ ok: true });
};

typeof globalThis.document !== 'undefined' && delete globalThis.document;

const clientUrl = CLIENT_PATH.href;
await import(clientUrl);

// ---------------------------------------------------------------------------
// Mini React hook runtime (enough for this bundle's components).
// ---------------------------------------------------------------------------

function createMiniReact() {
  let current = null;
  let sequence = 0;

  function createElement(type, props) {
    const elementProps = {};
    if (props && typeof props === 'object') {
      for (const key of Object.keys(props)) elementProps[key] = props[key];
    }
    const children = [];
    for (let index = 2; index < arguments.length; index += 1) {
      const child = arguments[index];
      if (Array.isArray(child)) {
        for (const item of child) children.push(item);
      } else {
        children.push(child);
      }
    }
    if (children.length > 0) elementProps.children = children.length === 1 ? children[0] : children;
    return { $$typeof: 'element', type: type, props: elementProps };
  }

  function hookIndex() {
    return current.index++;
  }
  function depsChanged(previous, next) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return true;
    for (let index = 0; index < previous.length; index += 1) {
      if (!Object.is(previous[index], next[index])) return true;
    }
    return false;
  }
  function useState(initial) {
    const index = hookIndex();
    const inst = current.inst;
    if (!(index in inst.hooks)) inst.hooks[index] = typeof initial === 'function' ? initial() : initial;
    const setter = (next) => {
      const previous = inst.hooks[index];
      const value = typeof next === 'function' ? next(previous) : next;
      if (Object.is(value, previous)) return;
      inst.hooks[index] = value;
      inst.dirty = true;
    };
    return [inst.hooks[index], setter];
  }
  function useRef(initial) {
    const index = hookIndex();
    const inst = current.inst;
    if (!(index in inst.hooks)) inst.hooks[index] = { current: initial };
    return inst.hooks[index];
  }
  function useEffect(callback, deps) {
    const index = hookIndex();
    const inst = current.inst;
    const previous = inst.effects[index];
    if (previous && !depsChanged(previous.deps, deps)) return;
    inst.pendingEffects.push({ index: index, callback: callback, deps: deps });
  }
  function useMemo(factory, deps) {
    const index = hookIndex();
    const inst = current.inst;
    const previous = inst.memos[index];
    if (previous && !depsChanged(previous.deps, deps)) return previous.value;
    const value = factory();
    inst.memos[index] = { value: value, deps: deps };
    return value;
  }
  function useCallback(callback, deps) {
    return useMemo(() => callback, deps);
  }
  function useId() {
    sequence += 1;
    return 'dsh-cost-test-' + sequence;
  }
  function render(Component, props) {
    const inst = { hooks: {}, memos: {}, effects: {}, pendingEffects: [], dirty: false, error: null };
    function run() {
      inst.pendingEffects = [];
      inst.error = null;
      current = { inst: inst, index: 0 };
      let output = null;
      try {
        output = Component(props);
      } catch (error) {
        inst.error = error;
        output = null;
      } finally {
        current = null;
      }
      const pending = inst.pendingEffects;
      for (const item of pending) {
        const previousEffect = inst.effects[item.index];
        if (previousEffect && typeof previousEffect.cleanup === 'function') {
          try { previousEffect.cleanup(); } catch (error) { notes.push('effect cleanup error: ' + String(error && error.message ? error.message : error)); }
        }
        let cleanup = undefined;
        try {
          cleanup = item.callback();
        } catch (error) {
          notes.push('effect error: ' + String(error && error.message ? error.message : error));
        }
        inst.effects[item.index] = { deps: item.deps, cleanup: cleanup };
      }
      return output;
    }
    const element = run();
    return {
      element: element,
      inst: inst,
      rerender: () => run(),
      unmount: () => {
        for (const key of Object.keys(inst.effects)) {
          const effect = inst.effects[key];
          if (effect && typeof effect.cleanup === 'function') {
            try { effect.cleanup(); } catch (error) {}
          }
        }
      }
    };
  }

  return {
    createElement,
    Fragment: 'Fragment',
    useState,
    useRef,
    useEffect,
    useMemo,
    useCallback,
    useId,
    render
  };
}

function createMockPrimitives() {
  return {
    IconDatabaseOutlineRegular: function IconDatabaseOutlineRegular() {
      return { $$typeof: 'element', type: 'svg', props: {} };
    }
  };
}

const mockRequireTable = (react, overrides) => {
  const table = {
    'react': react,
    'react-dom': { createPortal: (child, container) => ({ __portal: true, child: child, container: container }) },
    '@deepseek-ai/dsh-client-ui-primitives': createMockPrimitives()
  };
  if (overrides) {
    for (const key of Object.keys(overrides)) table[key] = overrides[key];
  }
  return (specifier) => {
    if (!(specifier in table)) throw new Error('mock require missed module table entry: ' + specifier);
    const value = table[specifier];
    if (value === null) throw new Error('mock require unavailable: ' + specifier);
    return value;
  };
};

function materialize(options) {
  const react = createMiniReact();
  const factory = loaderCalls[loaderCalls.length - 1].factory;
  const requireMock = mockRequireTable(react, options && options.requireOverrides);
  const exports = factory(requireMock);
  return { exports: exports, react: react, require: requireMock };
}

// ---------------------------------------------------------------------------
// Fake Cordis context recording registrations.
// ---------------------------------------------------------------------------

function createFakeContext(options) {
  const state = {
    effects: [],
    localeRegistrations: [],
    binds: [],
    injects: [],
    registrations: [],
    errors: []
  };
  const services = (options && options.services) || {};
  const bindTranslate = (ns) => (key, params) => {
    const dictionaries = state.localeRegistrations.length > 0 ? state.localeRegistrations[state.localeRegistrations.length - 1].dictionaries : {};
    const template = dictionaries.zh && dictionaries.zh[key] !== undefined ? dictionaries.zh[key] : key;
    if (!params) return template;
    let result = '';
    let index = 0;
    while (index < template.length) {
      const open = template.indexOf('{', index);
      if (open === -1) { result += template.slice(index); break; }
      const close = template.indexOf('}', open);
      if (close === -1) { result += template.slice(index); break; }
      result += template.slice(index, open);
      const name = template.slice(open + 1, close);
      result += Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : template.slice(open, close + 1);
      index = close + 1;
    }
    return result;
  };
  const ctx = {
    effect(callback, label) {
      try {
        const dispose = callback();
        state.effects.push({ label: label, dispose: dispose });
        return () => { if (typeof dispose === 'function') dispose(); };
      } catch (error) {
        state.errors.push('effect ' + String(label) + ': ' + String(error && error.message ? error.message : error));
        return () => {};
      }
    },
    get(name) {
      return services[name];
    },
    locale: {
      register(ns, dictionaries) {
        state.localeRegistrations.push({ ns: ns, dictionaries: dictionaries });
        return () => {};
      },
      bind(ns) {
        state.binds.push(ns);
        return bindTranslate(ns);
      },
      getLocale() {
        return { active: 'zh', locales: [{ id: 'zh' }, { id: 'en' }], revision: 1 };
      },
      subscribe(callback) {
        state.localeSubscribers.push(callback);
        return () => {};
      }
    },
    slots: {
      inject(key, callback) {
        state.injects.push(key);
        try {
          callback();
        } catch (error) {
          state.errors.push('inject ' + key + ': ' + String(error && error.message ? error.message : error));
        }
      },
      register(options, component) {
        state.registrations.push({ options: options, component: component });
        return () => {};
      }
    }
  };
  state.localeSubscribers = [];
  state.disposeAll = () => {
    for (const effect of state.effects) {
      if (typeof effect.dispose === 'function') {
        try { effect.dispose(); } catch (error) { state.errors.push('dispose: ' + String(error)); }
      }
    }
  };
  state.ctx = ctx;
  return state;
}

// ---------------------------------------------------------------------------
// jsdom-free fake document (supports only the selectors this bundle uses).
// ---------------------------------------------------------------------------

function isSelectorNameChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95;
}

function parseSimpleSelector(selector) {
  const parsed = { tag: '', classes: [], attributes: [] };
  let index = 0;
  while (index < selector.length && isSelectorNameChar(selector.charCodeAt(index))) {
    parsed.tag += selector.charAt(index);
    index += 1;
  }
  while (index < selector.length) {
    const marker = selector.charAt(index);
    if (marker === '.') {
      index += 1;
      let className = '';
      while (index < selector.length && isSelectorNameChar(selector.charCodeAt(index))) {
        className += selector.charAt(index);
        index += 1;
      }
      parsed.classes.push(className);
    } else if (marker === '[') {
      index += 1;
      let name = '';
      while (index < selector.length && selector.charAt(index) !== '=' && selector.charAt(index) !== ']') {
        name += selector.charAt(index);
        index += 1;
      }
      let value = null;
      if (selector.charAt(index) === '=') {
        index += 1;
        if (selector.charAt(index) === '"' || selector.charAt(index) === "'") index += 1;
        value = '';
        while (index < selector.length && selector.charAt(index) !== '"' && selector.charAt(index) !== "'" && selector.charAt(index) !== ']') {
          value += selector.charAt(index);
          index += 1;
        }
        if (selector.charAt(index) === '"' || selector.charAt(index) === "'") index += 1;
      }
      while (index < selector.length && selector.charAt(index) !== ']') index += 1;
      index += 1;
      parsed.attributes.push({ name: name, value: value });
    } else {
      index += 1;
    }
  }
  return parsed;
}

function matchesSimple(element, selector) {
  if (!element || typeof element.tagName !== 'string') return false;
  const parsed = parseSimpleSelector(selector);
  if (parsed.tag !== '' && element.tagName !== parsed.tag.toUpperCase()) return false;
  for (const className of parsed.classes) {
    if (element.className.split(' ').indexOf(className) === -1) return false;
  }
  for (const attribute of parsed.attributes) {
    const actual = element.getAttribute(attribute.name);
    if (attribute.value === null) {
      if (actual === null) return false;
    } else if (actual !== attribute.value) {
      return false;
    }
  }
  return true;
}

function splitSelectorParts(selector) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector.charAt(index);
    if (character === '[') depth += 1;
    if (character === ']') depth -= 1;
    if (character === ' ' && depth === 0) {
      if (current !== '') { parts.push(current); current = ''; }
    } else {
      current += character;
    }
  }
  if (current !== '') parts.push(current);
  return parts;
}

function descendantsOf(root) {
  const found = [];
  const visit = (element) => {
    const children = element.children || [];
    for (const child of children) {
      if (!child) continue;
      found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function queryAll(root, selector) {
  const parts = splitSelectorParts(selector);
  const last = parts[parts.length - 1];
  const candidates = descendantsOf(root).filter((element) => matchesSimple(element, last));
  if (parts.length === 1) return candidates;
  const ancestors = parts.slice(0, -1);
  return candidates.filter((candidate) => {
    let node = candidate.parentNode;
    while (node) {
      if (matchesSimple(node, ancestors[ancestors.length - 1])) return true;
      node = node.parentNode;
    }
    return false;
  });
}

function createFakeElement(tag, doc) {
  const element = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parentNode: null,
    textContent: '',
    title: '',
    className: '',
    attributes: {},
    dataset: {},
    ownerDocument: doc,
    appendChild(child) {
      if (child && typeof child === 'object') {
        child.parentNode = element;
        element.children.push(child);
      }
      return child;
    },
    removeChild(child) {
      const index = element.children.indexOf(child);
      if (index !== -1) element.children.splice(index, 1);
      if (child) child.parentNode = null;
      return child;
    },
    remove() {
      if (element.parentNode) element.parentNode.removeChild(element);
    },
    setAttribute(name, value) {
      element.attributes[String(name)] = String(value);
    },
    getAttribute(name) {
      const key = String(name);
      return Object.prototype.hasOwnProperty.call(element.attributes, key) ? element.attributes[key] : null;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector(selector) {
      const found = queryAll(element, selector);
      return found.length > 0 ? found[0] : null;
    },
    querySelectorAll(selector) {
      return queryAll(element, selector);
    },
    closest(selector) {
      let node = element;
      while (node) {
        if (matchesSimple(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    },
    contains(node) {
      if (node === element) return true;
      let current = node;
      while (current) {
        if (current === element) return true;
        current = current.parentNode;
      }
      return false;
    }
  };
  return element;
}

function createFakeDocument() {
  const doc = {
    head: null,
    body: null,
    documentElement: null,
    createElement(tag) {
      return createFakeElement(tag, doc);
    },
    querySelector(selector) {
      const fromBody = queryAll(doc.body, selector);
      if (fromBody.length > 0) return fromBody[0];
      const fromHead = queryAll(doc.head, selector);
      return fromHead.length > 0 ? fromHead[0] : null;
    },
    querySelectorAll(selector) {
      return queryAll(doc.body, selector);
    },
    addEventListener() {},
    removeEventListener() {}
  };
  doc.head = createFakeElement('head', doc);
  doc.body = createFakeElement('body', doc);
  doc.documentElement = createFakeElement('html', doc);
  return doc;
}

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

const PRICING = {
  currency: 'CNY',
  unitTokens: 1000000,
  peakHours: [[9, 12], [14, 18]],
  weekendValley: true,
  weekendValleyFrom: Date.UTC(2026, 7, 22, 16, 0, 0),
  holidays: [
    '2026-01-01', '2026-01-02', '2026-01-03',
    '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
    '2026-04-04', '2026-04-05', '2026-04-06',
    '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
    '2026-06-19', '2026-06-20', '2026-06-21',
    '2026-09-25', '2026-09-26', '2026-09-27',
    '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07'
  ],
  models: {
    'deepseek-flash': { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
    'deepseek-v4-pro': { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] }
  },
  fallback: 'deepseek-flash'
};

const TOKEN_USAGE = { uncachedInputTokens: 980, cacheReadTokens: 12544, cacheWriteTokens: 0, outputTokens: 635 };

const COST_USAGE = {
  v: 1,
  currency: 'CNY',
  unitTokens: 1000000,
  total: { cost: 0.02740772, input: 980, cacheRead: 12544, cacheWrite: 0, output: 635, tokens: 14159 },
  models: [{ model: 'deepseek-flash', cost: 0.02740772, input: 980, cacheRead: 12544, cacheWrite: 0, output: 635 }],
  turns: [{ turn: 3, cost: 0.02740772, time: Date.UTC(2026, 10, 4, 14, 41), peak: false, mixed: false, input: 980, cacheRead: 12544, cacheWrite: 0, output: 635 }],
  pricing: PRICING,
  updatedAt: Date.UTC(2026, 10, 4, 14, 41)
};

function bjTime(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0);
}

function flushAnimationFrames() {
  while (rafQueue.length > 0) {
    const callback = rafQueue.shift();
    callback();
  }
}

function textOf(element) {
  if (element === null || element === undefined) return '';
  if (typeof element === 'string' || typeof element === 'number') return String(element);
  let text = '';
  if (element.props) {
    const children = element.props.children;
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) text += textOf(child);
  }
  return text;
}

function findElement(node, predicate) {
  if (!node) return null;
  if (typeof node === 'object' && predicate(node)) return node;
  const children = node.props && node.props.children !== undefined ? node.props.children : null;
  const list = Array.isArray(children) ? children : children === null ? [] : [children];
  for (const child of list) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

function findButton(node) {
  return findElement(node, (element) => element.type === 'button');
}

// ---------------------------------------------------------------------------
// 1. Bundle shape.
// ---------------------------------------------------------------------------

check('loader registration', () => {
  eq(loaderCalls.length, 1, 'loader calls');
  eq(loaderCalls[0].id, NS, 'bundle id');
  eq(typeof loaderCalls[0].factory, 'function', 'factory type');
});

const client = materialize({});
const exportsObject = client.exports;
check('bundle exports', () => {
  eq(exportsObject.name, 'dsh-cost-meter-client', 'name');
  eq(JSON.stringify(exportsObject.inject), JSON.stringify(['slots', 'locale']), 'inject');
  eq(typeof exportsObject.apply, 'function', 'apply');
  ok(exportsObject._internals && typeof exportsObject._internals === 'object', '_internals');
});

const internals = exportsObject._internals;

// ---------------------------------------------------------------------------
// 2. apply() registrations + locale dictionaries + client-active POST.
// ---------------------------------------------------------------------------

const fake = createFakeContext({});
const postedBefore = posted.length;
exportsObject.apply(fake.ctx);

check('apply records no effect errors', () => eq(fake.errors.length, 0, 'effect errors: ' + JSON.stringify(fake.errors)));
check('locale dictionary registered once', () => {
  eq(fake.localeRegistrations.length, 1, 'locale registrations');
  eq(fake.localeRegistrations[0].ns, NS, 'namespace');
  const dictionaries = fake.localeRegistrations[0].dictionaries;
  eq(JSON.stringify(Object.keys(dictionaries.zh).sort()), JSON.stringify(Object.keys(dictionaries.en).sort()), 'zh/en key parity');
  eq(Object.keys(dictionaries.zh).length, 27, 'key count');
  eq(dictionaries.zh['usage.dialogTitle'], '用量与费用', 'zh title');
  eq(dictionaries.en['usage.dialogTitle'], 'Usage & cost', 'en title');
  eq(dictionaries.zh['usage.ratesHint'], '依次为：缓存命中/未命中输入/输出', 'zh rates hint');
});
check('slots injected for all three seats', () => {
  eq(JSON.stringify(fake.injects), JSON.stringify(['conversation.composer.dock', 'conversation.chat.turnTail', 'conversation.chat.assistant-actions']), 'injects');
});
check('three registrations captured', () => eq(fake.registrations.length, 3, 'registrations'));

const registrationBySlot = {};
for (const registration of fake.registrations) registrationBySlot[registration.options.name] = registration;

check('composer dock replaces usage with priority -1', () => {
  const registration = registrationBySlot['conversation.composer.dock'];
  ok(registration, 'composer registration');
  eq(registration.options.id, 'usage', 'id');
  eq(registration.options.order, 1, 'order');
  eq(registration.options.priority, -1, 'priority');
  eq(registration.options.locale, NS, 'locale seat');
  eq(typeof registration.component, 'function', 'component');
  const injected = registration.options.inject();
  ok(injected.hooks && injected.hooks.performanceUsage, 'performanceUsage hook');
  eq(typeof injected.hooks.performanceUsage.getSnapshot, 'function', 'getSnapshot');
  eq(typeof injected.hooks.performanceUsage.subscribe, 'function', 'subscribe');
  eq(injected.hooks.performanceUsage.getSnapshot(), 'detailed', 'default mode');
});
check('turn tail registration has no priority', () => {
  const registration = registrationBySlot['conversation.chat.turnTail'];
  ok(registration, 'turnTail registration');
  eq(registration.options.id, 'usage-cost', 'id');
  eq(registration.options.order, 100, 'order');
  eq(registration.options.priority, undefined, 'priority absent');
});
check('assistant actions registration has no priority', () => {
  const registration = registrationBySlot['conversation.chat.assistant-actions'];
  ok(registration, 'assistant actions registration');
  eq(registration.options.id, 'usage-cost-chip', 'id');
  eq(registration.options.order, 100, 'order');
  eq(registration.options.priority, undefined, 'priority absent');
  const injected = registration.options.inject();
  ok(injected.hooks && injected.hooks.performanceUsage, 'performanceUsage hook');
});
check('client-active diagnostics POST', () => {
  const events = posted.slice(postedBefore).map((entry) => entry.body);
  const active = events.filter((body) => body && body.kind === 'client-active');
  eq(active.length, 1, 'client-active count');
  eq(active[0].version, '0.2.1', 'version');
  eq(active[0].primitivesOk, true, 'primitivesOk');
  eq(active[0].errors.length, 0, 'errors empty');
  const registrationsPosted = active[0].registrations;
  const expected = ['locale:dsh-cost-meter', 'usage#conversation.composer.dock', 'usage-cost#conversation.chat.turnTail', 'usage-cost-chip#conversation.chat.assistant-actions'];
  eq(JSON.stringify(registrationsPosted.slice().sort()), JSON.stringify(expected.slice().sort()), 'registration ledger');
  eq(posted[posted.length - 1].url, '/dsh-cost-meter/status', 'status URL');
  eq(posted[posted.length - 1].init.method, 'POST', 'method');
});
check('ctx.effect disposers are safe', () => {
  fake.disposeAll();
  eq(fake.errors.length, 0, 'dispose errors');
});

// ---------------------------------------------------------------------------
// 3. Formatters (DESIGN 3.5 / 4.4).
// ---------------------------------------------------------------------------

check('formatMoney', () => {
  eq(internals.formatMoney(0.00377088), '¥0.0038', '0.00377088');
  eq(internals.formatMoney(0.02740772), '¥0.0274', '0.02740772');
  eq(internals.formatMoney(0.45), '¥0.45', '0.45');
  eq(internals.formatMoney(6.005), '¥6.01', '6.005');
  eq(internals.formatMoney(1), '¥1.00', '1');
  eq(internals.formatMoney(0), '¥0.00', '0');
  eq(internals.formatMoney(0.05), '¥0.05', '0.05');
  eq(internals.formatMoney(1234.5), '¥1234.50', '1234.5');
});
check('formatTokensCompact', () => {
  eq(internals.formatTokensCompact(517), '517', '517');
  eq(internals.formatTokensCompact(1234), '1.2K', '1234');
  eq(internals.formatTokensCompact(2000), '2K', '2000');
  eq(internals.formatTokensCompact(517000), '517K', '517000');
  eq(internals.formatTokensCompact(1000000), '1M', '1000000');
  eq(internals.formatTokensCompact(1200000), '1.2M', '1200000');
});
check('formatTokensExact', () => {
  eq(internals.formatTokensExact(0), '0', 'zero');
  eq(internals.formatTokensExact(999), '999', '999');
  eq(internals.formatTokensExact(1234567), '1,234,567', '1234567');
});
check('formatPercent', () => {
  eq(internals.formatPercent(0.5), '50', '0.5');
  eq(internals.formatPercent(0.1234), '12.3', '0.1234');
  eq(internals.formatPercent(1), '100', '1');
  eq(internals.formatPercent(null), null, 'null');
});
check('modelPriceFor', () => {
  eq(internals.modelPriceFor(PRICING, 'deepseek-v4-pro').known, true, 'exact');
  eq(internals.modelPriceFor(PRICING, 'deepseek-v4-flash').known, false, 'alias falls back');
  eq(JSON.stringify(internals.modelPriceFor(PRICING, 'deepseek-v4-flash').price), JSON.stringify(PRICING.models['deepseek-flash']), 'alias uses fallback price');
});

// ---------------------------------------------------------------------------
// 4. isPeakAt boundaries (DESIGN 3.5).
// ---------------------------------------------------------------------------

check('isPeakAt boundaries', () => {
  const peak = internals.isPeakAt;
  eq(peak(bjTime(2026, 11, 4, 9, 0), PRICING), true, 'wed 09:00');
  eq(peak(bjTime(2026, 11, 4, 11, 59), PRICING), true, 'wed 11:59');
  eq(peak(bjTime(2026, 11, 4, 12, 0), PRICING), false, 'wed 12:00');
  eq(peak(bjTime(2026, 11, 4, 14, 0), PRICING), true, 'wed 14:00');
  eq(peak(bjTime(2026, 11, 4, 17, 59), PRICING), true, 'wed 17:59');
  eq(peak(bjTime(2026, 11, 4, 18, 0), PRICING), false, 'wed 18:00');
  eq(peak(bjTime(2026, 11, 4, 8, 59), PRICING), false, 'wed 08:59');
  eq(peak(bjTime(2026, 11, 7, 10, 0), PRICING), false, 'sat 10:00');
  eq(peak(bjTime(2026, 10, 1, 10, 0), PRICING), false, 'holiday 10:00');
  eq(peak(bjTime(2026, 8, 22, 10, 0), PRICING), true, 'sat before weekend valley');
  eq(peak(bjTime(2026, 8, 23, 10, 0), PRICING), false, 'sun after weekend valley');
});

// ---------------------------------------------------------------------------
// 5. Components: pill (both modes, dialog), augmenter, chip.
// ---------------------------------------------------------------------------

const componentProps = (mode, tokenUsage, costUsage) => ({
  t: (key, params) => {
    const dictionaries = fake.localeRegistrations[0].dictionaries;
    let template = dictionaries.zh[key];
    if (template === undefined) return key;
    if (!params) return template;
    let result = '';
    let index = 0;
    while (index < template.length) {
      const open = template.indexOf('{', index);
      if (open === -1) { result += template.slice(index); break; }
      const close = template.indexOf('}', open);
      if (close === -1) { result += template.slice(index); break; }
      result += template.slice(index, open);
      const name = template.slice(open + 1, close);
      result += Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : template.slice(open, close + 1);
      index = close + 1;
    }
    return result;
  },
  useProjection: (key) => (key === 'tokenUsage' ? tokenUsage : key === 'usageCost' ? costUsage : undefined),
  usePerformanceUsage: (selector) => selector(mode)
});

check('pill detailed render', () => {
  const render = client.react.render(internals.UsageCostPill, componentProps('detailed', TOKEN_USAGE, COST_USAGE));
  ok(render.element, 'element');
  eq(render.inst.error, null, 'render error: ' + String(render.inst.error && render.inst.error.message));
  const button = findButton(render.element);
  ok(button, 'button trigger');
  eq(button.props['aria-haspopup'], 'dialog', 'aria-haspopup');
  eq(textOf(button), '14.2K tok · ¥0.0274', 'button label');
  const mounted = posted.filter((entry) => entry.body && entry.body.kind === 'usage-pill-mounted');
  eq(mounted.length, 1, 'usage-pill-mounted count');
  eq(mounted[0].body.label, '14.2K tok · ¥0.0274', 'mounted label');
  eq(mounted[0].body.hasTokenUsage, true, 'hasTokenUsage');
  eq(mounted[0].body.hasUsageCost, true, 'hasUsageCost');
});
check('pill compact render is a non-interactive span', () => {
  const render = client.react.render(internals.UsageCostPill, componentProps('compact', TOKEN_USAGE, COST_USAGE));
  ok(render.element, 'element');
  const button = findButton(render.element);
  eq(button, null, 'no button in compact mode');
  includes(textOf(render.element), '¥0.0274', 'compact money');
  includes(textOf(render.element), '缓存命中 92.8%', 'compact cache hit');
});
check('pill renders null without projections', () => {
  const render = client.react.render(internals.UsageCostPill, componentProps('detailed', undefined, undefined));
  eq(render.element, null, 'null for no projections');
  eq(render.inst.error, null, 'no error');
});
check('pill dialog opens through a portal', () => {
  globalThis.document = createFakeDocument();
  try {
    internals.setActiveLocale('zh');
    const render = client.react.render(internals.UsageCostPill, componentProps('detailed', TOKEN_USAGE, COST_USAGE));
    const button = findButton(render.element);
    button.props.onClick();
    const output = render.rerender();
    const portal = findElement(output, (element) => element.__portal === true);
    ok(portal, 'portal element');
    ok(portal.child, 'portal child');
    eq(render.inst.error, null, 'dialog render error');
    const dialogText = textOf(portal.child);
    includes(dialogText, '用量与费用', 'dialog title');
    includes(dialogText, '14,159', 'exact token total');
    includes(dialogText, '未缓存输入', 'uncached input row');
    includes(dialogText, '缓存读取', 'cache read row');
    includes(dialogText, '会话累计', 'session total');
    includes(dialogText, '计费时段', 'billing period row');
    includes(dialogText, 'deepseek-flash', 'model row');
    includes(dialogText, '谷 0.02/1/4 · 峰 0.04/2/8 元/M', 'rate line');
    includes(dialogText, '金额按官方价目估算，仅供参考', 'estimated note');
  } finally {
    delete globalThis.document;
  }
});
check('augmenter populates module map and reports mount', () => {
  const render = client.react.render(internals.TurnCostAugmenter, {
    t: componentProps('detailed', TOKEN_USAGE, COST_USAGE).t,
    turn: 3,
    useProjection: (key) => (key === 'usageCost' ? COST_USAGE : undefined),
    usePerformanceUsage: (selector) => selector('detailed')
  });
  const marker = findElement(render.element, (element) => element.props && element.props['data-dsh-cost-marker'] !== undefined);
  ok(marker, 'marker span');
  eq(marker.props.style.display, 'none', 'marker hidden');
  const info = internals.getTurnCostMap().get(3);
  ok(info, 'turn cost map entry');
  eq(info.cost, 0.02740772, 'turn cost');
  includes(info.title, '本轮费用 ¥0.0274', 'title');
  includes(info.ddTurn, '¥0.0274', 'dd text');
  const mounted = posted.filter((entry) => entry.body && entry.body.kind === 'turn-augmenter-mounted');
  eq(mounted.length, 1, 'turn-augmenter-mounted count');
  eq(mounted[0].body.turn, 3, 'mounted turn');
  eq(mounted[0].body.hasCost, true, 'mounted hasCost');
});
check('augmenter renders null without cost data', () => {
  const render = client.react.render(internals.TurnCostAugmenter, {
    t: componentProps('detailed', TOKEN_USAGE, undefined).t,
    turn: 9,
    useProjection: () => undefined,
    usePerformanceUsage: (selector) => selector('detailed')
  });
  eq(render.element, null, 'null without data');
  eq(render.inst.error, null, 'no render error');
});
check('chip is hidden outside compact mode', () => {
  const render = client.react.render(internals.TurnCostChip, {
    t: componentProps('detailed', TOKEN_USAGE, COST_USAGE).t,
    useProjection: (key) => (key === 'usageCost' ? COST_USAGE : undefined),
    usePerformanceUsage: (selector) => selector('detailed')
  });
  eq(render.element, null, 'null in detailed mode');
  eq(render.inst.error, null, 'no render error');
});
check('chip is DOM-safe in compact mode without a real tail', () => {
  const render = client.react.render(internals.TurnCostChip, {
    t: componentProps('compact', TOKEN_USAGE, COST_USAGE).t,
    useProjection: (key) => (key === 'usageCost' ? COST_USAGE : undefined),
    usePerformanceUsage: (selector) => selector('compact')
  });
  ok(render.element, 'marker element');
  eq(render.inst.error, null, 'no render error');
});

// ---------------------------------------------------------------------------
// 6. DOM augmentation against the fake document.
// ---------------------------------------------------------------------------

check('DOM augmentation adds inline cost and dialog rows', () => {
  const doc = createFakeDocument();
  const tail = doc.createElement('div');
  tail.setAttribute('data-turn-tail', '3');
  tail.dataset.turn = '3';
  const usageButton = doc.createElement('button');
  usageButton.setAttribute('aria-haspopup', 'dialog');
  tail.appendChild(usageButton);
  const openButton = doc.createElement('button');
  openButton.setAttribute('aria-haspopup', 'dialog');
  openButton.setAttribute('aria-expanded', 'true');
  tail.appendChild(openButton);
  const detailsList = doc.createElement('dl');
  detailsList.setAttribute('data-turn-usage-details', '');
  doc.body.appendChild(tail);
  doc.body.appendChild(detailsList);

  internals.applyDomAugmentation(doc);
  const inline = usageButton.children.filter((child) => child.className === 'dsh-cost-inline');
  eq(inline.length, 1, 'inline span appended');
  eq(inline[0].textContent, ' · ¥0.0274', 'inline text');
  includes(inline[0].title, '本轮费用 ¥0.0274', 'inline title');
  eq(detailsList.children.length, 6, 'dialog rows appended');
  eq(detailsList.children[0].textContent, '本轮费用', 'dt turn cost');
  includes(detailsList.children[1].textContent, '¥0.0274', 'dd turn cost');
  eq(detailsList.children[2].textContent, '会话累计', 'dt session total');
  eq(detailsList.children[3].textContent, '¥0.0274', 'dd session total');
  eq(detailsList.children[4].textContent, '计费时段', 'dt billing');
  includes(detailsList.children[5].textContent, '空闲', 'dd billing period');
  includes(detailsList.children[5].textContent, '谷 0.02/1/4', 'dd billing rates');

  internals.getTurnCostMap().delete(3);
  internals.applyDomAugmentation(doc);
  eq(usageButton.children.filter((child) => child.className === 'dsh-cost-inline').length, 0, 'inline removed without data');
  eq(detailsList.children.length, 0, 'dialog rows removed without data');
  internals.getTurnCostMap().set(3, internals.computeTurnInfo(COST_USAGE, 3, componentProps('detailed', TOKEN_USAGE, COST_USAGE).t));
});
check('DOM refresh is safe without a document', () => {
  delete globalThis.document;
  eq(typeof globalThis.document, 'undefined', 'no document');
  internals.applyDomAugmentation(null);
  internals.scheduleDomRefresh();
  flushAnimationFrames();
});
check('rAF-batched refresh from component effects reaches the DOM', () => {
  const doc = createFakeDocument();
  const tail = doc.createElement('div');
  tail.setAttribute('data-turn-tail', '3');
  const usageButton = doc.createElement('button');
  usageButton.setAttribute('aria-haspopup', 'dialog');
  tail.appendChild(usageButton);
  doc.body.appendChild(tail);
  globalThis.document = doc;
  internals.scheduleDomRefresh();
  eq(rafQueue.length, 1, 'one scheduled frame');
  flushAnimationFrames();
  eq(usageButton.children.filter((child) => child.className === 'dsh-cost-inline').length, 1, 'batched refresh applied');
  delete globalThis.document;
});

// ---------------------------------------------------------------------------
// 7. Red lines: missing primitives, MutationObserver lifecycle.
// ---------------------------------------------------------------------------

check('missing primitives skips slots but still reports client-active', () => {
  const instance = materialize({ requireOverrides: { '@deepseek-ai/dsh-client-ui-primitives': null } });
  const context = createFakeContext({});
  const before = posted.length;
  instance.exports.apply(context.ctx);
  eq(context.errors.length, 0, 'no effect errors');
  eq(context.registrations.length, 0, 'no slot registrations');
  const events = posted.slice(before).map((entry) => entry.body).filter((body) => body && body.kind === 'client-active');
  eq(events.length, 1, 'client-active still posted');
  eq(events[0].primitivesOk, false, 'primitivesOk false');
});
check('MutationObserver observes body and disconnects on dispose', () => {
  const doc = createFakeDocument();
  const observers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = null;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, options) {
      this.observed = { target: target, options: options };
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  const previousDocument = globalThis.document;
  const previousObserver = globalThis.MutationObserver;
  globalThis.document = doc;
  globalThis.MutationObserver = FakeMutationObserver;
  try {
    const instance = materialize({});
    const context = createFakeContext({});
    instance.exports.apply(context.ctx);
    eq(observers.length, 1, 'one observer');
    eq(observers[0].observed.target, doc.body, 'observes body');
    ok(observers[0].observed.options.childList, 'childList');
    ok(observers[0].observed.options.subtree, 'subtree');
    context.disposeAll();
    eq(observers[0].disconnected, true, 'disconnected on dispose');
  } finally {
    globalThis.document = previousDocument;
    globalThis.MutationObserver = previousObserver;
  }
});

// ---------------------------------------------------------------------------
// 8. Subagent cost section (0.2.0): separate rows, subtotal, grand total.
// ---------------------------------------------------------------------------

check('subagent section renders rows, subtotal and grand total', () => {
  const instance = materialize({});
  const internals = instance.exports._internals;
  const fakeT = (key, params) => {
    const table = internals.locale.zh;
    let template = table[key] !== undefined ? table[key] : key;
    if (params && typeof params === 'object') {
      for (const name of Object.keys(params)) template = template.split('{' + name + '}').join(String(params[name]));
    }
    return template;
  };
  const section = internals.buildSubagentSection(fakeT, {
    status: 'ready',
    data: {
      children: [
        { id: 'child-a', depth: 1, label: '子智能体 A', cost: 0.5, tokens: 12345 },
        { id: 'child-b', depth: 2, label: '孙级 B', cost: 0.25, tokens: 6789 },
      ],
      subtotal: { cost: 0.75, tokens: 19134 },
    },
  }, 2.0);
  ok(section !== null, 'section element');
  eq(section.props['data-dsh-cost-subagents'], '2', 'child count attribute');
  const rendered = JSON.stringify(section);
  includes(rendered, '子智能体费用', 'section title');
  includes(rendered, '子智能体 A', 'row label');
  includes(rendered, '孙级 B', 'nested row label');
  includes(rendered, '¥0.75', 'subtotal text');
  includes(rendered, '合计（主会话 + 子智能体）', 'grand total label');
  includes(rendered, '¥2.75', 'grand total value');
  const loading = internals.buildSubagentSection(fakeT, { status: 'idle', data: null }, 1);
  includes(JSON.stringify(loading), '正在统计子智能体费用', 'loading placeholder');
  const errored = internals.buildSubagentSection(fakeT, { status: 'error', data: null }, 1);
  includes(JSON.stringify(errored), '子智能体费用获取失败', 'error placeholder');
  const empty = internals.buildSubagentSection(fakeT, { status: 'ready', data: { children: [], subtotal: { cost: 0, tokens: 0 } } }, 1);
  includes(JSON.stringify(empty), '无子智能体', 'empty placeholder');
});

// ---------------------------------------------------------------------------
// Summary.
// ---------------------------------------------------------------------------

console.log('PASS ' + passed + ' / ' + (passed + failures.length));
if (notes.length > 0) {
  console.log('NOTES:');
  for (const note of notes) console.log('  - ' + note);
}
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const failure of failures) console.log('  - ' + failure);
  process.exitCode = 1;
} else {
  console.log('ALL CLIENT HARNESS CHECKS PASSED');
}
// Explicit exit: component effects may leave polling timers behind; this is a test script.
process.exit(failures.length > 0 ? 1 : 0);
