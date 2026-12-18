/* TRON shared UI logic — used by all four full interface simulations. */

const $ = (id) => document.getElementById(id);

let currentMode = null;
let recognition = null;
let isListening = false;
let speechSilenceTimer = null;
let speechSynthesis = window.speechSynthesis;
let currentUtterance = null;
let preferredVoice = null;
let speechToken = 0;
let speechChunks = [];
let speechChunkIndex = 0;
let speechPauseTimer = null;
let isReading = false;
let history = [];
let sessionCount = 0;
let startTime = Date.now();
let sessions = [];
let activeSessionId = null;
let sessionSeq = 0;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));

const welcomeMarkup = `
    <div class="empty-state">
        <div class="empty-icon"><i class="fas fa-wand-magic-sparkles"></i></div>
        <strong>No response yet</strong>
        <p>Pick a module, add your prompt, then hit Execute.</p>
    </div>`;

const emptyHistoryMarkup = `
    <div class="empty-state">
        <div class="empty-icon"><i class="fas fa-clock"></i></div>
        <strong>Nothing here yet</strong>
        <p>Your recent prompts will appear here.</p>
    </div>`;

const chatWelcomeMarkup = `
    <div class="chat-welcome">
        <div class="chat-welcome-mark"><i class="fas fa-bolt"></i></div>
        <strong>Hi, I'm TRON.</strong>
        <p>Pick a module above, then tell me what you need.</p>
    </div>`;

const isChatUI = () => document.body.dataset.ui === 'chat';

const emojiPattern = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;

