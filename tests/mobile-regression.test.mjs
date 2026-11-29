import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const executableSource = source.replace('export { cleanExtensionData };', '') + `
globalThis.__mfiTest = {
    initMobileFocusInterceptor,
    initExternalKeyboardViewportFix,
    initPastePerformanceFix,
    createDefaultSettings,
    ensureSettingsPanel,
    setSettings() {
        mfiSettings = createDefaultSettings();
        mfiSettingsLoaded = true;
    },
};
`;

class FakeEvent {
    constructor(type, init = {}) {
        this.type = type;
        this.bubbles = init.bubbles === true;
        this.inputType = init.inputType || '';
        this.isComposing = init.isComposing === true;
        this.data = init.data ?? null;
        this.stopped = false;
    }

    preventDefault() {
        this.defaultPrevented = true;
    }

    stopImmediatePropagation() {
        this.stopped = true;
    }
}

class FakeInputEvent extends FakeEvent {}

class FakeEventTarget {
    constructor() {
        this.listeners = new Map();
    }

    addEventListener(type, listener, options = {}) {
        const capture = options === true || options.capture === true;
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push({ listener, capture });
    }

    removeEventListener(type, listener, options = {}) {
        const capture = options === true || options.capture === true;
        const listeners = this.listeners.get(type) || [];
        this.listeners.set(type, listeners.filter((entry) => entry.listener !== listener || entry.capture !== capture));
    }

    dispatchEvent(event) {
        const path = [];
        for (let node = this; node; node = node.parentNode) path.push(node);
        event.target = this;

        for (const node of path.slice().reverse()) {
            for (const entry of node.listeners.get(event.type) || []) {
                if (entry.capture) entry.listener(event);
                if (event.stopped) return !event.defaultPrevented;
            }
        }
        for (const node of path) {
            for (const entry of node.listeners.get(event.type) || []) {
                if (!entry.capture) entry.listener(event);
                if (event.stopped) return !event.defaultPrevented;
            }
        }
        return !event.defaultPrevented;
    }
}

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    values() {
        return new Set(this.element.className.split(/\s+/).filter(Boolean));
    }

    add(...names) {
        const values = this.values();
        names.forEach((name) => values.add(name));
        this.element.className = [...values].join(' ');
    }

    remove(...names) {
        const values = this.values();
        names.forEach((name) => values.delete(name));
        this.element.className = [...values].join(' ');
    }

    contains(name) {
        return this.values().has(name);
    }
}

class FakeStyle {
    constructor() {
        this.values = new Map();
    }

    setProperty(name, value) {
        this.values.set(name, String(value));
    }

    getPropertyValue(name) {
        return this.values.get(name) || '';
    }

    removeProperty(name) {
        this.values.delete(name);
    }
}

class FakeElement extends FakeEventTarget {
    constructor(tagName, document) {
        super();
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.id = '';
        this.className = '';
        this.children = [];
        this.parentNode = null;
        this.style = new FakeStyle();
        this.dataset = {};
        this.attributes = new Map();
        this.classList = new FakeClassList(this);
        this.textContent = '';
        this.isConnected = false;
        this.readOnly = false;
        this.disabled = false;
    }

    matches(selector) {
        return selector.split(',').some((part) => {
            const value = part.trim();
            if (/^[a-z]+$/i.test(value)) return this.tagName === value.toUpperCase();
            if (value.startsWith('#')) return this.id === value.slice(1);
            if (value.startsWith('[contenteditable')) return this.attributes.get('contenteditable') !== 'false';
            return false;
        });
    }

    closest(selector) {
        for (let node = this; node; node = node.parentNode) {
            if (node.matches && node.matches(selector)) return node;
        }
        return null;
    }

    focus() {
        this.ownerDocument.activeElement = this;
        this.dispatchEvent(new FakeEvent('focusin'));
    }

    append(...nodes) {
        nodes.forEach((node) => this.appendChild(node));
    }

