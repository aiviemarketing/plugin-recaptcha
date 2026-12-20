const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../Assets/js/get-token.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function createForm(id, { legacy = false } = {}) {
    const listeners = {};
    const submissions = [];
    const error = { textContent: '', style: {} };
    const form = {
        id,
        isConnected: true,
        dataset: { mauticForm: id },
        addEventListener(name, callback) {
            listeners[name] = callback;
        },
        querySelector() {
            return input;
        },
        requestSubmit(submitter) {
            return Promise.resolve(submit(submitter));
        },
    };
    const input = {
        id: `mauticform_input_${id}_recaptcha`,
        name: 'mauticform[recaptcha]',
        value: '',
        form,
        parentElement: { id: `mauticform_${id}_recaptcha` },
        nextElementSibling: error,
        dataset: legacy ? {} : { recaptchaSiteKey: `key-${id}`, recaptchaAction: 'mautic_form', recaptchaLocale: 'de' },
    };

    function submit(submitter) {
        const event = {
            submitter,
            defaultPrevented: false,
            preventedFromReachingMautic: false,
            preventDefault() { this.defaultPrevented = true; },
            stopImmediatePropagation() { this.preventedFromReachingMautic = true; },
        };
        const result = listeners.submit(event);
        if (!event.preventedFromReachingMautic) {
            submissions.push({ token: input.value, submitter });
            listeners.formdata();
        }
        return result;
    }

    return { form, input, error, submit, submissions };
}

function setup(forms, { callbacks = {}, loadScripts = true, readyState = 'complete' } = {}) {
    const requests = [];
    const scripts = [];
    const intervals = [];
    let now = 1000;
    const window = {
        MauticFormCallback: callbacks,
        grecaptcha: {
            enterprise: {
                ready(callback) { callback(); },
                execute(siteKey, { action }) {
                    return new Promise((resolve, reject) => requests.push({ siteKey, action, resolve, reject }));
                },
            },
        },
    };
    const documentEvents = new EventTarget();
    const document = {
        readyState,
        addEventListener: documentEvents.addEventListener.bind(documentEvents),
        querySelectorAll: () => forms.map(({ input }) => input).filter(input => input.dataset.recaptchaSiteKey),
        getElementById: id => forms.find(({ form }) => form.id === id)?.form,
        createElement() {
            const listeners = {};
            return { listeners, addEventListener(name, callback) { listeners[name] = callback; }, remove() {} };
        },
        head: {
            appendChild(script) {
                scripts.push(script);
                if (loadScripts) {
                    script.listeners.load();
                }
            },
        },
    };
    const timeouts = new Set();
    const context = vm.createContext({
        window, document, URL, URLSearchParams, queueMicrotask,
        Date: { now: () => now },
        setTimeout(callback) { timeouts.add(callback); return callback; },
        clearTimeout(callback) { timeouts.delete(callback); },
        setInterval(callback, delay) { intervals.push({ callback, delay }); },
        clearInterval() {},
    });
    const evaluate = () => vm.runInContext(source, context);
    evaluate();

    const finishParsing = () => {
        document.readyState = 'interactive';
        documentEvents.dispatchEvent(new Event('DOMContentLoaded'));
    };

    return { window, requests, scripts, intervals, timeouts, evaluate, finishParsing, advance: delay => { now += delay; } };
}

test('initializes a preview form parsed after the loader and shows errors when verification fails', async () => {
    const forms = [];
    const { finishParsing, requests } = setup(forms, { readyState: 'loading' });
    const signup = createForm('preview');
    forms.push(signup);
    finishParsing();
    await tick();

    assert.equal(requests.length, 1);
    requests[0].resolve('');
    await tick();

    const pending = signup.submit();
    await tick();
    requests[1].resolve('');
    await pending;

    assert.deepEqual(signup.submissions, []);
    assert.match(signup.error.textContent, /Please try again/);
    assert.equal(signup.error.style.display, 'block');
});

test('restores the field ID used by Mautic validation errors in cached forms', () => {
    const signup = createForm('sign_up');
    signup.input.parentElement.id = 'mauticformsign_up_recaptcha';
    setup([signup]);

    assert.equal(signup.input.parentElement.id, 'mauticform_sign_up_recaptcha');
});