function stripDecorations(text) {
    return String(text || '')
        .replace(emojiPattern, '')
        .replace(/\*\*|__|~~|`/g, '')
        .replace(/^[ \t]*[#>]+[ \t]*/gm, '')
        .replace(/^[ \t]*[-*+•●▪◦][ \t]+/gm, '')
        .replace(/[-–—]{2,}/g, '')
        .replace(/[ \t]*[–—][ \t]*/g, ' ')
        .replace(/[ \t]+-[ \t]+/g, ' ')
        .replace(/^[ \t]*[/\\][ \t]+/gm, '')
        .replace(/[ \t]+[/\\][ \t]+/g, ' ')
        .replace(/[•●▪◦→←⇒✓✔★☆]/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[ \t]{2,}/g, ' ');
}

function cleanSpeechText(text) {
    return stripDecorations(text)
        .replace(/^\s*(?:Quiz Generated|Doubt Resolved|Code Analysis|Resume Analysis|Response)\s*[:\-.]?\s*/i, '')
        .replace(/[/\\]+/g, ' ')
        .replace(/[ \t]*\n[ \t]*/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

function sanitizeResponseElement(root, removeHeaders = false) {
    if (!root) return;

    if (removeHeaders) {
        root.querySelectorAll('h4, .intro-kicker').forEach((el) => {
            const label = stripDecorations(el.textContent).trim();
            if (/^(?:Quiz Generated|Doubt Resolved|Code Analysis|Resume Analysis|Response|(?:.*\s)?Solver Ready)$/i.test(label)) {
                el.remove();
            }
        });
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
        const node = walker.currentNode;
        const parent = node.parentElement;
        if (parent && parent.closest('pre, code')) continue;
        nodes.push(node);
    }
    nodes.forEach((node) => {
        const cleaned = stripDecorations(node.nodeValue);
        if (cleaned !== node.nodeValue) node.nodeValue = cleaned;
    });
}

function collectSpeechText(root) {
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = '';
    while (walker.nextNode()) {
        const node = walker.currentNode;
        const parent = node.parentElement;
        if (parent && parent.closest('pre, code')) continue;
        text += (node.nodeValue || '') + ' ';
    }
    return text;
}

function pickNaturalVoice() {
    const voices = (speechSynthesis && speechSynthesis.getVoices()) || [];
    const english = voices.filter((voice) => /^en/i.test(voice.lang || ''));
    const preferred = [
        /natural/i,
        /neural/i,
        /aria/i,
        /jenny/i,
        /samantha/i,
        /google uk english female/i,
        /google us english/i,
        /zira/i
    ];
    for (const pattern of preferred) {
        const match = english.find((voice) => pattern.test(voice.name || ''));
        if (match) return match;
    }
    return english.find((voice) => voice.localService) || english[0] || null;
}

function cachePreferredVoice() {
    preferredVoice = pickNaturalVoice();
}

if (speechSynthesis) {
    cachePreferredVoice();
    if (typeof speechSynthesis.addEventListener === 'function') {
        speechSynthesis.addEventListener('voiceschanged', cachePreferredVoice);
    }
}

function splitSpeechChunks(text) {
    const matches = String(text || '').match(/[^.!?]+(?:[.!?]+|$)/g) || [];
    return matches.map((chunk) => chunk.trim()).filter(Boolean);
}

function stopReading() {
    speechToken += 1;
    if (speechPauseTimer) {
        clearTimeout(speechPauseTimer);
        speechPauseTimer = null;
    }
    if (speechSynthesis) speechSynthesis.cancel();
    currentUtterance = null;
    setReadingState(false);
}

function speakNextChunk(token) {
    if (token !== speechToken) return;
    if (speechChunkIndex >= speechChunks.length) {
        currentUtterance = null;
        setReadingState(false);
        clearStatus();
        return;
    }

    const chunk = speechChunks[speechChunkIndex];
    speechChunkIndex += 1;
    const isQuestion = /\?\s*$/.test(chunk);
    const utterance = new SpeechSynthesisUtterance(chunk);
    currentUtterance = utterance;

    if (preferredVoice) {
        try { utterance.voice = preferredVoice; } catch (error) { /* unsupported voice object */ }
    }
    utterance.rate = speechChunkIndex === 1 ? 0.96 : 1;
    utterance.pitch = isQuestion ? 1.12 : 1.06;
    utterance.volume = 1;

    utterance.onend = () => {
        if (token !== speechToken) return;
        currentUtterance = null;
        speechPauseTimer = setTimeout(() => {
            speechPauseTimer = null;
            speakNextChunk(token);
        }, isQuestion ? 220 : 160);
    };
    utterance.onerror = () => {
        if (token !== speechToken) return;
        stopReading();
    };

    speechSynthesis.speak(utterance);
}

function getGeneratedResponseText() {
    const out = $('responseOutput');
    if (!out) return '';
    if (!isChatUI()) return cleanSpeechText(out.innerText || out.textContent || '');

    const bubbles = out.querySelectorAll('.assistant-message .chat-bubble');
    if (!bubbles.length) return '';
    const bubble = bubbles[bubbles.length - 1].cloneNode(true);
    bubble.querySelectorAll('.quiz-answers, .quiz-reveal, .quiz-progress, .quiz-head').forEach((el) => el.remove());
    const content = bubble.querySelector('.prose') || bubble;
    return cleanSpeechText(collectSpeechText(content));
}

function refreshChatChrome() {
    if (typeof renderSessions === 'function') renderSessions();
}

function activeSession() {
    return sessions.find((s) => s.id === activeSessionId) || null;
}

function ensureSession() {
    if (!sessions.length) {
        createSession('New chat', false);
        return;
    }
    if (!activeSession()) activeSessionId = sessions[0].id;
}

function createSession(title = 'New chat', shouldRender = true) {
    sessionSeq += 1;
    const modeSelect = $('inputMode');
    const session = {
        id: 'chat_' + Date.now() + '_' + sessionSeq,
        title: title,
        mode: currentMode,
        inputMode: modeSelect ? modeSelect.value : 'text',
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
    sessions.unshift(session);
    activeSessionId = session.id;
    if (sessions.length > 20) sessions.pop();
    if (shouldRender) renderSessions();
    return session;
}

function sessionIcon(mode) {
    return {
        quiz: 'fa-brain',
        doubt: 'fa-circle-question',
        code: 'fa-bug',
        resume: 'fa-file-lines'
    }[mode] || 'fa-comment';
}

function formatSessionTime(ts) {
    const date = new Date(ts);
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function renderSessions() {
    const list = $('sessionList');
    const countLabel = $('sessionCountLabel');
    const badge = $('historyBadge');
    if (badge) badge.textContent = history.length;
    if (!list) return;

    ensureSession();
    list.innerHTML = sessions.map((session) => `
        <div class="session-item ${session.id === activeSessionId ? 'active' : ''}" data-session="${session.id}" role="button" tabindex="0">
            <span class="session-icon"><i class="fas ${sessionIcon(session.mode)}"></i></span>
            <span class="session-copy">
                <strong>${escapeHtml(session.title)}</strong>
                <small>${formatSessionTime(session.updatedAt)} · ${session.mode ? session.mode.toUpperCase() : 'CHAT'}</small>
            </span>
            <button class="session-delete" type="button" data-delete="${session.id}" title="Delete chat"><i class="fas fa-trash"></i></button>
        </div>`).join('');

    if (countLabel) countLabel.textContent = `${sessions.length} ${sessions.length === 1 ? 'chat' : 'chats'}`;
    bindSessionEvents();
    if (isChatUI()) updateHistoryDisplay();
}

function bindSessionEvents() {
    const list = $('sessionList');
    if (!list) return;

    list.querySelectorAll('[data-session]').forEach((el) => {
        el.addEventListener('click', (event) => {
            if (event.target.closest('[data-delete]')) return;
            switchSession(el.dataset.session);
        });
        el.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                switchSession(el.dataset.session);
            }
        });
    });

    list.querySelectorAll('[data-delete]').forEach((btn) => {
        btn.addEventListener('click', (event) => {
            event.stopPropagation();
            deleteSession(btn.dataset.delete);
        });
    });
}

function switchSession(id) {
    if (id === activeSessionId) {
        closeSessionRail();
        return;
    }
    const session = sessions.find((s) => s.id === id);
    if (!session) return;

    hideThinking();
    activeSessionId = id;
    const out = $('responseOutput');
    if (out) {
        out.innerHTML = '';
        if (session.messages.length) {
            session.messages.forEach((msg, index) => appendChatMessage(msg.role, msg.content, !!msg.textOnly, false, index));
        } else {
            out.innerHTML = chatWelcomeMarkup;
        }
        out.scrollTop = out.scrollHeight;
    }

    const input = $('queryInput');
    if (input) {
        input.value = '';
        updateCharCount();
    }

    const modeSelect = $('inputMode');
    if (modeSelect) {
        modeSelect.value = session.inputMode || 'text';
        modeSelect.dispatchEvent(new Event('change'));
    }

    if (session.mode) {
        const moduleBtn = $(session.mode + 'Btn');
        if (moduleBtn) moduleBtn.click();
    } else {
        document.querySelectorAll('.feature-btn').forEach((btn) => btn.classList.remove('active'));
        const pill = $('activeModulePill');
        if (pill) {
            pill.textContent = 'No module selected';
            pill.classList.remove('set');
        }
        currentMode = null;
        updateStats();
        renderSuggestions(null);
    }

    const fileBtn = $('fileBtn');
    if (fileBtn) fileBtn.classList.toggle('hidden', session.mode !== 'resume');
    closeSessionRail();
    renderSessions();
}

function startNewChat() {
    hideThinking();
    createSession('New chat', false);
    currentMode = null;
    document.querySelectorAll('.feature-btn').forEach((btn) => btn.classList.remove('active'));
    const pill = $('activeModulePill');
    if (pill) {
        pill.textContent = 'No module selected';
        pill.classList.remove('set');
    }
    const input = $('queryInput');
    if (input) {
        input.value = '';
        updateCharCount();
    }
    const fileBtn = $('fileBtn');
    if (fileBtn) fileBtn.classList.add('hidden');
    resetResponse();
    renderSuggestions(null);
    updateStats();
    closeSessionRail();
    renderSessions();
}

function deleteSession(id) {
    const index = sessions.findIndex((s) => s.id === id);
    if (index < 0) return;
    sessions.splice(index, 1);
    if (activeSessionId === id) {
        if (sessions.length) switchSession(sessions[0].id);
        else startNewChat();
    } else {
        renderSessions();
    }
}

function toggleSessionRail(force) {
    const rail = $('sessionRail');
    if (!rail) return;
    const shouldOpen = typeof force === 'boolean' ? force : !rail.classList.contains('open');
    rail.classList.toggle('open', shouldOpen);
    const drawer = $('historyDrawer');
    if (drawer && shouldOpen) drawer.classList.remove('open');
    const scrim = $('drawerScrim');
    if (scrim) scrim.classList.toggle('show', shouldOpen);
}

function closeSessionRail() {
    toggleSessionRail(false);
}

function appendChatMessage(role, content, textOnly = false, record = true, messageIndex = null) {
    const out = $('responseOutput');
    if (!out || !isChatUI()) return;

    const el = document.createElement('div');
    el.className = `chat-message ${role}-message`;
    if (messageIndex !== null) el.dataset.messageIndex = String(messageIndex);

    const avatar = document.createElement('span');
    avatar.className = 'chat-avatar';
    avatar.innerHTML = role === 'user' ? '<i class="fas fa-user"></i>' : '<i class="fas fa-bolt"></i>';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    if (textOnly) {
        bubble.textContent = content;
    } else {
        bubble.innerHTML = content;
        if (role === 'assistant') sanitizeResponseElement(bubble, true);
    }

    el.appendChild(avatar);
    el.appendChild(bubble);
    out.appendChild(el);
    out.scrollTop = out.scrollHeight;

    if (record && isChatUI()) {
        const session = activeSession() || createSession('New chat', false);
        session.messages.push({ role: role, content: content, textOnly: !!textOnly });
        session.updatedAt = Date.now();
        el.dataset.messageIndex = String(session.messages.length - 1);
        const userMessages = session.messages.filter((msg) => msg.role === 'user');
        if (role === 'user' && userMessages.length === 1) {
            const rawTitle = String(textOnly ? content : content.replace(/<[^>]*>/g, ''));
            session.title = rawTitle.trim().slice(0, 42) || 'New chat';
        }
        renderSessions();
    }
}

function quizSheetOf(el) {
    return el && typeof el.closest === 'function' ? el.closest('.quiz-sheet') : null;
}

function persistQuizState(sheet) {
    if (!sheet || !isChatUI()) return;
    const messageEl = sheet.closest('.chat-message');
    const session = activeSession();
    if (!messageEl || !session || messageEl.dataset.messageIndex === undefined) return;
    const index = Number(messageEl.dataset.messageIndex);
    const bubble = messageEl.querySelector('.chat-bubble');
    if (bubble && session.messages[index]) session.messages[index].content = bubble.innerHTML;
}

function updateQuizProgress(sheet) {
    const total = Number(sheet.dataset.total || 0);
    const answered = sheet.querySelectorAll('.quiz-item.answered').length;
    const label = sheet.querySelector('.quiz-progress');
    if (label) label.textContent = `${answered} of ${total} answered`;
    const reveal = sheet.querySelector('.quiz-reveal');
    if (reveal && total > 0 && answered >= total) reveal.hidden = false;
}

function answerQuizOption(option) {
    if (!option || option.tagName !== 'BUTTON') return;
    const item = option.closest('.quiz-item');
    const sheet = quizSheetOf(option);
    if (!item || !sheet || item.classList.contains('answered')) return;
    if (!item.querySelector('.quiz-option[data-correct="1"]')) return;

    const isCorrect = option.dataset.correct === '1';
    item.classList.add('answered');
    item.classList.toggle('is-correct', isCorrect);
    item.classList.toggle('is-wrong', !isCorrect);
    option.classList.add(isCorrect ? 'correct' : 'wrong');
    option.setAttribute('aria-pressed', 'true');

    if (!isCorrect) {
        const correctOption = item.querySelector('.quiz-option[data-correct="1"]');
        if (correctOption) correctOption.classList.add('correct');
    }

    item.querySelectorAll('.quiz-option').forEach((btn) => {
        if (btn.tagName === 'BUTTON') btn.disabled = true;
    });

    updateQuizProgress(sheet);
    persistQuizState(sheet);
}

function toggleQuizAnswers(button) {
    const sheet = quizSheetOf(button);
    if (!sheet) return;
    const answers = sheet.querySelector('.quiz-answers');
    if (!answers) return;
    const willShow = answers.hidden;
    answers.hidden = !willShow;
    sheet.classList.toggle('answers-open', willShow);
    button.textContent = willShow ? 'Hide Answers' : 'Show Answers';
    button.setAttribute('aria-expanded', String(willShow));
    if (willShow) answers.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    persistQuizState(sheet);
}

document.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const option = target.closest('.quiz-option');
    if (option) {
        answerQuizOption(option);
        return;
    }
    const reveal = target.closest('.quiz-reveal-btn');
    if (reveal) toggleQuizAnswers(reveal);
});

function showThinking() {
    if (!isChatUI()) return;
    hideThinking();
    const out = $('responseOutput');
    if (!out) return;
    const el = document.createElement('div');
    el.id = 'tronThinking';
    el.className = 'chat-message assistant-message thinking-message';
    el.innerHTML = `
        <span class="chat-avatar"><i class="fas fa-bolt"></i></span>
        <div class="thinking-bubble" aria-label="TRON is generating a response">
            <span class="radar-scan"><i class="radar-blip"></i></span>
        </div>`;
    out.appendChild(el);
    out.scrollTop = out.scrollHeight;
}

function hideThinking() {
    const el = $('tronThinking');
    if (el) el.remove();
}

function setResponse(content) {
    const out = $('responseOutput');
    if (!out) return;
    if (isChatUI()) {
        appendChatMessage('assistant', content);
    } else {
        out.innerHTML = content;
        sanitizeResponseElement(out);
    }
}

function resetResponse() {
    const out = $('responseOutput');
    if (!out) return;
    out.innerHTML = isChatUI() ? chatWelcomeMarkup : welcomeMarkup;
}

const suggestions = {
    quiz: ['JavaScript fundamentals', 'Python loops', 'Data structures basics'],
    doubt: ['Explain closures simply', 'TCP vs UDP in simple terms', 'Why use async/await?'],
    code: ['Fix this Python loop', 'Review this JavaScript function', 'Optimize this SQL query'],
    resume: ['Analyze my resume for ATS', 'Suggest project improvements']
};

const placeholders = {
    quiz: 'Enter a topic for quiz generation (e.g., "JavaScript fundamentals", "Python loops")',
    doubt: 'Describe your doubt or paste the concept you need help with',
    code: 'Paste your code snippet and describe the issue you are facing',
    resume: 'Upload your resume file or paste resume content for analysis'
};

if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.lang = 'en-US';

    recognition.onstart = function () {
        isListening = true;
        clearSpeechSilenceTimer();
        setMicListening(true);
        showStatus('🎤 Listening... Speak now', 'info', true);
        const label = $('micLabel');
        if (label) label.textContent = 'Listening...';
    };

    recognition.onresult = function (event) {
        const transcript = event.results[0][0].transcript;
        const input = $('queryInput');
        if (input) { input.value = transcript; updateCharCount(); }
        showStatus('✓ Voice captured: "' + transcript + '"', 'success');
        setTimeout(() => clearStatus(), 3000);
        scheduleSpeechSubmit();
    };

    recognition.onerror = function (event) {
        clearSpeechSilenceTimer();
        showStatus('❌ Speech error: ' + event.error, 'error');
        resetSpeechButtons();
    };

    recognition.onend = function () {
        resetSpeechButtons();
    };
}

function resetSpeechButtons() {
    isListening = false;
    setMicListening(false);
    const label = $('micLabel');
    if (label) label.textContent = 'Click to Speak';
}

function updateMicAnimation() {
    const active = isListening || isReading;
    const wrap = document.querySelector('.mic-control');
    if (wrap) wrap.classList.toggle('listening', active);
    const btn = $('micBtn');
    if (btn) {
        btn.classList.toggle('listening', active);
        const icon = btn.querySelector('i');
        if (icon) icon.className = 'fas fa-microphone';
    }
}

function setMicListening(listening) {
    updateMicAnimation();
}

function setReadingState(reading) {
    isReading = !!reading;
    const inputSection = $('inputSection');
    if (inputSection) inputSection.classList.toggle('reading', isReading);
    updateMicAnimation();

    const btn = $('voiceBtn');
    if (btn) btn.classList.toggle('reading', isReading);
}

function clearSpeechSilenceTimer() {
    if (speechSilenceTimer) {
        clearTimeout(speechSilenceTimer);
        speechSilenceTimer = null;
    }
}

function scheduleSpeechSubmit() {
    clearSpeechSilenceTimer();
    const modeSelect = $('inputMode');
    if (!modeSelect || modeSelect.value !== 'speech') return;

    speechSilenceTimer = setTimeout(function () {
        speechSilenceTimer = null;
        const input = $('queryInput');
        const query = input ? input.value.trim() : '';
        if (!query || !currentMode) return;
        const submit = $('submitBtn');
        if (submit && !submit.disabled) submit.click();
    }, 5000);
}

function showStatus(message, type = 'info', persistent = false) {
    if (isChatUI() && type !== 'error' && !/upload/i.test(message)) return;
    const slot = $('voiceStatus');
    if (!slot) return;
    const cls = type === 'success' ? 'status-success' : type === 'error' ? 'status-error' : 'status-info';
    const item = document.createElement('div');
    item.className = `status-indicator ${cls}`;
    item.textContent = message;
    slot.innerHTML = '';
    slot.appendChild(item);
    if (!persistent) setTimeout(() => clearStatus(), 5000);
}

function clearStatus() {
    const slot = $('voiceStatus');
    if (slot) slot.innerHTML = '';
}

function updateCharCount() {
    const el = $('charCount');
    const input = $('queryInput');
    if (!el || !input) return;
    const len = input.value.length;
    el.textContent = len + (len === 1 ? ' char' : ' chars');
}

function updateStats() {
    const requests = $('statRequests');
    const module = $('statModule');
    if (requests) requests.textContent = sessionCount;
    if (module) module.textContent = currentMode ? currentMode.toUpperCase() : '—';
}

function updateUptime() {
    const el = $('statUptime');
    if (!el) return;
    const total = Math.floor((Date.now() - startTime) / 1000);
    const m = String(Math.floor(total / 60)).padStart(2, '0');
    const s = String(total % 60).padStart(2, '0');
    el.textContent = m + ':' + s;
}

function renderSuggestions(mode) {
    const row = $('suggestionRow');
    if (!row) return;
    const list = suggestions[mode] || [];
    row.innerHTML = list.map(item =>
        `<button type="button" class="suggestion-chip" data-suggestion="${item.replace(/"/g, '&quot;')}">${item}</button>`
    ).join('');
    row.querySelectorAll('.suggestion-chip').forEach(chip => {
        chip.addEventListener('click', function () {
            const input = $('queryInput');
            if (!input) return;
            input.value = this.dataset.suggestion;
            updateCharCount();
            input.focus();
        });
    });
}