    appendChild(node) {
        if (node.parentNode) node.parentNode.removeChild(node);
        node.parentNode = this;
        node.isConnected = this.isConnected;
        this.children.push(node);
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        node.isConnected = false;
        return node;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    contains(node) {
        for (let current = node; current; current = current.parentNode) {
            if (current === this) return true;
        }
        return false;
    }

    querySelectorAll(selector) {
        const matches = [];
        const visit = (element) => {
            element.children.forEach((child) => {
                if (selector === 'input[data-mfi-feature]'
                    && child.tagName === 'INPUT'
                    && child.dataset.mfiFeature) {
                    matches.push(child);
                }
                visit(child);
            });
        };
        visit(this);
        return matches;
    }

    getBoundingClientRect() {
        const window = this.ownerDocument.defaultView;
        const root = this.ownerDocument.documentElement;
        const frozenBody = Number.parseFloat(root.style.getPropertyValue('--mfi-external-kb-body-h'));
        const frozenSheld = Number.parseFloat(root.style.getPropertyValue('--mfi-external-kb-sheld-h'));
        let height = window.innerHeight;
        if (this.id === 'sheld') height = window.innerHeight - 36;
        if (this.id === 'chat') height = window.innerHeight - 75.5;
        if (this.id === 'send_textarea') height = 36;
        if (root.classList.contains('mfi-external-kb-freeze')) {
            if (this.id === 'body') height = frozenBody;
            if (this.id === 'sheld') height = frozenSheld;
        }
        return { x: 0, y: 0, width: window.innerWidth, height, bottom: height };
    }
}

class FakeDocument extends FakeEventTarget {
    constructor(window) {
        super();
        this.defaultView = window;
        this.readyState = 'complete';
        this.visibilityState = 'visible';
        this.documentElement = new FakeElement('html', this);
        this.documentElement.parentNode = this;
        this.documentElement.isConnected = true;
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.body.id = 'body';
        this.documentElement.append(this.head, this.body);
        this.activeElement = this.body;
        this.__hasFocus = true;
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    createTextNode(text) {
        return { textContent: text, parentNode: null };
    }

    getElementById(id) {
        const visit = (element) => {
            if (element.id === id) return element;
            for (const child of element.children || []) {
                const found = visit(child);
                if (found) return found;
            }
            return null;
        };
        return visit(this.documentElement);
    }

    hasFocus() {
        return this.__hasFocus;
    }
}

function createEnvironment({ secondHost = true } = {}) {
    const window = new FakeEventTarget();
    const document = new FakeDocument(window);
    const context = {
        extensionSettings: {},
        isMobile: () => true,
        saveSettingsDebounced() {},
    };

    window.window = window;
    window.document = document;
    window.innerWidth = 412;
    window.innerHeight = 915;
    window.outerWidth = 412;
    window.outerHeight = 915;
    window.screenX = 0;
    window.screenY = 0;
    window.scrollX = 0;
    window.scrollY = 0;
    window.scrollTo = (x, y) => {
        window.scrollX = x;
        window.scrollY = y;
    };
    window.screen = { width: 412, height: 915, orientation: { type: 'portrait' } };
    window.navigator = { userAgent: 'Android Mobile' };
    window.ST_EXTENSION = true;
    window.SillyTavern = { getContext: () => context };
    window.matchMedia = () => ({ matches: false });
    window.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
    window.visualViewport = new FakeEventTarget();
    window.console = console;
    window.Event = FakeEvent;
    window.InputEvent = FakeInputEvent;
    window.Element = FakeElement;
    window.HTMLElement = FakeElement;
    window.MutationObserver = class {
        observe() {}
        disconnect() {}
    };

    const animationFrames = [];
    let nextFrame = 0;
    window.requestAnimationFrame = (callback) => {
        const id = ++nextFrame;
        animationFrames.push({ id, callback });
        return id;
    };
    window.cancelAnimationFrame = (id) => {
        const index = animationFrames.findIndex((frame) => frame.id === id);
        if (index >= 0) animationFrames.splice(index, 1);
    };

    const sheld = document.createElement('div');
    sheld.id = 'sheld';
    const chat = document.createElement('div');
    chat.id = 'chat';
    const textarea = document.createElement('textarea');
    textarea.id = 'send_textarea';
    textarea.value = '';
    sheld.append(chat, textarea);
    document.body.appendChild(sheld);
    textarea.isConnected = true;

    const firstHost = document.createElement('div');
    firstHost.id = 'extensions_settings';
    document.body.appendChild(firstHost);
    if (secondHost) {
        const host = document.createElement('div');
        host.id = 'extensions_settings2';
        document.body.appendChild(host);
    }

    const sandbox = vm.createContext({
        window,
        document,
        navigator: window.navigator,
        screen: window.screen,
        Event: FakeEvent,
        InputEvent: FakeInputEvent,
        Element: FakeElement,
        HTMLElement: FakeElement,
        MutationObserver: window.MutationObserver,
        console,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: window.requestAnimationFrame,
        cancelAnimationFrame: window.cancelAnimationFrame,
    });
    vm.runInContext(executableSource, sandbox, { filename: 'index.js' });

    return {
        window,
        document,
        context,
        textarea,
        sheld,
        test: sandbox.__mfiTest,
        flushAnimationFrames() {
            const frames = animationFrames.splice(0);
            frames.forEach((frame) => frame.callback(0));
        },
        resize(height) {
            window.innerHeight = height;
            window.outerHeight = height;
            window.dispatchEvent(new FakeEvent('resize'));
            window.visualViewport.dispatchEvent(new FakeEvent('resize'));
            this.flushAnimationFrames();
        },
    };
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('programmatic focus cannot open the mobile keyboard without a direct tap', () => {
    const env = createEnvironment();
    env.test.initMobileFocusInterceptor();

    env.textarea.focus();
    assert.equal(env.document.activeElement, env.document.body);

    env.window.__mobileFocusInterceptorDestroy__();
});

test('a tap only authorizes focus on the input that was actually touched', () => {
    const env = createEnvironment();
    const other = env.document.createElement('textarea');
    env.document.body.appendChild(other);
    env.test.initMobileFocusInterceptor();

    env.textarea.dispatchEvent(new FakeEvent('pointerdown'));
    env.textarea.focus();
    assert.equal(env.document.activeElement, env.textarea);

    env.document.activeElement = env.document.body;
    other.focus();
    assert.equal(env.document.activeElement, env.document.body);

    env.window.__mobileFocusInterceptorDestroy__();
});

test('tapping the main input clears readonly and restores focus', async () => {
    const env = createEnvironment();
    env.test.initMobileFocusInterceptor();
    env.textarea.readOnly = true;
    env.document.activeElement = env.document.body;

    env.textarea.dispatchEvent(new FakeEvent('pointerdown'));
    env.textarea.dispatchEvent(new FakeEvent('click'));
    await wait(10);

    assert.equal(env.textarea.readOnly, false);
    assert.equal(env.document.activeElement, env.textarea);

    env.window.__mobileFocusInterceptorDestroy__();
});

test('main input focus resets page displacement without touching chat scroll', async () => {
    const env = createEnvironment();
    env.test.initMobileFocusInterceptor();
    env.sheld.scrollTop = 240;
    env.window.scrollY = 180;

    env.textarea.dispatchEvent(new FakeEvent('pointerdown'));
    env.textarea.focus();
    assert.equal(env.window.scrollY, 0);
    assert.equal(env.sheld.scrollTop, 240);

    env.window.scrollY = 90;
    await wait(210);
    assert.equal(env.window.scrollY, 0);
    assert.equal(env.sheld.scrollTop, 240);

    env.window.__mobileFocusInterceptorDestroy__();
});

test('focused textarea keeps the main layout responsive when the page reports blur', async () => {
    const env = createEnvironment();
    env.test.initExternalKeyboardViewportFix();
    await wait(330);

    env.document.activeElement = env.textarea;
    env.document.__hasFocus = false;
    env.document.visibilityState = 'visible';
    env.resize(550);

    assert.equal(env.document.documentElement.classList.contains('mfi-external-kb-freeze'), false);
    assert.equal(env.document.body.getBoundingClientRect().height, 550);
    assert.equal(env.sheld.getBoundingClientRect().height, 514);

    env.window.__externalKeyboardViewportFixDestroy__();
});

test('external keyboard still freezes when no visible editable owns focus', async () => {
    const env = createEnvironment();
    env.test.initExternalKeyboardViewportFix();
    await wait(330);

    env.document.activeElement = env.document.body;
    env.document.__hasFocus = false;
    env.document.visibilityState = 'visible';
    env.resize(550);

    assert.equal(env.document.documentElement.classList.contains('mfi-external-kb-freeze'), true);
    assert.equal(env.document.body.getBoundingClientRect().height, 915);

    env.resize(915);
    assert.equal(env.document.documentElement.classList.contains('mfi-external-kb-freeze'), false);

    env.window.__externalKeyboardViewportFixDestroy__();
});

test('IME composition input is delivered once with its original metadata', async () => {
    const env = createEnvironment();
    env.test.initPastePerformanceFix();
    const received = [];
    env.textarea.addEventListener('input', (event) => received.push(event));

    env.textarea.value = '基线';
    env.textarea.dispatchEvent(new FakeInputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: '基线',
    }));
    received.length = 0;

    const composition = '这是模拟中文输入法组合输入过程中一次提交的较长文本';
    env.textarea.value = composition;
    env.textarea.dispatchEvent(new FakeInputEvent('input', {
        bubbles: true,
        inputType: 'insertCompositionText',
        isComposing: true,
        data: composition,
    }));

    assert.equal(received.length, 1);
    assert.equal(received[0].inputType, 'insertCompositionText');
    assert.equal(received[0].isComposing, true);
    assert.equal(received[0].data, composition);

    await wait(300);
    assert.equal(received.length, 1);
    env.window.__pastePerformanceFixDestroy__();
});

test('settings panel uses native drawer classes and the second extension host', () => {
    const env = createEnvironment();
    env.test.setSettings();

    assert.equal(env.test.ensureSettingsPanel(), true);
    const panel = env.document.getElementById('mfi-settings');
    assert.equal(panel.parentNode.id, 'extensions_settings2');
    assert.equal(panel.classList.contains('flexFlowColumn'), true);
    assert.equal(panel.children[0].classList.contains('userSettingsInnerExpandable'), true);
});

test('settings panel falls back to the original extension host', () => {
    const env = createEnvironment({ secondHost: false });
    env.test.setSettings();

    assert.equal(env.test.ensureSettingsPanel(), true);
    assert.equal(env.document.getElementById('mfi-settings').parentNode.id, 'extensions_settings');
});
