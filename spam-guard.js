// spam-guard.js — защита форм от спама
(function () {
    'use strict';

    const MIN_FILL_TIME = 3000;   // минимум 3 секунды на заполнение
    const RATE_LIMIT_MS = 60000;  // не чаще 1 раза в минуту

    const SpamGuard = {
        _timers: {},

        // 1. Honeypot: скрытое поле, боты его заполняют
        addHoneypot(formEl) {
            if (!formEl || formEl.querySelector('.hp-field')) return;
            const hp = document.createElement('input');
            hp.type = 'text';
            hp.className = 'hp-field';
            hp.name = 'website';
            hp.tabIndex = -1;
            hp.autocomplete = 'off';
            hp.style.cssText = 'position:absolute;left:-9999px;opacity:0;height:0;width:0;pointer-events:none;';
            formEl.appendChild(hp);
        },

        isBot(formEl) {
            const hp = formEl && formEl.querySelector('.hp-field');
            return !!(hp && hp.value.trim() !== '');
        },

        // 2. Проверка времени заполнения
        startTimer(key) { this._timers[key] = Date.now(); },

        isTooFast(key, minMs = MIN_FILL_TIME) {
            const t = this._timers[key];
            return t && (Date.now() - t < minMs);
        },

        // 3. Rate limiting через localStorage
        canSubmit(key, cooldownMs = RATE_LIMIT_MS) {
            try {
                const last = localStorage.getItem('sg_' + key);
                if (last && Date.now() - parseInt(last, 10) < cooldownMs) return false;
            } catch (e) {}
            return true;
        },

        markSubmitted(key) {
            try { localStorage.setItem('sg_' + key, String(Date.now())); } catch (e) {}
        },

        // 4. Хэш содержимого — защита от дублей
        contentHash(data) {
            const str = JSON.stringify(data);
            let hash = 0;
            for (let i = 0; i < str.length; i++) {
                hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
            }
            return String(hash);
        },

        isDuplicate(key, data) {
            try {
                const h = this.contentHash(data);
                return localStorage.getItem('sg_hash_' + key) === h;
            } catch (e) { return false; }
        },

        markDuplicate(key, data) {
            try { localStorage.setItem('sg_hash_' + key, this.contentHash(data)); } catch (e) {}
        }
    };

    window.SpamGuard = SpamGuard;

    // ===== ОБЁРТКА НАД submitOrder =====
    function wrapSubmitOrder() {
        if (typeof window.submitOrder !== 'function') return;
        const original = window.submitOrder;

        window.submitOrder = async function () {
            const modal = document.getElementById('orderModal');

            // Honeypot
            if (SpamGuard.isBot(modal)) {
                console.warn('Spam detected (honeypot)');
                return;
            }

            // Слишком быстро
            if (SpamGuard.isTooFast('order')) {
                alert('Подождите пару секунд перед отправкой.');
                return;
            }

            // Слишком часто
            if (!SpamGuard.canSubmit('order')) {
                alert('Вы уже отправляли заявку недавно. Попробуйте через минуту.');
                return;
            }

            // Дубль
            const data = {
                name: (document.getElementById('orderName') || {}).value || '',
                phone: (document.getElementById('orderPhone') || {}).value || '',
                product: (document.getElementById('orderProduct') || {}).value || '',
                comment: (document.getElementById('orderComment') || {}).value || ''
            };
            if (SpamGuard.isDuplicate('order', data)) {
                alert('Такая заявка уже отправлялась.');
                return;
            }

            // Блокируем кнопку на время отправки
            const btn = document.getElementById('orderBtn');
            if (btn) { btn.disabled = true; btn.dataset.origText = btn.textContent; btn.textContent = 'Отправка…'; }

            try {
                await original.apply(this, arguments);
                SpamGuard.markSubmitted('order');
                SpamGuard.markDuplicate('order', data);
            } finally {
                if (btn) { btn.disabled = false; btn.textContent = btn.dataset.origText || 'Отправить заявку'; }
            }
        };
    }

    // ===== ОБЁРТКА НАД submitReview =====
    function wrapSubmitReview() {
        if (typeof window.submitReview !== 'function') return;
        const original = window.submitReview;

        window.submitReview = async function () {
            const modal = document.getElementById('reviewModal');

            if (SpamGuard.isBot(modal)) return;

            if (SpamGuard.isTooFast('review')) {
                alert('Подождите пару секунд перед отправкой.');
                return;
            }

            if (!SpamGuard.canSubmit('review')) {
                alert('Вы уже отправляли отзыв недавно. Попробуйте через минуту.');
                return;
            }

            const data = {
                name: (document.getElementById('reviewName') || {}).value || '',
                text: (document.getElementById('reviewText') || {}).value || ''
            };
            if (SpamGuard.isDuplicate('review', data)) {
                alert('Такой отзыв уже отправлялся.');
                return;
            }

            const btn = document.getElementById('reviewBtn');
            if (btn) { btn.disabled = true; btn.dataset.origText = btn.textContent; btn.textContent = 'Отправка…'; }

            try {
                await original.apply(this, arguments);
                SpamGuard.markSubmitted('review');
                SpamGuard.markDuplicate('review', data);
            } finally {
                if (btn) { btn.disabled = false; btn.textContent = btn.dataset.origText || 'Отправить отзыв'; }
            }
        };
    }

    // ===== СТАРТ =====
    function init() {
        // Добавляем honeypot во все формы
        ['orderModal', 'reviewModal'].forEach(id => {
            const modal = document.getElementById(id);
            if (modal) SpamGuard.addHoneypot(modal);
        });

        // Оборачиваем submit-функции
        wrapSubmitOrder();
        wrapSubmitReview();

        // Таймер стартует при открытии модалки
        const orderModal = document.getElementById('orderModal');
        if (orderModal) {
            const observer = new MutationObserver(() => {
                if (orderModal.classList.contains('open')) SpamGuard.startTimer('order');
            });
            observer.observe(orderModal, { attributes: true, attributeFilter: ['class'] });
        }

        const reviewModal = document.getElementById('reviewModal');
        if (reviewModal) {
            const observer = new MutationObserver(() => {
                if (reviewModal.classList.contains('open')) SpamGuard.startTimer('review');
            });
            observer.observe(reviewModal, { attributes: true, attributeFilter: ['class'] });
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