function generateResponse(mode, query) {
    const card = (title, items) => `<div class="info-card"><strong>${title}</strong><ul>${items.map(i => `<li>${i}</li>`).join('')}</ul></div>`;

    const responses = {
        quiz: {
            javascript: `<div class="intro-block"><span class="intro-kicker">Ready · JavaScript</span><h4>🧠 JavaScript Quiz Ready</h4><p>Try: “Generate 10 intermediate JavaScript questions with answers.”</p></div>`,
            default: `<div class="intro-block"><span class="intro-kicker">Ready · Quiz Generator</span><h4>🧠 Quiz Generation System Activated</h4><p>I can create comprehensive quizzes on any topic. Describe the subject and difficulty level.</p></div>
                <div class="info-grid">
                    ${card('📖 Academic Support', ['Concept explanation', 'Step-by-step solving', 'Theory to practice'])}
                    ${card('💻 Technical Help', ['Programming concepts', 'Algorithms', 'Best practices'])}
                </div>`
        },
        doubt: {
            default: `<div class="intro-block"><span class="intro-kicker">Ready · Doubt Solver</span><h4>💡 Doubt Solver Ready</h4><p>Ask anything and I’ll break it down into simple, clear steps.</p></div>
                <div class="info-grid">
                    ${card('🧩 Concept Clarity', ['Plain-language explanations', 'Real-world examples', 'Common misconceptions'])}
                    ${card('🔎 Deeper Dive', ['Step-by-step reasoning', 'Comparisons and trade-offs', 'Quick recap'])}
                </div>`
        },
        code: {
            default: `<div class="intro-block"><span class="intro-kicker">Ready · Code Debugger</span><h4>🐛 Code Debugging System Activated</h4><p>Paste your code snippet and describe the issue you are facing.</p></div>
                <div class="info-grid">
                    ${card('🔍 Error Detection', ['Syntax errors', 'Logic flaws', 'Runtime issues'])}
                    ${card('⚡ Optimization', ['Performance', 'Code quality', 'Best practices'])}
                </div>`
        },
        resume: {
            default: `<div class="intro-block"><span class="intro-kicker">Ready · Resume Analyzer</span><h4>📄 Resume Analysis System Ready</h4><p>Upload a file or paste resume content for professional feedback.</p></div>
                <div class="info-grid">
                    ${card('🎯 Analysis Features', ['Skills gap', 'Format optimization', 'Content enhancement'])}
                    ${card('📊 Scoring System', ['ATS compatibility', 'Industry alignment', 'Professional scoring'])}
                </div>`
        }
    };

    if (responses[mode]) {
        if (mode === 'quiz' && query.toLowerCase().includes('javascript') && responses[mode].javascript) {
            return responses[mode].javascript;
        }
        return responses[mode].default;
    }

    return `<div class="empty-state"><div class="empty-icon"><i class="fas fa-circle-question"></i></div><strong>Select a module first</strong><p>Choose Quiz, Doubt Solver, Code Debugger, or Resume Analyzer.</p></div>`;
}

