// ==UserScript==
// @name         ChatGPT Universal Exporter Enhanced Beta
// @namespace    https://github.com/zjt666666zjt/ChatGPT_Exporter
// @version      1.1.0-beta.4
// @description  Export ChatGPT conversations and Projects to ZIP as JSON, Markdown, and readable HTML with adaptive retry and failure reports.
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @homepageURL  https://github.com/zjt666666zjt/ChatGPT_Exporter
// @supportURL   https://github.com/zjt666666zjt/ChatGPT_Exporter/issues
// @downloadURL  https://raw.githubusercontent.com/zjt666666zjt/ChatGPT_Exporter/main/chatgpt-exporter-beta.user.js
// @updateURL    https://raw.githubusercontent.com/zjt666666zjt/ChatGPT_Exporter/main/chatgpt-exporter-beta.user.js
// @grant        none
// @noframes
// @license      MIT
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    if (window.top !== window.self) return;

    const VERSION = '1.1.0-beta.4';
    const PAGE_LIMIT = 100;
    const BASE_DELAY = 650;
    const JITTER = 350;
    const RETRY_BASE_DELAY = 2000;
    const MAX_RETRY_DELAY = 60000;
    const MAX_RETRIES = 5;
    const REQUEST_TIMEOUT_MS = 30000;
    const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
    const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

    let accessToken = null;
    const capturedWorkspaceIds = new Set();
    let adaptiveDelay = BASE_DELAY;
    let nextRequestAt = 0;

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    function sanitizeFilename(value, fallback = 'Untitled', maxBytes = 150) {
        let cleaned = String(value == null ? '' : value)
            .replace(/[\x00-\x1F\x7F\/\\?%*:|"<>]/g, '-')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/^\.+/, '_')
            .replace(/[\s.]+$/, '');

        if (!cleaned || cleaned === '.' || cleaned === '..') cleaned = fallback;

        let out = '';
        let bytes = 0;
        for (const ch of cleaned) {
            const cp = ch.codePointAt(0);
            const chBytes = UTF8_ENCODER ? UTF8_ENCODER.encode(ch).length : (cp > 0xFFFF ? 4 : (cp > 0x7F ? 3 : 1));
            if (bytes + chBytes > maxBytes) break;
            out += ch;
            bytes += chBytes;
        }
        out = out.replace(/[\s.]+$/, '');
        if (!out || out === '.' || out === '..') out = fallback;
        if (RESERVED_WIN_NAMES.test(out)) out = `_${out}`;
        return out;
    }

    function toTimestampMs(value) {
        if (value == null || value === '') return null;
        if (typeof value === 'number') {
            if (!Number.isFinite(value) || value <= 0) return null;
            return value > 1e12 ? value : value * 1000;
        }
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (!trimmed) return null;
            if (/^\d+(\.\d+)?$/.test(trimmed)) {
                const num = Number(trimmed);
                if (!Number.isFinite(num) || num <= 0) return null;
                return num > 1e12 ? num : num * 1000;
            }
            const parsed = Date.parse(trimmed);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        }
        return null;
    }

    function formatLocaleDate(value) {
        const ms = toTimestampMs(value);
        return ms != null ? new Date(ms).toLocaleString() : '';
    }

    function formatFileStamp(value) {
        const ms = toTimestampMs(value);
        const date = ms != null ? new Date(ms) : new Date();
        return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}_${String(date.getHours()).padStart(2, '0')}${String(date.getMinutes()).padStart(2, '0')}${String(date.getSeconds()).padStart(2, '0')}`;
    }

    const ICON_DOWNLOAD = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"></path></svg>`;
    const ICON_SPINNER = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" fill="none" opacity="0.25"></circle><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"></path></svg>`;
    const ICON_CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.2l-3.5-3.5L4 14.2 9 19l11-11-1.5-1.5z"></path></svg>`;
    const ICON_ERROR = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 21h22L12 2 1 21zm12-3h-2v2h2v-2zm0-8h-2v6h2v-6z"></path></svg>`;

    (function interceptFetch() {
        const rawFetch = window.fetch;
        if (typeof rawFetch !== 'function') return;
        window.fetch = function (resource, options) {
            try {
                const isReq = typeof Request !== 'undefined' && resource instanceof Request;
                const requestUrl = isReq ? resource.url : (resource instanceof URL ? resource.href : String(resource || ''));
                const url = new URL(requestUrl, location.href);
                if (url.origin === location.origin) {
                    const candidates = [];
                    if (isReq) candidates.push(resource.headers);
                    if (options && options.headers) candidates.push(options.headers);
                    for (const headersLike of candidates) captureHeaders(headersLike);
                }
            } catch (_) {}
            return rawFetch.apply(this, arguments);
        };
    })();

    function headerValue(headersLike, name) {
        if (!headersLike) return null;
        const needle = name.toLowerCase();
        try {
            if (headersLike instanceof Headers) return headersLike.get(name);
            if (Array.isArray(headersLike)) {
                const pair = headersLike.find(entry => Array.isArray(entry) && String(entry[0]).toLowerCase() === needle);
                return pair ? pair[1] : null;
            }
            if (typeof headersLike === 'object') {
                const key = Object.keys(headersLike).find(k => k.toLowerCase() === needle);
                return key ? headersLike[key] : null;
            }
        } catch (_) {}
        return null;
    }

    function captureHeaders(headersLike) {
        const auth = headerValue(headersLike, 'Authorization');
        if (auth && /^Bearer\s+(.+)/i.test(String(auth))) {
            const token = String(auth).replace(/^Bearer\s+/i, '').trim();
            if (token && token.toLowerCase() !== 'dummy') accessToken = token;
        }
        const workspaceId = headerValue(headersLike, 'ChatGPT-Account-Id');
        if (workspaceId) capturedWorkspaceIds.add(String(workspaceId));
    }

    async function fetchWithTimeout(input, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
        if (typeof AbortController === 'undefined') return fetch(input, init);
        const controller = new AbortController();
        const upstreamSignal = init && init.signal;
        if (upstreamSignal) {
            if (upstreamSignal.aborted) controller.abort();
            else upstreamSignal.addEventListener('abort', () => controller.abort(), { once: true });
        }
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(input, { ...init, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    async function refreshAccessToken() {
        try {
            const response = await fetchWithTimeout('/api/auth/session?unstable_client=true', {}, 15000);
            if (response.ok) {
                const session = await response.json();
                if (session && typeof session.accessToken === 'string' && session.accessToken.trim()) {
                    accessToken = session.accessToken.trim();
                    return accessToken;
                }
            }
        } catch (_) {}
        return null;
    }

    async function ensureAccessToken() {
        if (accessToken) return accessToken;
        const token = await refreshAccessToken();
        if (token) return token;
        alert('无法获取 Access Token。请刷新 ChatGPT，打开任意一个对话后再试。');
        return null;
    }

    function getOaiDeviceId() {
        const match = document.cookie.match(/(?:^|;\s*)oai-did=([^;]+)/);
        if (!match) return null;
        try { return decodeURIComponent(match[1]); } catch (_) { return match[1]; }
    }

    function buildHeaders(workspaceId) {
        const headers = { Authorization: `Bearer ${accessToken}` };
        const did = getOaiDeviceId();
        if (did) headers['oai-device-id'] = did;
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
        return headers;
    }

    function getRetryAfterMs(response) {
        const raw = response && response.headers ? response.headers.get('Retry-After') : null;
        if (!raw) return 0;
        const seconds = Number(raw);
        if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
        const absolute = Date.parse(raw);
        return Number.isFinite(absolute) ? Math.max(0, absolute - Date.now()) : 0;
    }

    async function paceRequest(extra = 0) {
        const now = Date.now();
        const wait = Math.max(0, nextRequestAt - now, extra);
        if (wait) await sleep(wait);
        nextRequestAt = Date.now() + adaptiveDelay + Math.random() * JITTER;
    }

    async function fetchWithRetry(input, init = {}, retries = MAX_RETRIES) {
        let attempt = 0;
        let retriedAuth = false;
        let currentInit = init;
        while (true) {
            await paceRequest();
            try {
                const response = await fetchWithTimeout(input, currentInit);
                if (response.ok) {
                    adaptiveDelay = Math.max(BASE_DELAY, adaptiveDelay * 0.92);
                    return response;
                }

                if (response.status === 401 && !retriedAuth && currentInit && currentInit.headers) {
                    retriedAuth = true;
                    const refreshed = await refreshAccessToken();
                    if (refreshed) {
                        currentInit = {
                            ...currentInit,
                            headers: { ...currentInit.headers, Authorization: `Bearer ${refreshed}` }
                        };
                        continue;
                    }
                }

                const retryable = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
                if (!retryable || attempt >= retries) return response;

                const serverDelay = getRetryAfterMs(response);
                const exponential = Math.min(MAX_RETRY_DELAY, RETRY_BASE_DELAY * Math.pow(2, attempt));
                const wait = Math.min(MAX_RETRY_DELAY, Math.max(serverDelay, exponential) + Math.random() * JITTER);
                if (response.status === 429) adaptiveDelay = Math.min(5000, Math.max(adaptiveDelay * 1.7, BASE_DELAY + 500));
                attempt++;
                await paceRequest(wait);
            } catch (error) {
                if (attempt >= retries) throw error;
                const wait = Math.min(MAX_RETRY_DELAY, RETRY_BASE_DELAY * Math.pow(2, attempt) + Math.random() * JITTER);
                attempt++;
                await paceRequest(wait);
            }
        }
    }

    async function requestJson(url, init, context) {
        const response = await fetchWithRetry(url, init);
        if (!response.ok) {
            const error = new Error(`${context || '请求失败'} (${response.status})`);
            error.status = response.status;
            throw error;
        }
        try {
            return await response.json();
        } catch (_) {
            throw new Error(`${context || '请求失败'}：响应不是有效 JSON`);
        }
    }

    function wrapCodeFence(code, lang = '') {
        const text = String(code == null ? '' : code);
        let maxTicks = 0;
        const matches = text.match(/`+/g);
        if (matches) {
            for (const match of matches) {
                if (match.length > maxTicks) maxTicks = match.length;
            }
        }
        const fence = '`'.repeat(Math.max(3, maxTicks + 1));
        const safeLang = String(lang || '').replace(/[\r\n`]/g, '').trim();
        return `${fence}${safeLang}\n${text.replace(/\n$/, '')}\n${fence}`;
    }

    function closeUnclosedFence(markdown) {
        const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
        let openChar = '';
        let openLen = 0;
        for (const line of lines) {
            if (!openChar) {
                const m = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
                if (m && (m[1][0] !== '`' || !m[2].includes('`'))) {
                    openChar = m[1][0];
                    openLen = m[1].length;
                }
            } else {
                const closeRe = new RegExp(`^\\s{0,3}${openChar}{${openLen},}\\s*$`);
                if (closeRe.test(line)) {
                    openChar = '';
                    openLen = 0;
                }
            }
        }
        return openChar ? `${markdown}\n${openChar.repeat(openLen)}` : markdown;
    }

    function partToText(part) {
        if (typeof part === 'string') return part;
        if (part == null) return '';
        if (typeof part === 'number' || typeof part === 'boolean') return String(part);
        if (typeof part === 'object') {
            if (typeof part.text === 'string') return part.text;
            if (typeof part.content === 'string') return part.content;
            if (part.content_type === 'audio_asset_pointer' && typeof part.asset_pointer === 'string') {
                return `[Audio: ${part.asset_pointer}]`;
            }
            if (part.content_type === 'video_container_asset_pointer' && typeof part.asset_pointer === 'string') {
                return `[Video: ${part.asset_pointer}]`;
            }
            if (part.content_type === 'real_time_user_audio_video_asset_pointer') {
                const ptr = (part.audio_asset_pointer && part.audio_asset_pointer.asset_pointer)
                    || (part.video_container_asset_pointer && part.video_container_asset_pointer.asset_pointer)
                    || 'realtime-media';
                return `[Media: ${ptr}]`;
            }
            if (typeof part.asset_pointer === 'string') {
                const prompt = part.metadata && part.metadata.dalle && part.metadata.dalle.prompt;
                return prompt ? `[Image: ${part.asset_pointer} | Prompt: ${prompt}]` : `[Image: ${part.asset_pointer}]`;
            }
            if (typeof part.url === 'string') return `[Attachment: ${part.url}]`;
        }
        return '';
    }

    function messageText(message) {
        const content = message && message.content;
        if (!content) return '';
        const ctype = content.content_type;
        let body = '';

        if (ctype === 'code' && typeof content.text === 'string') {
            body = content.text.trim() ? wrapCodeFence(content.text, content.language || 'text') : '';
        } else if (ctype === 'execution_output' && typeof content.text === 'string') {
            body = content.text.trim() ? wrapCodeFence(content.text, 'output') : '';
        } else if (ctype === 'thoughts' && Array.isArray(content.thoughts)) {
            body = content.thoughts
                .map(t => {
                    if (!t) return '';
                    const summary = typeof t.summary === 'string' && t.summary.trim() ? `: ${t.summary.trim()}` : '';
                    const detail = typeof t.content === 'string' ? t.content.trim() : '';
                    if (!summary && !detail) return '';
                    return detail
                        ? `> **[Thought${summary}]**\n> ${detail.replace(/\r?\n/g, '\n> ')}`
                        : `> **[Thought${summary}]**`;
                })
                .filter(Boolean)
                .join('\n\n');
        } else if (ctype === 'reasoning_recap' && typeof content.content === 'string') {
            body = content.content.trim() ? `*${content.content.trim()}*` : '';
        } else if (ctype === 'tether_quote') {
            const header = [content.title ? `**${content.title}**` : '', content.url ? `(${content.url})` : ''].filter(Boolean).join(' ');
            const quote = typeof content.text === 'string' ? content.text.trim() : '';
            body = [header, quote].filter(Boolean).map(line => `> ${line.replace(/\r?\n/g, '\n> ')}`).join('\n');
        } else if (ctype === 'tether_browsing_display') {
            body = String(content.result || content.summary || '').trim();
        } else if (Array.isArray(content.parts)) {
            body = content.parts.map(partToText).filter(Boolean).join('\n');
        } else if (typeof content.text === 'string') {
            body = content.text;
        } else if (typeof content.content === 'string') {
            body = content.content;
        }

        const attachments = message && message.metadata && message.metadata.attachments;
        if (Array.isArray(attachments) && attachments.length) {
            const attNotes = [];
            for (const att of attachments) {
                const name = att && (att.name || att.id);
                if (name && !body.includes(String(name))) {
                    attNotes.push(`[Attachment: ${name}]`);
                }
            }
            if (attNotes.length) {
                body = body ? `${body}\n${attNotes.join('\n')}` : attNotes.join('\n');
            }
        }
        return body;
    }

    function selectConversationNodes(mapping, currentNode) {
        if (currentNode && mapping[currentNode]) {
            const chain = [];
            const seen = new Set();
            let nodeId = currentNode;
            while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
                seen.add(nodeId);
                chain.push(mapping[nodeId]);
                nodeId = mapping[nodeId].parent;
            }
            chain.reverse();
            return chain;
        }

        const keys = Object.keys(mapping);
        if (!keys.length) return [];

        const roots = keys.filter(k => {
            const node = mapping[k];
            return node && (!node.parent || !mapping[node.parent]);
        });

        if (roots.length === 1) {
            const forward = [];
            const seen = new Set();
            let curr = mapping[roots[0]];
            while (curr && !seen.has(curr.id || curr)) {
                seen.add(curr.id || curr);
                forward.push(curr);
                const children = Array.isArray(curr.children) ? curr.children.filter(cid => mapping[cid] && !seen.has(cid)) : [];
                curr = children.length ? mapping[children[children.length - 1]] : null;
            }
            if (forward.some(n => n && n.message)) return forward;
        }

        return Object.values(mapping).slice().sort((a, b) => {
            const ta = toTimestampMs(a?.message?.create_time) ?? Number.MAX_SAFE_INTEGER;
            const tb = toTimestampMs(b?.message?.create_time) ?? Number.MAX_SAFE_INTEGER;
            return ta - tb;
        });
    }

    function parseConversation(convData) {
        const mapping = (convData && convData.mapping) || {};
        const selected = selectConversationNodes(mapping, convData && convData.current_node);

        const messages = [];
        for (const node of selected) {
            const message = node && node.message;
            if (!message) continue;
            if (message.metadata && message.metadata.is_visually_hidden_from_conversation) continue;
            const role = message.author && message.author.role;
            const ctype = message.content && message.content.content_type;
            const allowedTool = role === 'tool' && (ctype === 'execution_output' || ctype === 'tether_quote');
            if (role !== 'user' && role !== 'assistant' && !allowedTool) continue;
            const content = messageText(message);
            if (!content || !content.trim()) continue;
            messages.push({
                role,
                content,
                createTime: message.create_time || null,
                model: (message.metadata && (message.metadata.model_slug || message.metadata.default_model_slug)) || ''
            });
        }

        return {
            title: (convData && convData.title) || 'Untitled Conversation',
            createTime: (convData && convData.create_time) || null,
            updateTime: (convData && convData.update_time) || null,
            conversationId: (convData && (convData.conversation_id || convData.id)) || '',
            model: (convData && convData.default_model_slug) || '',
            messages
        };
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function safeUrl(raw) {
        try {
            const decoded = String(raw || '')
                .trim()
                .replace(/&amp;/g, '&')
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>');
            if (!decoded || /^[\x00-\x20]*(?:javascript|vbscript|data|file|blob):/i.test(decoded)) return '#';
            if (decoded.startsWith('#')) return escapeHtml(decoded);
            const url = new URL(decoded, 'https://chatgpt.com/');
            if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return '#';
            return escapeHtml(url.href);
        } catch (_) {
            return '#';
        }
    }

    function applyInlineEmphasis(escapedText) {
        let text = escapedText;
        text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        text = text.replace(/(^|[^\w])__([^_\n]+)__(?![\w])/g, '$1<strong>$2</strong>');
        text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
        text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
        text = text.replace(/(^|[^\w])_([^_\n]+)_(?![\w])/g, '$1<em>$2</em>');
        return text;
    }

    function renderInlineMarkdown(input) {
        let text = String(input == null ? '' : input).replace(/\x00/g, '');
        const tokens = [];
        const token = (html, altText = '') => {
            const id = tokens.length;
            tokens.push({ html, altText });
            return `\x00UETOKEN_${id}\x00`;
        };
        const resolveHtml = str => str.replace(/\x00UETOKEN_(\d+)\x00/g, (_, idx) => tokens[Number(idx)]?.html || '');
        const resolveAlt = str => str.replace(/\x00UETOKEN_(\d+)\x00/g, (_, idx) => tokens[Number(idx)]?.altText || '');

        text = text.replace(/(`+)([^\n]*?)\1/g, (_, _ticks, code) => {
            const esc = escapeHtml(code);
            return token(`<code>${esc}</code>`, esc);
        });
        text = text.replace(/\\\(([^\n]+?)\\\)/g, (_, math) => {
            const esc = escapeHtml(math);
            return token(`<span class="math-inline">${esc}</span>`, esc);
        });
        text = text.replace(/(^|[^$\\])\$(?!\s)([^$\n]*?[^\s$\\])\$(?![0-9$])/g, (_, prefix, math) => {
            const esc = escapeHtml(math);
            return `${prefix}${token(`<span class="math-inline">${esc}</span>`, esc)}`;
        });
        text = text.replace(/(^|[^$\\])\$([^\s$\\])\$(?![0-9$])/g, (_, prefix, math) => {
            const esc = escapeHtml(math);
            return `${prefix}${token(`<span class="math-inline">${esc}</span>`, esc)}`;
        });
        text = escapeHtml(text);
        text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;.*?&quot;)?\)/g, (_, alt, url) => {
            const cleanAlt = resolveAlt(alt);
            return token(`<img src="${safeUrl(url)}" alt="${cleanAlt}" loading="lazy">`, cleanAlt);
        });
        text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;.*?&quot;)?\)/g, (_, label, url) => token(`<a href="${safeUrl(url)}" target="_blank" rel="noreferrer noopener">${resolveHtml(applyInlineEmphasis(label))}</a>`));
        text = applyInlineEmphasis(text);
        return resolveHtml(text);
    }

    function splitTableRow(line) {
        let value = String(line || '').trim();
        if (value.startsWith('|')) value = value.slice(1);
        if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
        const cells = [];
        let current = '';
        for (let idx = 0; idx < value.length; idx++) {
            if (value[idx] === '\\' && idx + 1 < value.length && value[idx + 1] === '|') {
                current += '|';
                idx++;
            } else if (value[idx] === '|') {
                cells.push(current.trim());
                current = '';
            } else {
                current += value[idx];
            }
        }
        cells.push(current.trim());
        return cells;
    }

    function isTableSeparator(line) {
        const cells = splitTableRow(line);
        return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
    }

    function renderMarkdownToHtml(markdown, depth = 0) {
        const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
        const out = [];
        let i = 0;

        while (i < lines.length) {
            const line = lines[i];
            if (!line.trim()) { i++; continue; }

            const fence = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
            if (fence && (fence[1][0] !== '`' || !fence[2].includes('`'))) {
                const fenceChar = fence[1][0];
                const fenceLen = fence[1].length;
                const info = fence[2].trim().split(/\s+/)[0] || 'text';
                const language = escapeHtml(info);
                const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
                const code = [];
                i++;
                while (i < lines.length && !closeRe.test(lines[i])) code.push(lines[i++]);
                if (i < lines.length) i++;
                out.push(`<pre><code class="language-${language}">${escapeHtml(code.join('\n'))}</code></pre>`);
                continue;
            }

            const singleLineMath = line.match(/^\s*(?:\$\$(.+)\$\$|\\\[(.+)\\\])\s*$/);
            if (singleLineMath) {
                out.push(`<div class="math-block">${escapeHtml((singleLineMath[1] || singleLineMath[2] || '').trim())}</div>`);
                i++;
                continue;
            }

            if (/^\s*(?:\$\$|\\\[)\s*$/.test(line)) {
                const isBracket = line.includes('\\[');
                const closeMathRe = isBracket ? /^\s*\\\]\s*$/ : /^\s*\$\$\s*$/;
                const math = [];
                i++;
                while (i < lines.length && !closeMathRe.test(lines[i])) math.push(lines[i++]);
                if (i < lines.length) i++;
                out.push(`<div class="math-block">${escapeHtml(math.join('\n'))}</div>`);
                continue;
            }

            if (i + 1 < lines.length && line.includes('|') && isTableSeparator(lines[i + 1])) {
                const headers = splitTableRow(line);
                i += 2;
                const rows = [];
                while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitTableRow(lines[i++]));
                out.push(`<div class="table-wrap"><table><thead><tr>${headers.map(h => `<th>${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${headers.map((_, idx) => `<td>${renderInlineMarkdown(row[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
                continue;
            }

            const heading = line.match(/^(#{1,6})\s+(.+)$/);
            if (heading) {
                const level = heading[1].length;
                out.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
                i++;
                continue;
            }

            if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
                out.push('<hr>');
                i++;
                continue;
            }

            if (/^>\s?/.test(line)) {
                const quote = [];
                while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ''));
                const inner = depth < 8
                    ? renderMarkdownToHtml(quote.join('\n'), depth + 1)
                    : `<p>${quote.map(renderInlineMarkdown).join('<br>')}</p>`;
                out.push(`<blockquote>${inner}</blockquote>`);
                continue;
            }

            if (/^\s*[-+*]\s+/.test(line)) {
                const items = [];
                while (i < lines.length && /^\s*[-+*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-+*]\s+/, ''));
                out.push(`<ul>${items.map(item => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ul>`);
                continue;
            }

            if (/^\s*\d+[.)]\s+/.test(line)) {
                const items = [];
                while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+[.)]\s+/, ''));
                out.push(`<ol>${items.map(item => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ol>`);
                continue;
            }

            const paragraph = [line];
            i++;
            while (i < lines.length && lines[i].trim()) {
                const next = lines[i];
                if (/^\s{0,3}(`{3,}|~{3,})/.test(next) || /^\s*(?:\$\$|\\\[)/.test(next) || /^(#{1,6})\s+/.test(next) || /^>\s?/.test(next) || /^\s*[-+*]\s+/.test(next) || /^\s*\d+[.)]\s+/.test(next) || /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(next)) break;
                if (i + 1 < lines.length && next.includes('|') && isTableSeparator(lines[i + 1])) break;
                paragraph.push(next);
                i++;
            }
            out.push(`<p>${paragraph.map(renderInlineMarkdown).join('<br>')}</p>`);
        }

        return out.join('\n');
    }

    function convertToMarkdown(convData) {
        const parsed = parseConversation(convData);
        const created = formatLocaleDate(parsed.createTime);
        const updated = formatLocaleDate(parsed.updateTime);
        let md = `# ${String(parsed.title || 'Untitled Conversation').replace(/\r?\n/g, ' ')}\n\n`;
        md += `**Conversation ID:** \`${String(parsed.conversationId || 'Unknown').replace(/`/g, '')}\`\n\n`;
        if (parsed.model) md += `**Model:** ${parsed.model}\n\n`;
        if (created) md += `**Created:** ${created}\n\n`;
        if (updated) md += `**Last Updated:** ${updated}\n\n`;
        md += '---\n\n';
        parsed.messages.forEach((message, index) => {
            const role = message.role === 'user' ? '👤 User' : message.role === 'tool' ? '🛠️ Tool' : '🤖 Assistant';
            const formattedTime = formatLocaleDate(message.createTime);
            const time = formattedTime ? ` (${formattedTime})` : '';
            md += `## ${role}${time}\n\n${closeUnclosedFence(message.content)}\n\n`;
            if (index < parsed.messages.length - 1) md += '---\n\n';
        });
        return md;
    }

    function convertToHTML(convData) {
        const parsed = parseConversation(convData);
        const created = formatLocaleDate(parsed.createTime);
        const metadata = [
            `ID: ${escapeHtml(parsed.conversationId || 'Unknown')}`,
            parsed.model ? `Model: ${escapeHtml(parsed.model)}` : '',
            created ? `Created: ${escapeHtml(created)}` : ''
        ].filter(Boolean).join(' · ');

        const messages = parsed.messages.map(message => {
            const safeRole = message.role === 'user' ? 'user' : message.role === 'tool' ? 'tool' : 'assistant';
            const roleLabel = safeRole === 'user' ? 'User' : safeRole === 'tool' ? 'Tool' : 'Assistant';
            const timestamp = formatLocaleDate(message.createTime);
            return `<article class="message ${safeRole}"><header><strong>${roleLabel}</strong>${timestamp ? `<time>${escapeHtml(timestamp)}</time>` : ''}</header><div class="message-content">${renderMarkdownToHtml(message.content)}</div></article>`;
        }).join('\n');

        return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(parsed.title)}</title>
<style>
:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;background:#f5f5f5;color:#202123;font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}.page{max-width:980px;margin:32px auto;background:#fff;border:1px solid #ddd;border-radius:12px;overflow:hidden;box-shadow:0 8px 30px rgba(0,0,0,.08)}.top{padding:28px 32px;border-bottom:1px solid #e5e5e5}.top h1{margin:0 0 8px;font-size:26px;line-height:1.25}.meta{color:#666;font-size:12px;word-break:break-all}.conversation{padding:26px}.message{padding:20px 22px;margin:0 0 18px;border:1px solid #e5e5e5;border-radius:10px;background:#fff}.message.user{background:#f7f7f8}.message header{display:flex;justify-content:space-between;gap:16px;align-items:center;padding-bottom:10px;margin-bottom:12px;border-bottom:1px solid #eee}.message time{font-size:12px;color:#777}.message-content h1,.message-content h2,.message-content h3,.message-content h4,.message-content h5,.message-content h6{margin:1.2em 0 .55em;line-height:1.3}.message-content h1{font-size:1.65em}.message-content h2{font-size:1.4em}.message-content h3{font-size:1.2em}.message-content p{margin:.7em 0}.message-content ul,.message-content ol{padding-left:1.6em}.message-content blockquote{margin:1em 0;padding:.2em 1em;border-left:4px solid #999;color:#555;background:#fafafa}.message-content pre{margin:1em 0;padding:14px 16px;border-radius:8px;overflow:auto;background:#1f1f1f;color:#f3f3f3;white-space:pre}.message-content code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#eee;padding:.15em .35em;border-radius:4px}.message-content pre code{background:transparent;padding:0}.table-wrap{overflow-x:auto;margin:1em 0}.message-content table{width:100%;border-collapse:collapse}.message-content th,.message-content td{border:1px solid #ccc;padding:7px 9px;text-align:left;vertical-align:top}.message-content th{background:#f3f3f3}.message-content img{max-width:100%;height:auto;border-radius:6px}.message-content a{color:#0969da;word-break:break-word}.math-inline,.math-block{font-family:"Times New Roman",serif;background:#f6f6f6;border-radius:4px}.math-inline{padding:.08em .3em}.math-block{padding:12px 14px;margin:1em 0;white-space:pre-wrap;overflow:auto}hr{border:0;border-top:1px solid #ddd;margin:1.5em 0}@media(max-width:700px){body{background:#fff}.page{margin:0;border:0;border-radius:0}.top,.conversation{padding:18px}.message{padding:16px}}@media(prefers-color-scheme:dark){body{background:#161616;color:#e8e8e8}.page,.message{background:#202020;border-color:#3a3a3a}.message.user{background:#292929}.top,.message header{border-color:#3a3a3a}.meta,.message time{color:#aaa}.message-content blockquote{background:#292929;color:#ccc}.message-content code{background:#333}.message-content th{background:#292929}.message-content th,.message-content td{border-color:#555}.math-inline,.math-block{background:#2c2c2c}.message-content a{color:#6ea8fe}}
</style>
</head>
<body><main class="page"><header class="top"><h1>${escapeHtml(parsed.title)}</h1><div class="meta">${metadata}</div></header><section class="conversation">${messages}</section></main></body></html>`;
    }

    function generateBaseStem(convData, fallbackId = '') {
        let rawTitle = convData && convData.title;
        if (!rawTitle || String(rawTitle).trim().toLowerCase() === 'new chat') {
            rawTitle = 'Untitled Conversation';
        }
        const title = sanitizeFilename(rawTitle, 'Untitled Conversation', 130);
        const id = sanitizeFilename((convData && (convData.conversation_id || convData.id)) || fallbackId || Math.random().toString(36).slice(2, 10), 'conv', 48);
        const stamp = formatFileStamp(convData && convData.create_time);
        return `${title}_${id}_${stamp}`;
    }

    function allocateUniqueStem(usedStems, folderKey, baseStem) {
        let candidate = baseStem;
        let counter = 2;
        while (usedStems.has(`${folderKey}/${candidate}`.toLowerCase()) || candidate.toLowerCase() === '_export-report') {
            candidate = `${baseStem}_${counter++}`;
        }
        usedStems.add(`${folderKey}/${candidate}`.toLowerCase());
        return candidate;
    }

    function normalizeProject(item) {
        const gizmo = item && (item.gizmo || item.project || item);
        const id = gizmo && (gizmo.id || gizmo.gizmo_id || gizmo.project_id);
        const title = gizmo && ((gizmo.display && gizmo.display.name) || gizmo.name || gizmo.title);
        return id ? { id: String(id), title: String(title || id) } : null;
    }

    function normalizeConversationMeta(item) {
        const value = item && (item.conversation || item);
        if (!value) return null;
        const id = value.id || value.conversation_id;
        if (!id) return null;
        const rawTime = value.update_time ?? value.updated_time ?? value.updated_at ?? value.update_at ?? value.create_time ?? 0;
        return {
            id: String(id),
            title: value.title || 'Untitled Conversation',
            updatedAt: toTimestampMs(rawTime) || 0
        };
    }

    async function getProjects(workspaceId) {
        const headers = buildHeaders(workspaceId);
        const projects = new Map();
        const seenCursors = new Set();
        let cursor = null;

        while (true) {
            const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
            const response = await fetchWithRetry(`/backend-api/gizmos/snorlax/sidebar${query}`, { headers });
            if (!response.ok) {
                if (!cursor && [403, 404].includes(response.status)) {
                    console.warn(`[ChatGPT Exporter] Projects endpoint unavailable (${response.status}), skipping projects.`);
                    break;
                }
                const error = new Error(`获取项目列表失败 (${response.status})`);
                error.status = response.status;
                throw error;
            }
            const data = await response.json();
            const items = data.items || data.gizmos || data.projects || [];
            for (const item of items) {
                const project = normalizeProject(item);
                if (project) projects.set(project.id, project);
            }
            const nextCursor = data.next_cursor ?? data.cursor ?? null;
            const hasMore = data.has_more ?? data.hasMore ?? Boolean(nextCursor);
            if (!hasMore || !nextCursor || seenCursors.has(String(nextCursor))) break;
            seenCursors.add(String(nextCursor));
            cursor = String(nextCursor);
        }
        return Array.from(projects.values());
    }

    async function collectRootConversations(headers, rootLimit, excludeIds = new Set()) {
        const map = new Map();
        const perBucketLimit = Number.isFinite(rootLimit) ? Math.max(1, rootLimit) : Infinity;

        for (const isArchived of [false, true]) {
            let offset = 0;
            let bucketCount = 0;
            const seenInBucket = new Set();
            while (true) {
                const remaining = Number.isFinite(perBucketLimit) ? Math.max(1, perBucketLimit - bucketCount) : PAGE_LIMIT;
                const pageLimit = Number.isFinite(perBucketLimit)
                    ? Math.min(PAGE_LIMIT, Math.max(remaining, Math.min(PAGE_LIMIT, excludeIds.size + remaining)))
                    : PAGE_LIMIT;
                const url = `/backend-api/conversations?offset=${offset}&limit=${pageLimit}&order=updated${isArchived ? '&is_archived=true' : ''}`;
                const data = await requestJson(url, { headers }, '列举项目外对话失败');
                const items = Array.isArray(data.items) ? data.items : [];
                if (!items.length) break;

                let newInPage = 0;
                for (const item of items) {
                    const meta = normalizeConversationMeta(item);
                    if (!meta) continue;
                    if (!seenInBucket.has(meta.id)) {
                        seenInBucket.add(meta.id);
                        newInPage++;
                    }
                    if (excludeIds.has(meta.id)) continue;
                    const existing = map.get(meta.id);
                    if (!existing) bucketCount++;
                    if (!existing || meta.updatedAt > existing.updatedAt) {
                        map.set(meta.id, { ...meta, source: 'root', isArchived });
                    }
                }

                offset += items.length;
                if (newInPage === 0) break;
                if (Number.isFinite(perBucketLimit) && bucketCount >= perBucketLimit) break;

                const effectiveLimit = Number.isFinite(data.limit) && data.limit > 0
                    ? Math.min(pageLimit, data.limit)
                    : pageLimit;
                const hasMore = typeof data.has_more === 'boolean'
                    ? data.has_more
                    : typeof data.hasMore === 'boolean'
                        ? data.hasMore
                        : Number.isFinite(data.total) && data.total > 0
                            ? offset < data.total
                            : items.length >= effectiveLimit;
                if (!hasMore) break;
            }
        }

        return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async function fetchProjectConversationPage(projectId, cursor, headers) {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        let response = await fetchWithRetry(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations${query}`, { headers });
        if (!cursor && !response.ok && [400, 422].includes(response.status)) {
            response = await fetchWithRetry(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations?cursor=0`, { headers });
        }
        if (!response.ok) {
            const error = new Error(`列举项目对话失败 (${response.status})`);
            error.status = response.status;
            throw error;
        }
        try {
            return await response.json();
        } catch (_) {
            throw new Error('列举项目对话失败：响应不是有效 JSON');
        }
    }

    async function collectProjectConversations(headers, workspaceId, scanFailures = []) {
        const map = new Map();
        let projects = [];
        try {
            projects = await getProjects(workspaceId);
        } catch (error) {
            console.warn('[ChatGPT Exporter] failed to list projects', error);
            scanFailures.push({
                id: 'projects-sidebar',
                title: 'Projects Sidebar',
                source: 'project',
                project: null,
                reason: error && error.message ? error.message : String(error)
            });
            return [];
        }

        for (const project of projects) {
            let cursor = null;
            const seenCursors = new Set();
            try {
                while (true) {
                    const data = await fetchProjectConversationPage(project.id, cursor, headers);
                    const items = data.items || data.conversations || [];
                    for (const item of items) {
                        const meta = normalizeConversationMeta(item);
                        if (!meta) continue;
                        map.set(meta.id, { ...meta, source: 'project', projectId: project.id, projectTitle: project.title });
                    }
                    const nextCursor = data.next_cursor ?? data.cursor ?? null;
                    const hasMore = data.has_more ?? data.hasMore ?? Boolean(nextCursor);
                    if (!hasMore || !nextCursor || seenCursors.has(String(nextCursor))) break;
                    seenCursors.add(String(nextCursor));
                    cursor = String(nextCursor);
                }
            } catch (error) {
                console.warn('[ChatGPT Exporter] failed to scan project', project.id, error);
                scanFailures.push({
                    id: project.id,
                    title: project.title,
                    source: 'project',
                    project: project.title,
                    reason: error && error.message ? error.message : String(error)
                });
            }
        }
        return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async function collectConversationsMeta(workspaceId, includeProjects, rootLimit) {
        const headers = buildHeaders(workspaceId);
        const scanFailures = [];
        const projectMeta = includeProjects ? await collectProjectConversations(headers, workspaceId, scanFailures) : [];
        const projectIds = new Set(projectMeta.map(item => item.id));
        const rootAll = await collectRootConversations(headers, rootLimit, projectIds);
        const rootMeta = Number.isFinite(rootLimit) ? rootAll.slice(0, rootLimit) : rootAll;

        return {
            rootMeta: rootMeta.filter(item => !projectIds.has(item.id)),
            projectMeta,
            scanFailures
        };
    }

    async function getConversation(id, workspaceId) {
        const headers = buildHeaders(workspaceId);
        return requestJson(`/backend-api/conversation/${encodeURIComponent(id)}`, { headers }, `获取对话 ${id} 失败`);
    }

    function detectAllWorkspaceIds() {
        const ids = new Set(capturedWorkspaceIds);
        try {
            const node = document.getElementById('__NEXT_DATA__');
            const data = node ? JSON.parse(node.textContent || '{}') : {};
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) Object.values(accounts).forEach(account => {
                const id = account?.account?.id || account?.id;
                if (id) ids.add(String(id));
            });
        } catch (_) {}
        return Array.from(ids);
    }

    function downloadFile(blob, filename) {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = 'noopener';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    function buildExportReport(version, total, exported, failures) {
        return {
            exporter: 'ChatGPT Universal Exporter Enhanced Beta',
            version,
            generatedAt: new Date().toISOString(),
            totalRequested: total,
            exported,
            failed: failures.length,
            failures
        };
    }

    async function startExportProcess(mode, workspaceId, formats, limit = Infinity, includeProjects = true) {
        const button = document.getElementById('gpt-rescue-btn');
        if (!button) return;
        const icon = button.querySelector('.btn-icon');
        const label = button.querySelector('.btn-label');
        const originalLabel = label ? label.textContent : 'Export';

        const setState = (kind, text, percent) => {
            button.classList.remove('ue-loading', 'ue-error', 'ue-done');
            if (icon) {
                icon.innerHTML = kind === 'loading' ? ICON_SPINNER : kind === 'done' ? ICON_CHECK : kind === 'error' ? ICON_ERROR : ICON_DOWNLOAD;
            }
            if (kind === 'loading') button.classList.add('ue-loading');
            if (kind === 'done') button.classList.add('ue-done');
            if (kind === 'error') button.classList.add('ue-error');
            if (label) label.textContent = text;
            button.style.setProperty('--prog', `${Math.max(0, Math.min(100, percent || 0))}%`);
        };

        button.disabled = true;
        try {
            if (typeof JSZip !== 'function') throw new Error('JSZip 库未能加载，请检查网络连接或广告/脚本拦截器设置后刷新页面重试。');
            if (!await ensureAccessToken()) return;
            adaptiveDelay = BASE_DELAY;
            nextRequestAt = 0;
            setState('loading', '扫描中…', 3);

            const { rootMeta, projectMeta, scanFailures } = await collectConversationsMeta(workspaceId, includeProjects, limit);
            const exportList = rootMeta.concat(projectMeta);
            if (!exportList.length && !scanFailures.length) throw new Error('未找到符合条件的会话。');
            if (!exportList.length && scanFailures.length) throw new Error(`未找到可导出的会话（${scanFailures[0].reason}）。`);

            const zip = new JSZip();
            const failures = [...scanFailures];
            const usedStems = new Set();
            let exported = 0;

            for (let index = 0; index < exportList.length; index++) {
                const meta = exportList[index];
                const percent = 5 + ((index + 1) / exportList.length) * 86;
                setState('loading', `${index + 1}/${exportList.length}`, percent);
                try {
                    const convData = await getConversation(meta.id, workspaceId);
                    if (!convData || !convData.mapping) throw new Error('对话数据缺少 mapping');
                    const folderName = meta.source === 'project' && meta.projectTitle
                        ? sanitizeFilename(meta.projectTitle, 'Project', 120)
                        : '';
                    const folder = folderName ? zip.folder(folderName) : zip;
                    const stem = allocateUniqueStem(usedStems, folderName, generateBaseStem(convData, meta.id));
                    if (formats.json) folder.file(`${stem}.json`, JSON.stringify(convData, null, 2));
                    if (formats.markdown) folder.file(`${stem}.md`, convertToMarkdown(convData));
                    if (formats.html) folder.file(`${stem}.html`, convertToHTML(convData));
                    exported++;
                } catch (error) {
                    console.warn('[ChatGPT Exporter] skipped conversation', meta.id, error);
                    failures.push({
                        id: meta.id,
                        title: meta.title || '',
                        source: meta.source,
                        project: meta.projectTitle || null,
                        reason: error && error.message ? error.message : String(error)
                    });
                }
            }

            if (exported === 0 && failures.length > 0) {
                throw new Error(`全部 ${exportList.length} 条会话均导出失败（首条原因：${failures[0].reason}）`);
            }

            const report = buildExportReport(VERSION, exportList.length, exported, failures);
            zip.file('_export-report.json', JSON.stringify(report, null, 2));
            zip.file('_export-report.txt', [
                `ChatGPT Exporter ${VERSION}`,
                `Requested: ${report.totalRequested}`,
                `Exported: ${report.exported}`,
                `Failed: ${report.failed}`,
                '',
                ...failures.map(item => `- ${item.id}${item.title ? ` | ${item.title}` : ''}: ${item.reason}`)
            ].join('\n'));

            setState('loading', '打包…', 94);
            const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
            const now = new Date();
            const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
            const rootSuffix = Number.isFinite(limit) ? `recentRoot_${rootMeta.length}` : 'full';
            const projectSuffix = includeProjects ? 'with_projects' : 'no_projects';
            const filename = mode === 'team'
                ? `chatgpt_team_backup_${sanitizeFilename(workspaceId || 'workspace', 'workspace', 64)}_${date}_${rootSuffix}_${projectSuffix}.zip`
                : `chatgpt_personal_backup_${date}_${rootSuffix}_${projectSuffix}.zip`;
            downloadFile(blob, filename);

            if (failures.length) {
                setState('done', `完成 ${exported}/${exportList.length}`, 100);
                alert(`导出完成：成功 ${exported} 条，失败 ${failures.length} 条。ZIP 内的 _export-report.txt / .json 记录了失败明细。`);
            } else {
                setState('done', '完成', 100);
                alert(`✅ 导出完成，共 ${exported} 条会话。`);
            }
        } catch (error) {
            console.error('[ChatGPT Exporter] export failed', error);
            setState('error', '错误', 0);
            alert(`导出失败：${error && error.message ? error.message : error}`);
        } finally {
            setTimeout(() => {
                button.disabled = false;
                setState('idle', originalLabel || 'Export', 0);
            }, 2800);
        }
    }

    function injectStyles() {
        if (document.getElementById('gpt-exporter-styles')) return;
        const style = document.createElement('style');
        style.id = 'gpt-exporter-styles';
        style.textContent = `
:root{--ue-primary:#10a37f;--ue-primary-dark:#0b745c;--ue-bg:#fff;--ue-text:#343541;--ue-muted:#6e6e80;--ue-border:#dedee5;--ue-overlay:rgba(20,20,22,.64)}
#gpt-rescue-btn{--prog:0%;position:fixed;right:24px;bottom:24px;z-index:99997;height:48px;min-width:68px;padding:0 16px;border:0;border-radius:24px;color:#fff;background:linear-gradient(to right,var(--ue-primary-dark) 0,var(--ue-primary-dark) var(--prog),var(--ue-primary) var(--prog),var(--ue-primary) 100%);box-shadow:0 5px 18px rgba(0,0,0,.2);display:flex;align-items:center;justify-content:center;gap:7px;font:600 14px system-ui,-apple-system,sans-serif;cursor:pointer}#gpt-rescue-btn:disabled{opacity:.82;cursor:default}#gpt-rescue-btn .btn-icon{display:flex}#gpt-rescue-btn svg{width:20px;height:20px;fill:currentColor}#gpt-rescue-btn.ue-loading svg{animation:ue-spin .9s linear infinite}
#export-dialog-overlay{position:fixed;inset:0;z-index:99998;background:var(--ue-overlay);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:18px}.ue-dialog{width:440px;max-width:100%;max-height:92vh;overflow:auto;background:var(--ue-bg);color:var(--ue-text);border-radius:12px;padding:22px;box-shadow:0 18px 50px rgba(0,0,0,.28);font-family:system-ui,-apple-system,sans-serif}.ue-header{display:flex;align-items:center;justify-content:space-between;padding-bottom:12px;margin-bottom:16px;border-bottom:1px solid var(--ue-border)}.ue-header h2{font-size:18px;margin:0}.ue-close{border:0;background:transparent;font-size:21px;color:inherit;cursor:pointer}.ue-tabs{display:flex;background:#f0f0f2;padding:4px;border-radius:8px;margin-bottom:16px}.ue-tab{flex:1;text-align:center;padding:8px;border-radius:6px;cursor:pointer;color:var(--ue-muted);font-size:14px}.ue-tab.active{background:#fff;color:var(--ue-text);font-weight:600;box-shadow:0 1px 4px rgba(0,0,0,.08)}.ue-label{font-size:13px;color:var(--ue-muted);margin:12px 0 6px}.ue-range{display:flex;gap:15px;align-items:center;padding:10px;background:#f8f8f9;border:1px solid var(--ue-border);border-radius:8px}.ue-range label,.ue-check{font-size:13px;display:flex;align-items:center;gap:6px}.ue-range input[type=number]{width:70px;padding:5px 7px;border:1px solid #cfcfd5;border-radius:5px}.ue-hint{margin-top:6px;color:var(--ue-muted);font-size:12px;line-height:1.45}.ue-check{margin:11px 0}.ue-formats{display:grid;grid-template-columns:repeat(3,1fr);gap:9px}.ue-format{padding:10px;border:1px solid var(--ue-border);border-radius:8px;text-align:center;cursor:pointer;font-size:13px}.ue-format.active{border-color:var(--ue-primary);background:rgba(16,163,127,.06);color:var(--ue-primary);font-weight:600}.ue-format input{display:none}.ue-team{display:none;margin-top:12px}.ue-team.show{display:block}.ue-input{width:100%;padding:9px 10px;border:1px solid var(--ue-border);border-radius:7px;font-size:13px}.ue-footer{display:flex;justify-content:flex-end;gap:10px;margin-top:20px}.ue-btn{border:0;border-radius:7px;padding:9px 16px;font-size:13px;cursor:pointer}.ue-btn.cancel{background:#f0f0f2;color:var(--ue-text)}.ue-btn.primary{background:var(--ue-primary);color:#fff}@keyframes ue-spin{to{transform:rotate(360deg)}}
@media(prefers-color-scheme:dark){:root{--ue-bg:#242424;--ue-text:#eee;--ue-muted:#aaa;--ue-border:#444}.ue-tabs,.ue-range,.ue-btn.cancel{background:#303030}.ue-tab.active{background:#3a3a3a}.ue-input{background:#202020;color:#eee;border-color:#555}}
`;
        (document.head || document.documentElement).appendChild(style);
    }

    function showExportDialog() {
        if (document.getElementById('export-dialog-overlay')) return;
        injectStyles();
        const ids = detectAllWorkspaceIds();
        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        overlay.innerHTML = `<div class="ue-dialog"><div class="ue-header"><h2>导出对话记录 <small style="font-size:11px;color:var(--ue-muted)">${VERSION}</small></h2><button class="ue-close">✕</button></div><div class="ue-tabs"><div class="ue-tab active" data-mode="personal">👤 个人空间</div><div class="ue-tab" data-mode="team">🏢 团队空间</div></div><div class="ue-label">导出范围</div><div class="ue-range"><label><input type="radio" name="ue-range" value="all" checked> 全部</label><label><input type="radio" name="ue-range" value="recent"> 最近 <input id="ue-range-count" type="number" value="20" min="1" max="9999" disabled> 条</label></div><div class="ue-hint">“最近 N 条”只限制根目录；项目会话在勾选后仍按项目完整导出。</div><label class="ue-check"><input type="checkbox" id="ue-projects" checked> 导出 Projects / Gizmos 会话</label><div class="ue-label">导出格式</div><div class="ue-formats"><label class="ue-format active">JSON<input id="fmt-json" type="checkbox" checked></label><label class="ue-format active">Markdown<input id="fmt-md" type="checkbox" checked></label><label class="ue-format active">HTML<input id="fmt-html" type="checkbox" checked></label></div><div id="ue-team" class="ue-team"><input id="ue-team-id" class="ue-input" placeholder="Workspace ID (ws-...)"><div class="ue-hint">自动检测：${escapeHtml(ids.length ? ids.join(', ') : '暂未检测到')}</div></div><div class="ue-hint">大批量导出会自动降速，并在 429/服务器错误时退避重试。单条失败不会中断整个 ZIP。</div><div class="ue-footer"><button class="ue-btn cancel" id="ue-cancel">取消</button><button class="ue-btn primary" id="ue-start">开始导出</button></div></div>`;
        document.body.appendChild(overlay);

        const close = () => overlay.remove();
        overlay.querySelector('.ue-close').onclick = close;
        overlay.querySelector('#ue-cancel').onclick = close;
        overlay.onclick = event => { if (event.target === overlay) close(); };

        const count = overlay.querySelector('#ue-range-count');
        overlay.querySelectorAll('input[name="ue-range"]').forEach(radio => {
            radio.onchange = () => { count.disabled = radio.value !== 'recent' || !radio.checked; };
        });

        overlay.querySelectorAll('.ue-format').forEach(label => {
            label.onclick = event => {
                if (event.target.tagName === 'INPUT') return;
                const checkbox = label.querySelector('input');
                checkbox.checked = !checkbox.checked;
                label.classList.toggle('active', checkbox.checked);
                event.preventDefault();
            };
            label.querySelector('input').onchange = event => label.classList.toggle('active', event.target.checked);
        });

        const tabs = overlay.querySelectorAll('.ue-tab');
        const teamArea = overlay.querySelector('#ue-team');
        const teamInput = overlay.querySelector('#ue-team-id');
        let mode = 'personal';
        tabs.forEach(tab => tab.onclick = () => {
            tabs.forEach(item => item.classList.remove('active'));
            tab.classList.add('active');
            mode = tab.dataset.mode;
            teamArea.classList.toggle('show', mode === 'team');
            if (mode === 'team' && ids.length && !teamInput.value) teamInput.value = ids[0];
        });

        overlay.querySelector('#ue-start').onclick = async () => {
            const formats = {
                json: overlay.querySelector('#fmt-json').checked,
                markdown: overlay.querySelector('#fmt-md').checked,
                html: overlay.querySelector('#fmt-html').checked
            };
            if (!Object.values(formats).some(Boolean)) return alert('请至少选择一种导出格式。');

            let workspaceId = null;
            if (mode === 'team') {
                workspaceId = teamInput.value.trim();
                if (!workspaceId) return alert('请输入 Workspace ID。');
            }

            const range = overlay.querySelector('input[name="ue-range"]:checked').value;
            let limit = Infinity;
            if (range === 'recent') {
                limit = parseInt(count.value, 10);
                if (!Number.isFinite(limit) || limit <= 0) return alert('请输入有效的最近条数。');
            }
            const includeProjects = overlay.querySelector('#ue-projects').checked;
            close();
            await startExportProcess(mode, workspaceId, formats, limit, includeProjects);
        };
    }

    function ensureButton() {
        if (!document.body || document.getElementById('gpt-rescue-btn')) return;
        injectStyles();
        const button = document.createElement('button');
        button.id = 'gpt-rescue-btn';
        button.type = 'button';
        button.title = `ChatGPT Exporter Beta ${VERSION}`;
        button.innerHTML = `<span class="btn-icon">${ICON_DOWNLOAD}</span><span class="btn-label">Export</span>`;
        button.onclick = showExportDialog;
        document.body.appendChild(button);
    }

    let ensureScheduled = false;
    function scheduleEnsureButton() {
        if (ensureScheduled) return;
        ensureScheduled = true;
        requestAnimationFrame(() => {
            ensureScheduled = false;
            ensureButton();
        });
    }

    let observedBody = null;
    const bodyObserver = new MutationObserver(() => {
        if (!document.getElementById('gpt-rescue-btn')) scheduleEnsureButton();
    });
    const rootObserver = new MutationObserver(() => {
        if (document.body && document.body !== observedBody) {
            observedBody = document.body;
            bodyObserver.disconnect();
            bodyObserver.observe(document.body, { childList: true });
        }
        if (!document.getElementById('gpt-rescue-btn')) scheduleEnsureButton();
    });

    if (document.documentElement) {
        rootObserver.observe(document.documentElement, { childList: true });
    }
    if (document.body) {
        observedBody = document.body;
        bodyObserver.observe(document.body, { childList: true });
        ensureButton();
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            if (document.body && document.body !== observedBody) {
                observedBody = document.body;
                bodyObserver.observe(document.body, { childList: true });
            }
            ensureButton();
        }, { once: true });
    }
})();
