(function () {
    'use strict';

    if (window.AivieRecaptcha) {
        window.AivieRecaptcha.initialize();
        return;
    }

    const selector = 'input.mautic-recaptcha-token[data-recaptcha-site-key]';
    const refreshInterval = 110000;
    const tokenTimeout = 8000;
    const initialized = new WeakSet();
    const enterpriseScripts = new Map();

    function loadEnterprise(siteKey, locale) {
        if (!enterpriseScripts.has(siteKey)) {
            const url = new URL('https://www.google.com/recaptcha/enterprise.js');
            url.search = new URLSearchParams({ render: siteKey, hl: locale, badge: 'bottomright' });
            const script = document.createElement('script');
            script.src = url.href;
            script.async = true;

            const loading = new Promise((resolve, reject) => {
                script.addEventListener('load', () => {
                    const enterprise = window.grecaptcha?.enterprise;
                    if (enterprise) {
                        resolve(enterprise);
                    } else {
                        reject(new Error('reCAPTCHA Enterprise did not load'));
                    }
                }, { once: true });
                script.addEventListener('error', reject, { once: true });
                document.head.appendChild(script);
            }).catch(error => {
                enterpriseScripts.delete(siteKey);
                script.remove();
                throw error;
            });
            enterpriseScripts.set(siteKey, loading);
        }

        return enterpriseScripts.get(siteKey);
    }

    async function requestToken(getEnterprise, siteKey, action) {
        let timeout;
        const deadline = new Promise((resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('reCAPTCHA token request timed out')), tokenTimeout);
        });
        const request = async () => {
            const enterprise = await getEnterprise();
            await new Promise(resolve => enterprise.ready(resolve));
            const token = await enterprise.execute(siteKey, { action });
            if (!token) {
                throw new Error('reCAPTCHA returned an empty token');
            }

            return token;
        };

        try {
            return await Promise.race([request(), deadline]);
        } finally {
            clearTimeout(timeout);
        }
    }

    function initializeForm(form, input, siteKey, action, getEnterprise) {
        if (initialized.has(form)) {
            return;
        }
        initialized.add(form);

        let fallback;
        let pending = false;
        let resuming = false;
        let refreshGeneration = 0;
        const errorMessage = input.nextElementSibling;
        const retryMessage = input.dataset.recaptchaRetryMessage || 'Verification could not be completed. Please try again.';
        const fetchToken = () => requestToken(getEnterprise, siteKey, action);

        async function refreshFallback() {
            if (pending) {
                return;
            }
            const generation = ++refreshGeneration;
            const startedAt = Date.now();
            try {
                const token = await fetchToken();
                if (generation === refreshGeneration && form.isConnected) {
                    fallback = { token, startedAt };
                    if (!pending) {
                        input.value = token;
                    }
                }
            } catch {
                // The next submission will try to fetch a token again.
            }
        }

        form.addEventListener('submit', async event => {
            if (resuming || event.defaultPrevented) {
                return;
            }
            // Wait before Mautic's onsubmit handler validates and posts the form.
            event.preventDefault();
            event.stopImmediatePropagation();
            if (pending || form.dataset.mauticFormSubmitting === 'true') {
                return;
            }
            pending = true;
            const submitter = event.submitter;
            let token;
            try {
                token = await fetchToken();
            } catch {
                if (fallback && Date.now() - fallback.startedAt < refreshInterval) {
                    token = fallback.token;
                }
            } finally {
                pending = false;
                ++refreshGeneration;
            }
            fallback = undefined;
            input.value = token || '';

            if (!form.isConnected) {
                return;
            }
            if (errorMessage) {
                errorMessage.textContent = token ? '' : retryMessage;
                errorMessage.style.display = token ? 'none' : 'block';
            }
            if (!token) {
                void refreshFallback();
                return;
            }

            resuming = true;
            try {
                form.requestSubmit(submitter?.form === form ? submitter : undefined);
            } finally {
                resuming = false;
            }
        }, true);

        form.addEventListener('formdata', () => {
            const serializedToken = input.value;
            fallback = undefined;
            // Let other synchronous submit handlers read the same form data.
            queueMicrotask(() => {
                if (input.value === serializedToken) {
                    input.value = '';
                }
            });
        });

        const formName = form.dataset.mauticForm;
        if (formName) {
            // Cached form HTML can still use the old ID without the underscore after "mauticform".
            // @todo remove fallback with version 8
            const fieldAlias = input.name.match(/^mauticform\[(.+)\]$/)?.[1];
            const container = input.parentElement;
            const legacyContainerId = input.id.replace(/^mauticform_input_/, 'mauticform');
            if (fieldAlias && legacyContainerId !== input.id && container?.id === legacyContainerId) {
                container.id = `mauticform_${formName}_${fieldAlias}`;
            }

            const callbacks = window.MauticFormCallback ??= {};
            const formCallbacks = callbacks[formName] ??= {};
            const onResponse = formCallbacks.onResponse;
            formCallbacks.onResponse = function (response) {
                if (response.validationErrors || response.errorMessage) {
                    void refreshFallback();
                }
                if (typeof onResponse === 'function') {
                    return onResponse.call(this, response);
                }
            };
        }

        void refreshFallback();
        const initializedAt = Date.now();
        const interval = setInterval(() => {
            if (!form.isConnected || Date.now() - initializedAt >= 3600000) {
                clearInterval(interval);
                return;
            }
            void refreshFallback();
        }, refreshInterval);
    }

    function initialize() {
        for (const input of document.querySelectorAll(selector)) {
            if (input.form) {
                const { recaptchaSiteKey: siteKey, recaptchaAction: action, recaptchaLocale: locale } = input.dataset;
                initializeForm(input.form, input, siteKey, action, () => loadEnterprise(siteKey, locale));
            }
        }
    }

    // Previously copied HTML embeds call this function from their own load handler.
    window.validateFormByRecaptcha = (formId, siteKey, action) => {
        const form = document.getElementById(formId);
        const input = form?.querySelector('input.mautic-recaptcha-token');
        if (input) {
            initializeForm(form, input, siteKey, action, () => window.grecaptcha?.enterprise || loadEnterprise(siteKey, ''));
        }
    };
    window.AivieRecaptcha = { initialize };
    // Mautic's preview renders the loader before the form fields.
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    }
    initialize();
}());