document.addEventListener('DOMContentLoaded', function () {
    const featureButtons = document.querySelectorAll('.feature-btn');
    const submitBtn = $('submitBtn');
    const queryInput = $('queryInput');
    const responseOutput = $('responseOutput');
    const fileBtn = $('fileBtn');
    const resumeFile = $('resumeFile');
    const inputModeSelect = $('inputMode');
    const activeModulePill = $('activeModulePill');
    const inputHint = $('inputHint');
    const submitOriginal = submitBtn ? submitBtn.innerHTML : '';
    const voiceBtn = $('voiceBtn');

    updateCharCount();
    updateStats();
    updateUptime();
    setInterval(updateUptime, 1000);
    renderSuggestions(null);

    ensureSession();
    renderSessions();

    const newChatBtn = $('newChatBtn');
    if (newChatBtn) newChatBtn.addEventListener('click', startNewChat);
    const sessionToggleBtn = $('sessionToggleBtn');
    if (sessionToggleBtn) sessionToggleBtn.addEventListener('click', () => toggleSessionRail());
    const sessionToggleCloseBtn = $('sessionToggleCloseBtn');
    if (sessionToggleCloseBtn) sessionToggleCloseBtn.addEventListener('click', closeSessionRail);
    const drawerScrim = $('drawerScrim');
    if (drawerScrim) drawerScrim.addEventListener('click', closeSessionRail);
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeSessionRail();
    });

    if (queryInput) queryInput.addEventListener('input', updateCharCount);

    fetch('/health')
        .then(res => res.json())
        .then(data => {
            const dot = $('systemDot');
            const text = $('systemStatusText');
            if (!dot || !text) return;
            if (data.status === 'healthy' && data.tron_status === 'initialized') {
                text.textContent = 'System online';
            } else {
                dot.classList.add('offline');
                text.textContent = 'Service limited';
            }
        })
        .catch(() => {
            const dot = $('systemDot');
            const text = $('systemStatusText');
            if (dot) dot.classList.add('offline');
            if (text) text.textContent = 'Offline';
        });

    fetch('/api/resume/status')
        .then(res => res.json())
        .then(data => { window.__resumeUploaded = !!data.has_resume; })
        .catch(() => {});

    if (inputModeSelect) {
        inputModeSelect.addEventListener('change', function () {
            applyInputMode(this.value);
            const currentSession = activeSession();
            if (currentSession) {
                currentSession.inputMode = this.value;
                renderSessions();
            }
        });
        if (isChatUI()) enhanceInputMode(inputModeSelect);
        if (isChatUI()) enhanceMicControl();
        if (isChatUI()) applyInputMode(inputModeSelect.value);
    }

    function applyInputMode(selectedMode) {
        const inputSection = $('inputSection');
        const icon = $('inputSectionIcon');
        const label = $('inputSectionLabel');
        const cfg = {
            text: { cls: 'mode-text', icon: 'fa-keyboard', label: 'Input Interface', hint: 'Type your prompt below.', placeholder: 'Select a module and enter your query...', msg: '📝 Text Mode activated' },
            speech: { cls: 'mode-speech', icon: 'fa-microphone', label: 'Voice Input', hint: 'Tap the mic and speak your prompt.', placeholder: '', msg: '🎤 Speech Mode — use the mic button' },
            hybrid: { cls: 'mode-hybrid', icon: 'fa-layer-group', label: 'Hybrid Input', hint: 'Type or speak — both work here.', placeholder: 'Type your query or use the mic button...', msg: '🔄 Hybrid Mode activated' }
        }[selectedMode] || {};

        if (inputSection) {
            inputSection.classList.remove('mode-text', 'mode-speech', 'mode-hybrid');
            if (cfg.cls) inputSection.classList.add(cfg.cls);
            if (isChatUI()) inputSection.dataset.mode = selectedMode;
        }
        if (isChatUI() && selectedMode !== 'speech') {
            if (recognition && isListening) recognition.stop();
            clearSpeechSilenceTimer();
        }
        if (icon && cfg.icon) icon.className = 'fas ' + cfg.icon;
        if (label && cfg.label) label.textContent = cfg.label;
        if (inputHint && cfg.hint) inputHint.textContent = cfg.hint;
        if (queryInput) queryInput.placeholder = isChatUI() ? 'Message TRON' : (cfg.placeholder || queryInput.placeholder);
        if (cfg.msg) { showStatus(cfg.msg, 'info'); setTimeout(() => clearStatus(), 2500); }
    }

    const micBtn = $('micBtn');
    if (micBtn) {
        micBtn.addEventListener('click', function () {
            if (!recognition) { showStatus('❌ Speech recognition not supported in this browser', 'error'); return; }
            if (!isListening) {
                clearSpeechSilenceTimer();
                recognition.start();
            } else {
                recognition.stop();
                const input = $('queryInput');
                if (input && input.value.trim()) scheduleSpeechSubmit();
            }
        });
    }

    featureButtons.forEach(btn => {
        btn.addEventListener('click', function () {
            featureButtons.forEach(b => b.classList.remove('active'));
            this.classList.add('active');
            currentMode = this.id.replace('Btn', '');
            const currentSession = activeSession();
            if (currentSession) {
                currentSession.mode = currentMode;
                currentSession.updatedAt = Date.now();
                renderSessions();
            }

            const titleEl = this.querySelector('[data-title]') || this.querySelector('strong') || this.querySelector('.module-name');
            const name = this.dataset.title || (titleEl ? titleEl.textContent.trim() : currentMode);
            if (activeModulePill) { activeModulePill.textContent = name; activeModulePill.classList.add('set'); }
            updateStats();
            renderSuggestions(currentMode);

            if (fileBtn) {
                if (currentMode === 'resume') fileBtn.classList.remove('hidden'); else fileBtn.classList.add('hidden');
            }
            if (queryInput) queryInput.placeholder = isChatUI() ? 'Message TRON' : (placeholders[currentMode] || '');
            if (!isChatUI()) setResponse(generateResponse(currentMode, ''));

            showStatus(`${this.title || name} mode activated`, 'success');
            setTimeout(() => clearStatus(), 2000);
        });
    });

    if (submitBtn) {
        submitBtn.addEventListener('click', function () {
            const inputMode = inputModeSelect ? inputModeSelect.value : 'text';
            const query = queryInput ? queryInput.value.trim() : '';

            if (!currentMode) { showStatus('Please select a service module first', 'error'); return; }
            if (!query && currentMode !== 'resume') { showStatus('Please enter your query', 'error'); return; }
            if (!query && currentMode === 'resume' && !window.__resumeUploaded) {
                showStatus('Please upload a resume file or paste resume content first', 'error');
                return;
            }

            appendChatMessage('user', query || 'Analyze my uploaded resume.', true);
            if (queryInput) { 
                queryInput.value = ''; 
                clearMentions(queryInput);
                updateCharCount(); 
            }

            if (isChatUI()) {
                showThinking();
            } else {
                this.innerHTML = '<i class="loading-spinner"></i><span>Processing...</span>';
                showStatus('⚙️ Processing your request...', 'info', true);
            }
            this.disabled = true;

            // Extract mentioned session IDs from the input
            const mentionSessionIds = extractMentions(queryInput);
            // Also parse @[Session Name] chips from the query text
            const chipMatches = query.match(/@\[([^\]]+)\]/g) || [];
            chipMatches.forEach(match => {
                const title = match.slice(2, -1); // Remove @[ and ]
                const session = sessions.find(s => s.title === title);
                if (session && !mentionSessionIds.includes(session.id)) {
                    mentionSessionIds.push(session.id);
                }
            });
            // Remove the mention chips from the query sent to AI (they're for reference only)
            const cleanQuery = query.replace(/@\[[^\]]+\]\s*/g, '').trim();

            fetch('/api/process', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ 
                    mode: currentMode, 
                    query: cleanQuery, 
                    input_mode: inputMode,
                    context_session_ids: mentionSessionIds
                })
            })
            .then(res => res.json())
            .then(data => {
                hideThinking();
                if (data.status === 'success') {
                    setResponse(data.response);
                    addToHistory(currentMode, query, data.raw_response || '');
                    showStatus('✅ Query processed successfully', 'success');
                } else {
                    setResponse(`<div class="error-box">❌ ${data.error || 'Unknown error'}</div>`);
                    showStatus('❌ ' + (data.error || 'Error processing query'), 'error');
                }
                setTimeout(() => clearStatus(), 3000);
            })
            .catch(err => {
                hideThinking();
                setResponse(`<div class="error-box">❌ Connection error: ${err.message}</div>`);
                showStatus('❌ Connection failed', 'error');
            })
            .finally(() => {
                hideThinking();
                submitBtn.innerHTML = submitOriginal;
                submitBtn.disabled = false;
            });
        });
    }

    const speakBtn = $('speakBtn');
    if (speakBtn) speakBtn.addEventListener('click', function () {
        if (recognition && !isListening) recognition.start(); else showStatus('Speech recognition not supported', 'error');
    });

    const stopSpeakBtn = $('stopSpeakBtn');
    if (stopSpeakBtn) stopSpeakBtn.addEventListener('click', function () {
        if (recognition && isListening) recognition.stop();
    });

    if (voiceBtn) {
        voiceBtn.addEventListener('click', function () {
            if (isReading) {
                stopReading();
                clearStatus();
                return;
            }

            const text = getGeneratedResponseText();
            if (!text || text.includes('No response yet')) { showStatus('No content to read', 'error'); return; }

            if (recognition && isListening) recognition.stop();
            if (currentUtterance) speechSynthesis.cancel();

            speechToken += 1;
            speechChunks = splitSpeechChunks(text);
            if (!speechChunks.length) speechChunks = [text];
            speechChunkIndex = 0;

            setReadingState(true);
            speakNextChunk(speechToken);
        });
    }

    const copyBtn = $('copyResponseBtn');
    if (copyBtn) copyBtn.addEventListener('click', function () {
        const text = responseOutput ? responseOutput.innerText.trim() : '';
        if (!text || text.includes('No response yet')) { showStatus('Nothing to copy yet', 'error'); return; }
        navigator.clipboard.writeText(text)
            .then(() => showStatus('✅ Response copied to clipboard', 'success'))
            .catch(() => showStatus('❌ Copy failed', 'error'));
        setTimeout(() => clearStatus(), 2500);
    });

    const clearBtn = $('clearResponseBtn');
    if (clearBtn) clearBtn.addEventListener('click', function () {
        resetResponse();
        showStatus('Response cleared', 'info');
        setTimeout(() => clearStatus(), 2000);
    });

    if (fileBtn && resumeFile) {
        // fileBtn is a <label for="resumeFile"> — native label activation opens the
        // file picker even on iOS/Android where programmatic input.click() is blocked.
        fileBtn.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                resumeFile.click();
            }
        });

        resumeFile.addEventListener('change', function () {
            const file = this.files[0];
            this.value = '';
            if (!file) return;

            const ext = (file.name.split('.').pop() || '').toLowerCase();
            if (!['pdf', 'doc', 'docx'].includes(ext)) {
                showStatus('❌ Unsupported file type. Please upload a PDF, DOC, or DOCX file.', 'error');
                setTimeout(() => clearStatus(), 4000);
                return;
            }

            showStatus(`⬆️ Uploading "${file.name}"...`, 'info', true);
            const form = new FormData();
            form.append('file', file, file.name);

            // 2-minute timeout for Render cold starts / slow mobile networks
            const timeoutMs = 120000;
            const timer = setTimeout(() => {
                showStatus('⏱ Upload timed out — server may be waking up. Try again in a moment.', 'error');
                clearStatus();
                // Abort the fetch if still running
                xhr.abort();
            }, timeoutMs);

            fetch('/api/upload', {
                method: 'POST',
                body: form,
                // Keepalive ensures the request completes even if the page unloads
                // (helpful on mobile where navigation can happen during upload)
                // credentials: 'same-origin' // not needed, CORS handles it
            })
                // Clone response to read both text and status
                .then(res => {
                    clearTimeout(timer); // cancel timeout on successful response
                    return res.text().then(text => ({ status: res.status, text, ok: res.ok }));
                })
                .then(data => {
                    if (!data.ok || data.status >= 400) {
                        throw new Error(data.text || `Server returned ${data.status}`);
                    }
                    let dataParsed = {};
                    try { dataParsed = data.text ? JSON.parse(data.text) : {}; } catch (e) { dataParsed = { message: data.text }; }
                    if (dataParsed.status === 'error') {
                        throw new Error(dataParsed.message || dataParsed.error || 'Upload failed');
                    }
                    if (dataParsed.status === 'success') {
                        showStatus(`✅ Uploaded "${file.name}". Ask me anything about this resume.`, 'success');
                        if (queryInput) {
                            queryInput.value = '';
                            updateCharCount();
                            queryInput.placeholder = 'Ask anything about the uploaded resume';
                        }
                        window.__resumeUploaded = true;
                    } else {
                        throw new Error(dataParsed.message || 'Upload failed');
                    }
                })
                .then(() => {
                    setTimeout(() => clearStatus(), 4000);
                })
                .catch(err => {
                    clearTimeout(timer);
                    // Specific error messages for different failure modes
                    let msg = '';
                    if (err.message && err.message.includes('timed out')) {
                        msg = 'Upload timed out — server may be waking up from idle. Wait a minute and try again.';
                    } else if (err.message && err.message.includes('Server returned')) {
                        msg = err.message;
                    } else if (err.message && err.message.includes('Failed to fetch')) {
                        msg = 'Network error — could not reach the server. Check your connection and try again.';
                    } else if (err.message) {
                        msg = 'Upload failed: ' + err.message;
                    } else {
                        msg = 'Upload failed: network error. Please check your connection and try again.';
                    }
                    showStatus('❌ ' + msg, 'error');
                    // Log detailed error for debugging
                    console.error('Upload error:', err);
                });
        });
    }

    const clearHistoryBtn = $('clearHistoryBtn');
    if (clearHistoryBtn) clearHistoryBtn.addEventListener('click', function () {
        history = [];
        sessionCount = 0;
        if (isChatUI()) {
            sessions = [];
            activeSessionId = null;
            startNewChat();
        } else {
            updateStats();
            updateHistoryDisplay();
            refreshChatChrome();
        }
        showStatus('History cleared', 'info');
        setTimeout(() => clearStatus(), 2000);
    });

    updateHistoryDisplay();
    refreshChatChrome();
});