test('loads Enterprise once per key and keeps token requests isolated across forms', async () => {
    const first = createForm('first');
    const second = createForm('second');
    const { evaluate, requests, scripts, intervals } = setup([first, second]);
    evaluate();
    await tick();

    assert.equal(scripts.length, 2);
    assert.equal(new URL(scripts[0].src).searchParams.get('hl'), 'de');
    assert.equal(intervals.length, 2);
    assert.equal(intervals[0].delay, 110000);
    assert.deepEqual(requests.map(({ siteKey, action }) => [siteKey, action]), [
        ['key-first', 'mautic_form'], ['key-second', 'mautic_form'],
    ]);
    requests[1].resolve('second-token');
    requests[0].resolve('first-token');
    await tick();

    assert.equal(first.input.value, 'first-token');
    assert.equal(second.input.value, 'second-token');
});

test('waits for a fresh token before submitting and ignores a second submit and late preload', async () => {
    const signup = createForm('signup');
    const { requests } = setup([signup]);
    await tick();

    const button = { form: signup.form };
    const first = signup.submit(button);
    await signup.submit(button);
    await tick();
    assert.equal(requests.length, 2);
    assert.deepEqual(signup.submissions, []);

    requests[1].resolve('fresh-token');
    await first;
    requests[0].resolve('preload-token');
    await tick();
    assert.deepEqual(signup.submissions, [{ token: 'fresh-token', submitter: button }]);
    assert.equal(signup.input.value, '');
});

test('refreshes after a Mautic error and fetches another token on retry', async () => {
    const signup = createForm('signup');
    const response = { validationErrors: { email: 'Invalid email' } };
    let receivedResponse;
    const callbacks = { signup: { onResponse(value) { receivedResponse = value; return true; } } };
    const { requests, window } = setup([signup], { callbacks });
    await tick();
    requests[0].resolve('initial');
    await tick();

    const first = signup.submit();
    await tick();
    requests[1].resolve('first-submit');
    await first;
    assert.equal(window.MauticFormCallback.signup.onResponse(response), true);
    assert.equal(receivedResponse, response);
    await tick();
    requests[2].resolve('after-error');
    await tick();

    const retry = signup.submit();
    await tick();
    requests[3].resolve('retry-submit');
    await retry;
    assert.deepEqual(signup.submissions.map(({ token }) => token), ['first-submit', 'retry-submit']);
});

test('uses a current background token once if the fresh request fails', async () => {
    const signup = createForm('signup');
    const { requests, intervals } = setup([signup]);
    await tick();
    requests[0].resolve('initial');
    await tick();
    intervals[0].callback();
    await tick();
    requests[1].resolve('periodic');
    await tick();

    const first = signup.submit();
    await tick();
    requests[2].reject(new Error('Unavailable'));
    await first;
    const retry = signup.submit();
    await tick();
    requests[3].resolve('');
    await retry;

    assert.deepEqual(signup.submissions.map(({ token }) => token), ['periodic']);
    assert.match(signup.error.textContent, /Please try again/);
});

test('does not post a stale token after a timeout and allows a later retry', async () => {
    const signup = createForm('signup');
    const { requests, timeouts, advance } = setup([signup]);
    await tick();
    requests[0].resolve('stale');
    await tick();
    advance(110000);

    const first = signup.submit();
    await tick();
    for (const timeout of timeouts) {
        timeout();
    }
    await first;
    assert.deepEqual(signup.submissions, []);
    assert.equal(signup.error.style.display, 'block');

    const retry = signup.submit();
    await tick();
    requests.at(-1).resolve('recovered');
    await retry;
    assert.deepEqual(signup.submissions.map(({ token }) => token), ['recovered']);
    assert.equal(signup.error.style.display, 'none');
});

test('still supports the load callback in existing copied HTML embeds', async () => {
    const signup = createForm('signup', { legacy: true });
    const { requests, scripts, window } = setup([signup]);
    window.validateFormByRecaptcha('signup', 'legacy-key', 'mautic_form');
    await tick();
    const submit = signup.submit();
    await tick();
    requests[1].resolve('legacy-submit');
    await submit;

    assert.equal(scripts.length, 0);
    assert.deepEqual(signup.submissions.map(({ token }) => token), ['legacy-submit']);
});

test('can reload the Google script after a network error', async () => {
    const signup = createForm('signup');
    const { requests, scripts } = setup([signup], { loadScripts: false });
    scripts[0].listeners.error(new Error('Network error'));
    await tick();

    const submit = signup.submit();
    assert.equal(scripts.length, 2);
    scripts[1].listeners.load();
    await tick();
    requests[0].resolve('loaded-token');
    await submit;
    assert.deepEqual(signup.submissions.map(({ token }) => token), ['loaded-token']);
});