function enhanceMicControl() {
    const btn = $('micBtn');
    if (!btn) return;
    if (btn.parentElement && btn.parentElement.classList.contains('mic-control')) return;

    const wrap = document.createElement('span');
    wrap.className = 'mic-control';
    btn.parentNode.insertBefore(wrap, btn);
    wrap.appendChild(btn);
    wrap.insertAdjacentHTML('afterbegin', '<span class="mic-wave left"><i></i><i></i><i></i></span>');
    wrap.insertAdjacentHTML('beforeend', '<span class="mic-wave right"><i></i><i></i><i></i></span>');
}

function enhanceInputMode(select) {
    if (!select || select.dataset.enhanced === '1') return;
    select.dataset.enhanced = '1';

    const wrap = document.createElement('div');
    wrap.className = 'mode-select-wrap';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'mode-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.innerHTML = '<span class="mode-select-value"></span><i class="fas fa-chevron-down"></i>';

    const menu = document.createElement('div');
    menu.className = 'mode-select-menu';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', 'Input mode');

    const options = Array.from(select.options).map(function (option) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'mode-select-option';
        item.dataset.value = option.value;
        item.textContent = option.textContent.trim();
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', 'false');
        menu.appendChild(item);
        return item;
    });

    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    wrap.appendChild(select);
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    function currentText() {
        return select.options[select.selectedIndex] ? select.options[select.selectedIndex].textContent.trim() : 'TEXT';
    }

    function sync() {
        trigger.querySelector('.mode-select-value').textContent = currentText();
        options.forEach(function (item) {
            const active = item.dataset.value === select.value;
            item.classList.toggle('active', active);
            item.setAttribute('aria-selected', active ? 'true' : 'false');
        });
    }

    function close() {
        menu.classList.remove('open');
        trigger.setAttribute('aria-expanded', 'false');
    }

    trigger.addEventListener('click', function (event) {
        event.stopPropagation();
        const open = menu.classList.toggle('open');
        trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    options.forEach(function (item) {
        item.addEventListener('click', function (event) {
            event.stopPropagation();
            select.value = item.dataset.value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            sync();
            close();
        });
    });

    document.addEventListener('click', function (event) {
        if (!wrap.contains(event.target)) close();
    });

    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') close();
    });

    select.addEventListener('change', sync);
    sync();
}

function addToHistory(mode, query, response) {
    history.unshift({
        mode: mode,
        query: query.substring(0, 50) + (query.length > 50 ? '...' : ''),
        fullQuery: query,
        timestamp: new Date().toLocaleTimeString(),
        fullResponse: response,
        sessionId: activeSessionId
    });
    if (history.length > 10) history.pop();
    sessionCount++;
    updateStats();
    updateHistoryDisplay();
    refreshChatChrome();
}

function updateHistoryDisplay() {
    const out = $('historyOutput');
    if (!out) return;

    if (isChatUI() && sessions.length) {
        out.innerHTML = sessions.map((session) => `
            <div class="history-item" data-session-id="${session.id}">
                <div class="history-meta">
                    <span class="history-mode">${session.mode ? session.mode.toUpperCase() : 'CHAT'}</span>
                    <span class="history-time">${formatSessionTime(session.updatedAt)}</span>
                </div>
                <p class="history-query">${escapeHtml(session.title)}</p>
            </div>`).join('');
        out.querySelectorAll('.history-item').forEach(el => {
            el.addEventListener('click', function () {
                const session = sessions.find((s) => s.id === this.dataset.sessionId);
                if (session) switchSession(session.id);
            });
        });
        return;
    }

    if (history.length === 0) { out.innerHTML = emptyHistoryMarkup; return; }
    out.innerHTML = history.map((item, index) => `
        <div class="history-item" data-index="${index}">
            <div class="history-meta">
                <span class="history-mode">${item.mode}</span>
                <span class="history-time">${item.timestamp}</span>
            </div>
            <p class="history-query">${escapeHtml(item.query)}</p>
        </div>`).join('');
    out.querySelectorAll('.history-item').forEach(el => {
        el.addEventListener('click', function () {
            const item = history[Number(this.dataset.index)];
            if (item) openHistoryEntry(item);
        });
    });
}

function openHistoryEntry(item) {
    if (item && item.sessionId && sessions.some((s) => s.id === item.sessionId)) {
        switchSession(item.sessionId);
        return;
    }
    if (item) loadHistoryItem(item.mode, item.fullQuery);
}

function loadHistoryItem(mode, query) {
    const input = $('queryInput');
    if (input) { input.value = query; updateCharCount(); }
    const btn = $(mode + 'Btn');
    if (btn) btn.click();
    showStatus(`Loaded previous ${mode} query`, 'info');
    setTimeout(() => clearStatus(), 2000);
}

/* Keep the phone layout inside the visible area while the on-screen keyboard is open,
   so the module bar (and the rest of the header) stay reachable and tappable. */
(function syncMobileViewport() {
    const vv = window.visualViewport;
    if (!vv || !isChatUI()) return;

    const mobile = window.matchMedia('(max-width: 760px)');
    let frame = 0;

    function apply() {
        frame = 0;
        if (!mobile.matches) {
            document.documentElement.style.removeProperty('--app-height');
            document.body.classList.remove('keyboard-open');
            return;
        }

        // A virtual keyboard shrinks the visual viewport by much more than the
        // mobile browser's address bar (which is ~50-80px). Ignore pinch zoom.
        const keyboardOpen = vv.scale <= 1.05 && vv.height < window.innerHeight - 120;
        document.body.classList.toggle('keyboard-open', keyboardOpen);

        if (keyboardOpen) {
            document.documentElement.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
            // iOS may pan the page to reveal the focused field; snap back so the
            // topbar and modules stay on screen instead of being pushed away.
            if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
        } else {
            document.documentElement.style.removeProperty('--app-height');
        }
    }

    function schedule() {
        if (!frame) frame = requestAnimationFrame(apply);
    }

    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    if (mobile.addEventListener) mobile.addEventListener('change', schedule);
    window.addEventListener('orientationchange', () => setTimeout(schedule, 180));
    apply();
})();

/* Chrome's native pull-to-refresh does not fire inside this fixed-height chat
   shell, so the feed implements the same gesture: pull down at the top of the
   conversation, release past the threshold, and the page reloads. */
(function setupChatPullToRefresh() {
    if (!isChatUI()) return;
    if (!('ontouchstart' in window)) return;

    const feed = document.getElementById('responseOutput');
    const room = document.querySelector('.chat-room');
    const pull = document.getElementById('pullRefresh');
    if (!feed || !room || !pull) return;

    const label = pull.querySelector('.pull-refresh-label');
    const mobile = window.matchMedia('(max-width: 900px)');
    if (!mobile.matches) return;

    const ARM_AT = 52;       // visual pixels that arm the refresh
    const MAX_OFFSET = 92;   // furthest the indicator travels
    const RESISTANCE = 0.62; // finger pixels -> visual pixels

    let startX = 0;
    let startY = 0;
    let offset = 0;
    let tracking = false;
    let pulling = false;
    let busy = false;
    let suppressUntil = 0;

    function paint(next) {
        offset = next;
        room.style.setProperty('--pull-offset', `${next}px`);
        room.style.setProperty('--pull-angle', `${Math.round(next * 4.5)}deg`);

        const armed = next >= ARM_AT;
        room.classList.toggle('armed', armed);
        label.textContent = armed ? 'Release to refresh' : 'Pull to refresh';
    }

    function reset() {
        if (busy) return;
        tracking = false;
        pulling = false;
        offset = 0;
        room.classList.remove('pulling', 'armed');
        room.style.removeProperty('--pull-offset');
        room.style.removeProperty('--pull-angle');
        pull.setAttribute('aria-hidden', 'true');
        label.textContent = 'Pull to refresh';
    }

    function refresh() {
        if (busy) return;
        busy = true;
        tracking = false;
        pulling = false;
        room.classList.remove('pulling', 'armed');
        room.classList.add('refreshing');
        room.style.removeProperty('--pull-offset');
        room.style.removeProperty('--pull-angle');
        label.textContent = 'Refreshing…';
        pull.setAttribute('aria-hidden', 'false');
        if (navigator.vibrate) navigator.vibrate(12);
        window.setTimeout(() => window.location.reload(), 260);
    }

    feed.addEventListener('touchstart', (event) => {
        if (busy || event.touches.length !== 1) return;
        if (feed.scrollTop > 0) return;
        startX = event.touches[0].clientX;
        startY = event.touches[0].clientY;
        tracking = true;
        pulling = false;
    }, { passive: true });

    feed.addEventListener('touchmove', (event) => {
        if (!tracking || busy || event.touches.length !== 1) return;

        const touch = event.touches[0];
        const dy = touch.clientY - startY;
        const dx = Math.abs(touch.clientX - startX);

        if (!pulling) {
            if (feed.scrollTop > 0 || dy <= 0) { tracking = false; return; }
            if (dy < 6) return;
            if (dx > dy * 1.25) { tracking = false; return; } // horizontal swipe
            pulling = true;
            room.classList.add('pulling');
            pull.setAttribute('aria-hidden', 'false');
        }

        if (feed.scrollTop > 0 || dy <= 0) { reset(); return; }

        event.preventDefault();
        const next = Math.min(MAX_OFFSET, Math.round(dy * RESISTANCE));
        paint(next);
        if (next > 10) suppressUntil = performance.now() + 650;
    }, { passive: false });

    feed.addEventListener('touchend', () => {
        if (!tracking || busy) return;
        if (pulling && offset >= ARM_AT) {
            refresh();
        } else {
            reset();
        }
    }, { passive: true });

    feed.addEventListener('touchcancel', reset, { passive: true });

    // A pull must not also activate the card or link under the finger.
    feed.addEventListener('click', (event) => {
        if (performance.now() > suppressUntil) return;
        suppressUntil = 0;
        event.preventDefault();
        event.stopPropagation();
    }, true);

    if (mobile.addEventListener) {
        mobile.addEventListener('change', () => {
            if (!mobile.matches) reset();
        });
    }
})();

/* ============================================================
   Cross-chat reference: @mention autocomplete (single-select)
   to pull context from previous chat sessions into the query.
   ============================================================ */

let mentionDropdown = null;
let mentionSessions = [];      // Filtered sessions for dropdown
let mentionActiveIndex = -1;   // Keyboard navigation index

function syncSessionToBackend(session) {
    if (!session) return;
    fetch('/api/sessions/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            session_id: session.id,
            title: session.title,
            mode: session.mode,
            messages: session.messages,
            updatedAt: session.updatedAt
        })
    }).catch(() => {});
}

function syncAllSessionsToBackend() {
    sessions.forEach(syncSessionToBackend);
}

const originalRenderSessions = renderSessions;
renderSessions = function() {
    originalRenderSessions.apply(this, arguments);
    syncAllSessionsToBackend();
};

function showMentionDropdown(inputEl, searchTerm) {
    const active = activeSession();
    mentionSessions = sessions
        .filter(s => s.id !== (active?.id))
        .filter(s => searchTerm.length === 0 || s.title.toLowerCase().includes(searchTerm.toLowerCase()))
        .slice(0, 8);
    
    if (!mentionSessions.length) {
        hideMentionDropdown();
        return;
    }
    
    if (!mentionDropdown) {
        mentionDropdown = document.createElement('div');
        mentionDropdown.className = 'mention-dropdown';
        mentionDropdown.setAttribute('role', 'listbox');
        mentionDropdown.setAttribute('aria-label', 'Select chat to reference');
        document.body.appendChild(mentionDropdown);
    }
    
    mentionDropdown.innerHTML = mentionSessions.map((session, index) => `
        <div class="mention-option" role="option" data-index="${index}" data-session-id="${session.id}" tabindex="-1">
            <span class="mention-icon"><i class="fas ${sessionIcon(session.mode)}"></i></span>
            <span class="mention-title">${escapeHtml(session.title)}</span>
            <span class="mention-meta">${session.mode ? session.mode.toUpperCase() : 'CHAT'} · ${formatSessionTime(session.updatedAt)}</span>
        </div>
    `).join('');
    
    mentionActiveIndex = -1;
    
    const rect = inputEl.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const dropdownMaxHeight = Math.min(300, viewportHeight * 0.4);
    mentionDropdown.style.maxHeight = dropdownMaxHeight + 'px';
    
    // Position above input by default
    const spaceAbove = rect.top;
    const spaceBelow = viewportHeight - rect.bottom;
    const prefersAbove = spaceAbove >= dropdownMaxHeight || spaceAbove > spaceBelow;
    
    mentionDropdown.style.left = (rect.left + window.scrollX) + 'px';
    mentionDropdown.style.right = 'auto';
    
    if (prefersAbove) {
        mentionDropdown.style.top = 'auto';
        mentionDropdown.style.bottom = (viewportHeight - rect.top + window.scrollY + 4) + 'px';
        mentionDropdown.classList.add('mention-dropdown--above');
    } else {
        mentionDropdown.style.top = (rect.bottom + window.scrollY + 4) + 'px';
        mentionDropdown.style.bottom = 'auto';
        mentionDropdown.classList.remove('mention-dropdown--above');
    }
    
    // Ensure horizontal bounds
    const dropdownWidth = 340;
    if (rect.left + dropdownWidth > window.innerWidth - 8) {
        mentionDropdown.style.left = (window.innerWidth - dropdownWidth - 8 + window.scrollX) + 'px';
    }
    
    mentionDropdown.classList.add('show');
    
    mentionDropdown.querySelectorAll('.mention-option').forEach(opt => {
        opt.addEventListener('click', () => selectMention(opt.dataset.sessionId));
    });
}

function hideMentionDropdown() {
    if (mentionDropdown) {
        mentionDropdown.classList.remove('show');
        mentionSessions = [];
        mentionActiveIndex = -1;
    }
}

function selectMention(sessionId) {
    const session = sessions.find(s => s.id === sessionId);
    if (!session) return;
    
    const input = $('queryInput');
    if (!input) return;
    
    const text = input.value;
    const lastAt = text.lastIndexOf('@');
    if (lastAt === -1) return;
    
    const before = text.substring(0, lastAt);
    const after = text.substring(input.selectionStart);
    const chip = ` @[${escapeHtml(session.title)}] `;
    input.value = before + chip + after;
    input.focus();
    updateCharCount();
    
    input.dataset.mentionSessions = JSON.stringify([
        ...(JSON.parse(input.dataset.mentionSessions || '[]')),
        sessionId
    ]);
    
    hideMentionDropdown();
}

function extractMentions(inputEl) {
    try {
        return JSON.parse(inputEl.dataset.mentionSessions || '[]');
    } catch {
        return [];
    }
}

function clearMentions(inputEl) {
    inputEl.dataset.mentionSessions = '[]';
}

// Initialize mention autocomplete on queryInput
function initMentionAutocomplete() {
    const input = $('queryInput');
    if (!input) return;
    
    input.dataset.mentionSessions = '[]';
    
    input.addEventListener('input', function() {
        const text = this.value;
        const cursorPos = this.selectionStart;
        
        // Find the last @ before cursor
        const beforeCursor = text.substring(0, cursorPos);
        const lastAt = beforeCursor.lastIndexOf('@');
        
        if (lastAt !== -1 && lastAt === beforeCursor.length - 1 || 
            (lastAt !== -1 && /^\s*$/.test(beforeCursor.substring(lastAt + 1)))) {
            // Check if we're in a mention (not in a chip already)
            const afterAt = beforeCursor.substring(lastAt + 1);
            if (!afterAt.includes('[') && !afterAt.includes(']')) {
                const searchTerm = afterAt.trim();
                showMentionDropdown(this, searchTerm);
                return;
            }
        }
        hideMentionDropdown();
    });
    
    input.addEventListener('keydown', function(e) {
        if (!mentionDropdown || !mentionDropdown.classList.contains('show')) return;
        
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            mentionActiveIndex = Math.min(mentionActiveIndex + 1, mentionSessions.length - 1);
            updateMentionHighlight();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            mentionActiveIndex = Math.max(mentionActiveIndex - 1, -1);
            updateMentionHighlight();
        } else if (e.key === 'Enter' && mentionActiveIndex >= 0) {
            e.preventDefault();
            selectMention(mentionSessions[mentionActiveIndex].id);
        } else if (e.key === 'Escape') {
            hideMentionDropdown();
        }
    });
    
    // Close dropdown when clicking outside
    document.addEventListener('click', function(e) {
        if (mentionDropdown && !mentionDropdown.contains(e.target) && e.target !== input) {
            hideMentionDropdown();
        }
    });
}

function updateMentionHighlight() {
    if (!mentionDropdown) return;
    mentionDropdown.querySelectorAll('.mention-option').forEach((opt, index) => {
        opt.classList.toggle('active', index === mentionActiveIndex);
    });
}

// Initialize on DOM ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMentionAutocomplete);
} else {
    initMentionAutocomplete();
}
