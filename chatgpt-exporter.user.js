// ==UserScript==
// @name         ChatGPT Universal Exporter Enhanced (Fixed)
// @version      8.3.2
// @description  Robust ZIP exporter with JSON/Markdown/HTML, safer intercept, full-thread export, and retries.
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @homepageURL  https://github.com/zjt666666zjt/ChatGPT_Exporter
// @supportURL   https://github.com/zjt666666zjt/ChatGPT_Exporter/issues
// @downloadURL  https://raw.githubusercontent.com/zjt666666zjt/ChatGPT_Exporter/main/chatgpt-exporter.user.js
// @updateURL    https://raw.githubusercontent.com/zjt666666zjt/ChatGPT_Exporter/main/chatgpt-exporter.user.js
// @grant        none
// @noframes
// @license      MIT
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    if (window.top !== window.self) return;

    // --- 配置与全局变量 Config & globals ---
    const VERSION = '8.3.2';
    const BASE_DELAY = 600;
    const JITTER = 400;
    const PAGE_LIMIT = 100;
    const REQUEST_TIMEOUT_MS = 30000;
    const MAX_RETRY_DELAY = 60000;
    const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
    const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

    let accessToken = null;
    const capturedWorkspaceIds = new Set();
    let stopNetworkIntercept = () => {};
    let interceptStopped = false;

    // 导出格式配置 Export formats
    const exportFormats = { json: true, markdown: true, html: true };

    // 安全恢复拦截，防止长期劫持 fetch 影响正常聊天或其他脚本
    function maybeStopIntercept() {
        if (interceptStopped) return;
        interceptStopped = true;
        try { stopNetworkIntercept(); } catch (_) {}
    }

    // --- 网络拦截与信息捕获 Network intercept (minimal & safe) ---
    (function interceptNetwork() {
        const rawFetch = window.fetch;
        const rawOpen = XMLHttpRequest.prototype.open;
        const rawSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

        function isSameOriginResource(res) {
            try {
                const isReq = typeof Request !== 'undefined' && res instanceof Request;
                const rawUrl = isReq ? res.url : (res instanceof URL ? res.href : String(res || ''));
                const url = new URL(rawUrl, location.href);
                return url.origin === location.origin;
            } catch (_) {
                return false;
            }
        }

        function getHeaderValueFromAny(hLike, name) {
            if (!hLike) return null;
            const needle = name.toLowerCase();
            try {
                if (typeof Headers !== 'undefined' && hLike instanceof Headers) {
                    return hLike.get(name) || hLike.get(needle);
                }
                if (Array.isArray(hLike)) {
                    const found = hLike.find(p => Array.isArray(p) && String(p[0]).toLowerCase() === needle);
                    return found ? found[1] : null;
                }
                if (typeof hLike === 'object') {
                    const key = Object.keys(hLike).find(k => k.toLowerCase() === needle);
                    return key ? hLike[key] : null;
                }
                if (typeof hLike === 'string' && needle === 'authorization') return hLike;
            } catch (_) {}
            return null;
        }

        if (typeof rawFetch === 'function') {
            const wrappedFetch = function (resource, options) {
                if (!interceptStopped) {
                    try {
                        if (isSameOriginResource(resource)) {
                            const headerCandidates = [];
                            if (resource && typeof Request !== 'undefined' && resource instanceof Request) {
                                headerCandidates.push(resource.headers);
                            }
                            if (options && options.headers) {
                                headerCandidates.push(options.headers);
                            }
                            for (const hc of headerCandidates) {
                                tryCaptureToken(getHeaderValueFromAny(hc, 'Authorization'));
                                const wid = getHeaderValueFromAny(hc, 'ChatGPT-Account-Id');
                                if (wid && !capturedWorkspaceIds.has(String(wid))) {
                                    capturedWorkspaceIds.add(String(wid));
                                }
                            }
                        }
                    } catch (_) {}
                }
                return rawFetch.apply(this, arguments);
            };
            window.fetch = wrappedFetch;

            const wrappedOpen = function (method, url) {
                if (!interceptStopped) {
                    try {
                        this.__gptExporterSameOrigin = isSameOriginResource(url);
                    } catch (_) {
                        this.__gptExporterSameOrigin = false;
                    }
                }
                return rawOpen.apply(this, arguments);
            };

            const wrappedSetHeader = function (name, value) {
                if (!interceptStopped && this.__gptExporterSameOrigin) {
                    try {
                        const lower = String(name || '').toLowerCase();
                        if (lower === 'authorization') {
                            tryCaptureToken(value);
                        } else if (lower === 'chatgpt-account-id' && value && !capturedWorkspaceIds.has(String(value))) {
                            capturedWorkspaceIds.add(String(value));
                        }
                    } catch (_) {}
                }
                return rawSetRequestHeader.apply(this, arguments);
            };

            XMLHttpRequest.prototype.open = wrappedOpen;
            XMLHttpRequest.prototype.setRequestHeader = wrappedSetHeader;

            stopNetworkIntercept = () => {
                if (window.fetch === wrappedFetch) window.fetch = rawFetch;
                if (XMLHttpRequest.prototype.open === wrappedOpen) XMLHttpRequest.prototype.open = rawOpen;
                if (XMLHttpRequest.prototype.setRequestHeader === wrappedSetHeader) {
                    XMLHttpRequest.prototype.setRequestHeader = rawSetRequestHeader;
                }
            };
        }
    })();

    function tryCaptureToken(headerLike) {
        let h = null;
        try {
            if (!headerLike) { h = null; }
            else if (typeof headerLike === 'string') { h = headerLike; }
            else if (typeof Headers !== 'undefined' && headerLike instanceof Headers) {
                h = headerLike.get('Authorization') || headerLike.get('authorization');
            } else if (Array.isArray(headerLike)) {
                const found = headerLike.find(e => Array.isArray(e) && String(e[0]).toLowerCase() === 'authorization');
                h = found ? found[1] : null;
            } else if (typeof headerLike === 'object') {
                h = headerLike.Authorization || headerLike.authorization || null;
            }
        } catch (_) {}
        if (h && /^Bearer\s+(.+)/i.test(String(h))) {
            const token = String(h).replace(/^Bearer\s+/i, '').trim();
            if (token && token.toLowerCase() !== 'dummy') {
                accessToken = token;
                maybeStopIntercept();
            }
        }
    }

    // --- 辅助函数 Helpers ---
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const jitter = () => BASE_DELAY + Math.random() * JITTER;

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
        const ts = ms != null ? new Date(ms) : new Date();
        return `${ts.getFullYear()}${String(ts.getMonth() + 1).padStart(2, '0')}${String(ts.getDate()).padStart(2, '0')}_${String(ts.getHours()).padStart(2, '0')}${String(ts.getMinutes()).padStart(2, '0')}${String(ts.getSeconds()).padStart(2, '0')}`;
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
            const res = await fetchWithTimeout('/api/auth/session?unstable_client=true', {}, 15000);
            if (res.ok) {
                const session = await res.json();
                if (session && typeof session.accessToken === 'string' && session.accessToken.trim()) {
                    accessToken = session.accessToken.trim();
                    maybeStopIntercept();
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
        alert('无法获取 Access Token。请刷新页面或打开任意一个对话后再试。');
        return null;
    }

    function getOaiDeviceId() {
        const match = document.cookie.match(/(?:^|;\s*)oai-did=([^;]+)/);
        if (!match) return null;
        try { return decodeURIComponent(match[1]); } catch (_) { return match[1]; }
    }

    function getRetryAfterMs(response) {
        const raw = response && response.headers ? response.headers.get('Retry-After') : null;
        if (!raw) return 0;
        const seconds = Number(raw);
        if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
        const absolute = Date.parse(raw);
        return Number.isFinite(absolute) ? Math.max(0, absolute - Date.now()) : 0;
    }

    async function fetchWithRetry(input, init = {}, retries = 4) {
        let attempt = 0;
        let retriedAuth = false;
        let currentInit = init;
        while (true) {
            try {
                const res = await fetchWithTimeout(input, currentInit);
                if (res.ok) return res;

                if (res.status === 401 && !retriedAuth && currentInit && currentInit.headers) {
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

                const retryable = [408, 425, 429, 500, 502, 503, 504].includes(res.status);
                if (attempt < retries && retryable) {
                    const serverDelay = getRetryAfterMs(res);
                    const backoff = Math.min(MAX_RETRY_DELAY, BASE_DELAY * Math.pow(2, attempt + 1));
                    await sleep(Math.min(MAX_RETRY_DELAY, Math.max(serverDelay, backoff) + Math.random() * JITTER));
                    attempt++;
                    continue;
                }
                return res;
            } catch (err) {
                if (attempt < retries) {
                    const backoff = Math.min(MAX_RETRY_DELAY, BASE_DELAY * Math.pow(2, attempt + 1));
                    await sleep(backoff + Math.random() * JITTER);
                    attempt++;
                    continue;
                }
                throw err;
            }
        }
    }

    function buildHeaders(workspaceId) {
        const headers = { Authorization: `Bearer ${accessToken}` };
        const did = getOaiDeviceId();
        if (did) headers['oai-device-id'] = did;
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
        return headers;
    }

    function generateBaseStem(convData, fallbackId = '') {
        let baseName = convData && convData.title;
        if (!baseName || String(baseName).trim().toLowerCase() === 'new chat') {
            baseName = 'Untitled Conversation';
        }
        const rawId = (convData && (convData.conversation_id || convData.id)) || fallbackId || Math.random().toString(36).slice(2, 10);
        const idPart = sanitizeFilename(rawId, 'conv', 48);
        const tsPart = formatFileStamp(convData && convData.create_time);
        return `${sanitizeFilename(baseName, 'Untitled Conversation', 130)}_${idPart}_${tsPart}`;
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

    function downloadFile(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    // --- Conversation parsing (thread-aware & multimodal-safe) ---
    function wrapCodeFence(code, lang = '') {
        const text = String(code == null ? '' : code);
        let maxTicks = 0;
        const matches = text.match(/`+/g);
        if (matches) {
            for (const m of matches) {
                if (m.length > maxTicks) maxTicks = m.length;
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
        const msgs = [];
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
            msgs.push({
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
            messages: msgs
        };
    }

    // --- Markdown 转换函数 Markdown converter ---
    function convertToMarkdown(convData) {
        const parsed = parseConversation(convData);
        const created = formatLocaleDate(parsed.createTime);
        const updated = formatLocaleDate(parsed.updateTime);
        let md = '';
        md += `# ${String(parsed.title || 'Untitled Conversation').replace(/\r?\n/g, ' ')}\n\n`;
        md += `**Conversation ID:** \`${String(parsed.conversationId || 'Unknown').replace(/`/g, '')}\`\n\n`;
        if (parsed.model) md += `**Model:** ${parsed.model}\n\n`;
        if (created) md += `**Created:** ${created}\n\n`;
        if (updated) md += `**Last Updated:** ${updated}\n\n`;
        md += `---\n\n`;
        parsed.messages.forEach((msg, index) => {
            const roleLabel = msg.role === 'user' ? '👤 User' : msg.role === 'tool' ? '🛠️ Tool' : '🤖 Assistant';
            const formattedTime = formatLocaleDate(msg.createTime);
            const timestamp = formattedTime ? ` (${formattedTime})` : '';
            md += `## ${roleLabel}${timestamp}\n\n`;
            md += `${closeUnclosedFence(msg.content)}\n\n`;
            if (index < parsed.messages.length - 1) md += `---\n\n`;
        });
        return md;
    }

    // --- HTML 转换函数 HTML converter (XSS-hardened & code-block safe) ---
    function applyInlineEmphasis(escapedText) {
        let text = escapedText;
        text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        text = text.replace(/(^|[^\w])__([^_\n]+)__(?![\w])/g, '$1<strong>$2</strong>');
        text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
        text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
        text = text.replace(/(^|[^\w])_([^_\n]+)_(?![\w])/g, '$1<em>$2</em>');
        return text;
    }

    function renderInlineContent(input) {
        let text = String(input == null ? '' : input).replace(/\x00/g, '');
        const tokens = [];
        const token = (html, altText = '') => {
            const id = tokens.length;
            tokens.push({ html, altText });
            return `\x00INLINE_TOKEN_${id}\x00`;
        };
        const resolveHtml = str => str.replace(/\x00INLINE_TOKEN_(\d+)\x00/g, (_, idx) => tokens[Number(idx)]?.html || '');
        const resolveAlt = str => str.replace(/\x00INLINE_TOKEN_(\d+)\x00/g, (_, idx) => tokens[Number(idx)]?.altText || '');

        text = text.replace(/(`+)([^\n]*?)\1/g, (_, _ticks, code) => {
            const esc = escapeHtml(code);
            return token(`<code>${esc}</code>`, esc);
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

    function renderContent(content) {
        const lines = String(content == null ? '' : content).replace(/\x00/g, '').replace(/\r\n?/g, '\n').split('\n');
        const out = [];
        let i = 0;

        while (i < lines.length) {
            const line = lines[i];
            const fence = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
            if (fence && (fence[1][0] !== '`' || !fence[2].includes('`'))) {
                const fenceChar = fence[1][0];
                const fenceLen = fence[1].length;
                const info = fence[2].trim().split(/\s+/)[0] || 'text';
                const lang = escapeHtml(info);
                const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
                const codeLines = [];
                i++;
                while (i < lines.length && !closeRe.test(lines[i])) {
                    codeLines.push(lines[i++]);
                }
                if (i < lines.length) i++;
                out.push(`<pre><code class="language-${lang}">${escapeHtml(codeLines.join('\n'))}</code></pre>`);
                continue;
            }
            out.push(renderInlineContent(line));
            i++;
        }

        let html = '';
        for (let idx = 0; idx < out.length; idx++) {
            html += out[idx];
            if (idx < out.length - 1 && !out[idx].startsWith('<pre>') && !out[idx + 1].startsWith('<pre>')) {
                html += '<br>';
            }
        }
        return html;
    }

    function convertToHTML(convData) {
        const parsed = parseConversation(convData);
        const created = formatLocaleDate(parsed.createTime);
        const updated = formatLocaleDate(parsed.updateTime);

        let html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(parsed.title)}</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            line-height: 1.6; color: #333; background: #f5f5f5; padding: 20px;
        }
        .container { max-width: 900px; margin: 0 auto; background: #fff; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); overflow: hidden; }
        .header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: #fff; padding: 30px; }
        .header h1 { font-size: 28px; margin-bottom: 15px; }
        .metadata { font-size: 14px; opacity: 0.95; }
        .metadata-item { margin: 5px 0; }
        .conversation { padding: 20px; }
        .message { margin-bottom: 25px; padding: 20px; border-radius: 8px; position: relative; }
        .message.user { background: #e3f2fd; border-left: 4px solid #2196f3; }
        .message.assistant { background: #f3e5f5; border-left: 4px solid #9c27b0; }
        .message.tool { background: #f1f5f9; border-left: 4px solid #64748b; }
        .message-header { display: flex; align-items: center; margin-bottom: 12px; font-weight: 600; font-size: 16px; }
        .message.user .message-header { color: #1976d2; }
        .message.assistant .message-header { color: #7b1fa2; }
        .message.tool .message-header { color: #475569; }
        .role-icon { font-size: 20px; margin-right: 8px; }
        .timestamp { font-size: 12px; color: #666; margin-left: auto; font-weight: normal; }
        .message-content { font-size: 15px; line-height: 1.7; word-break: break-word; }
        .message-content img { max-width: 100%; height: auto; border-radius: 6px; margin: 6px 0; }
        pre { background: #2d2d2d; color: #f8f8f2; padding: 15px; border-radius: 6px; overflow-x: auto; margin: 10px 0; }
        code { font-family: "Consolas", "Monaco", "Courier New", monospace; font-size: 14px; }
        .message-content code { background: rgba(0,0,0,0.05); padding: 2px 6px; border-radius: 3px; font-size: 13px; }
        pre code { background: transparent; padding: 0; font-size: 14px; }
        a { color: #1976d2; text-decoration: none; }
        a:hover { text-decoration: underline; }
        .footer { text-align: center; padding: 20px; color: #999; font-size: 13px; border-top: 1px solid #eee; }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${escapeHtml(parsed.title)}</h1>
            <div class="metadata">
                <div class="metadata-item"><strong>Conversation ID:</strong> ${escapeHtml(parsed.conversationId || 'Unknown')}</div>
                ${parsed.model ? `<div class="metadata-item"><strong>Model:</strong> ${escapeHtml(parsed.model)}</div>` : ''}
                ${created ? `<div class="metadata-item"><strong>Created:</strong> ${escapeHtml(created)}</div>` : ''}
                ${updated ? `<div class="metadata-item"><strong>Last Updated:</strong> ${escapeHtml(updated)}</div>` : ''}
            </div>
        </div>
        <div class="conversation">`;

        parsed.messages.forEach((msg) => {
            const roleClass = msg.role === 'user' ? 'user' : msg.role === 'tool' ? 'tool' : 'assistant';
            const roleIcon = roleClass === 'user' ? '👤' : roleClass === 'tool' ? '🛠️' : '🤖';
            const roleLabel = roleClass === 'user' ? 'User' : roleClass === 'tool' ? 'Tool' : 'Assistant';
            const timestamp = formatLocaleDate(msg.createTime);
            html += `
            <div class="message ${roleClass}">
                <div class="message-header">
                    <span class="role-icon">${roleIcon}</span>
                    <span>${roleLabel}</span>
                    ${timestamp ? `<span class="timestamp">${escapeHtml(timestamp)}</span>` : ''}
                </div>
                <div class="message-content">
                    ${renderContent(msg.content)}
                </div>
            </div>`;
        });

        html += `
        </div>
        <div class="footer">Exported by ChatGPT Universal Exporter Enhanced v${VERSION}</div>
    </div>
</body>
</html>`;
        return html;
    }

    // --- 导出流程 Export process ---
    async function startExportProcess(mode, workspaceId, formats, selectedConversations = []) {
        const btn = document.getElementById('gpt-rescue-btn');
        if (!btn) return;
        btn.disabled = true;
        if (typeof JSZip !== 'function') {
            alert('JSZip 库未能加载，请检查网络连接或浏览器扩展拦截设置后刷新重试。');
            btn.disabled = false;
            btn.textContent = 'Export Conversations';
            return;
        }
        if (!await ensureAccessToken()) {
            btn.disabled = false;
            btn.textContent = 'Export Conversations';
            return;
        }
        try {
            const zip = new JSZip();
            if (!selectedConversations.length) throw new Error('没有需要导出的对话。');
            const rootConvs = selectedConversations.filter(c => !c.projectId);
            const projectMap = {};
            selectedConversations.filter(c => c.projectId).forEach(c => {
                if (!projectMap[c.projectId]) projectMap[c.projectId] = { title: c.projectTitle || c.projectId, items: [] };
                projectMap[c.projectId].items.push(c);
            });

            const usedStems = new Set();
            const failures = [];
            let exported = 0;

            btn.textContent = '📂 导出项目外对话…';
            for (let i = 0; i < rootConvs.length; i++) {
                const conv = rootConvs[i];
                btn.textContent = `📥 根目录 (${i + 1}/${rootConvs.length})`;
                try {
                    const convData = await getConversation(conv.id, workspaceId);
                    if (!convData || !convData.mapping) throw new Error('对话数据缺少 mapping');
                    const stem = allocateUniqueStem(usedStems, '', generateBaseStem(convData, conv.id));
                    if (formats.json) zip.file(`${stem}.json`, JSON.stringify(convData, null, 2));
                    if (formats.markdown) zip.file(`${stem}.md`, convertToMarkdown(convData));
                    if (formats.html) zip.file(`${stem}.html`, convertToHTML(convData));
                    exported++;
                } catch (err) {
                    console.warn('[ChatGPT Exporter] 跳过失败对话:', conv.id, err);
                    failures.push({
                        id: conv.id,
                        title: conv.title || '',
                        project: null,
                        reason: err && err.message ? err.message : String(err)
                    });
                }
                await sleep(jitter());
            }

            const projectEntries = Object.entries(projectMap);
            for (const [projectId, detail] of projectEntries) {
                const folderName = sanitizeFilename(detail.title || projectId, 'Project', 120);
                const projectFolder = zip.folder(folderName);
                btn.textContent = `📂 项目: ${folderName}`;
                const list = detail.items;
                for (let i = 0; i < list.length; i++) {
                    const conv = list[i];
                    btn.textContent = `📥 ${folderName.substring(0, 10)}... (${i + 1}/${list.length})`;
                    try {
                        const convData = await getConversation(conv.id, workspaceId);
                        if (!convData || !convData.mapping) throw new Error('对话数据缺少 mapping');
                        const stem = allocateUniqueStem(usedStems, folderName, generateBaseStem(convData, conv.id));
                        if (formats.json) projectFolder.file(`${stem}.json`, JSON.stringify(convData, null, 2));
                        if (formats.markdown) projectFolder.file(`${stem}.md`, convertToMarkdown(convData));
                        if (formats.html) projectFolder.file(`${stem}.html`, convertToHTML(convData));
                        exported++;
                    } catch (err) {
                        console.warn('[ChatGPT Exporter] 跳过失败项目对话:', conv.id, err);
                        failures.push({
                            id: conv.id,
                            title: conv.title || '',
                            project: detail.title || projectId,
                            reason: err && err.message ? err.message : String(err)
                        });
                    }
                    await sleep(jitter());
                }
            }

            if (exported === 0 && failures.length > 0) {
                throw new Error(`所选 ${selectedConversations.length} 条对话全部获取失败（首条原因：${failures[0].reason}）`);
            }

            if (failures.length > 0) {
                const report = {
                    exporter: 'ChatGPT Universal Exporter Enhanced (Fixed)',
                    version: VERSION,
                    generatedAt: new Date().toISOString(),
                    totalRequested: selectedConversations.length,
                    exported,
                    failed: failures.length,
                    failures
                };
                zip.file('_export-report.json', JSON.stringify(report, null, 2));
                zip.file('_export-report.txt', [
                    `ChatGPT Universal Exporter Enhanced v${VERSION}`,
                    `Requested: ${report.totalRequested}`,
                    `Exported: ${report.exported}`,
                    `Failed: ${report.failed}`,
                    '',
                    ...failures.map(item => `- ${item.id}${item.title ? ` | ${item.title}` : ''}: ${item.reason}`)
                ].join('\n'));
            }

            btn.textContent = '📦 生成 ZIP 文件…';
            const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
            const now = new Date();
            const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
            const filename = mode === 'team'
                ? `chatgpt_team_backup_${sanitizeFilename(workspaceId || 'workspace', 'workspace', 64)}_${date}.zip`
                : `chatgpt_personal_backup_${date}.zip`;
            downloadFile(blob, filename);
            if (failures.length > 0) {
                alert(`导出完成：成功 ${exported} 条，失败 ${failures.length} 条（详见 ZIP 内 _export-report.txt）。`);
            } else {
                alert(`✅ 导出完成！共导出 ${exported} 条对话。`);
            }
            btn.textContent = '✅ 完成';
        } catch (e) {
            console.error('导出过程中发生严重错误', e);
            alert(`导出失败: ${e.message}。详情请查看控制台（F12 -> Console）。`);
            btn.textContent = '⚠️ Error';
        } finally {
            setTimeout(() => { btn.disabled = false; btn.textContent = 'Export Conversations'; }, 3000);
        }
    }

    // --- API 调用函数 API helpers ---
    function normalizeProject(item) {
        const gizmo = item && (item.gizmo || item.project || item);
        const id = gizmo && (gizmo.id || gizmo.gizmo_id || gizmo.project_id);
        const title = gizmo && ((gizmo.display && gizmo.display.name) || gizmo.name || gizmo.title);
        return id ? { id: String(id), title: String(title || id) } : null;
    }

    async function getProjects(workspaceId) {
        const headers = buildHeaders(workspaceId);
        const projects = new Map();
        const seenCursors = new Set();
        let cursor = null;

        try {
            while (true) {
                const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
                const r = await fetchWithRetry(`/backend-api/gizmos/snorlax/sidebar${query}`, { headers });
                if (!r.ok) {
                    if (!cursor) console.warn(`获取项目(Gizmo)列表失败 (${r.status})`);
                    break;
                }
                const data = await r.json();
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
        } catch (err) {
            console.warn('获取项目(Gizmo)列表异常:', err);
        }
        return Array.from(projects.values());
    }

    async function fetchProjectConversationsPage(projectId, cursor, headers) {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        let r = await fetchWithRetry(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations${query}`, { headers });
        if (!cursor && !r.ok && [400, 422].includes(r.status)) {
            r = await fetchWithRetry(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations?cursor=0`, { headers });
        }
        return r;
    }

    async function listConversationMetas(mode, workspaceId, progressCb = () => {}) {
        if (!await ensureAccessToken()) throw new Error('无法获取 Access Token，无法列出对话。');
        const headers = buildHeaders(workspaceId);
        const all = [];
        const seen = new Set();
        const pushItem = (item, projectInfo = {}) => {
            const raw = item && (item.conversation || item);
            const id = raw && (raw.id || raw.conversation_id);
            if (!id || seen.has(String(id))) return;
            seen.add(String(id));
            all.push({
                id: String(id),
                title: raw.title || '未命名对话',
                projectId: projectInfo.id || null,
                projectTitle: projectInfo.title || ''
            });
        };

        // 项目内对话（优先扫描以便与根目录去重，兼容个人空间与团队空间 Projects）
        const projects = await getProjects(workspaceId);
        for (const project of projects) {
            let cursor = null;
            const seenCursors = new Set();
            try {
                while (true) {
                    progressCb(`加载项目 ${project.title}…`);
                    const r = await fetchProjectConversationsPage(project.id, cursor, headers);
                    if (!r.ok) {
                        console.warn(`列举项目 ${project.title} 对话列表失败 (${r.status})`);
                        break;
                    }
                    const j = await r.json();
                    const items = j.items || j.conversations || [];
                    items.forEach(it => pushItem(it, { id: project.id, title: project.title }));
                    const nextCursor = j.next_cursor ?? j.cursor ?? null;
                    const hasMore = j.has_more ?? j.hasMore ?? Boolean(nextCursor);
                    if (!hasMore || !nextCursor || seenCursors.has(String(nextCursor))) break;
                    seenCursors.add(String(nextCursor));
                    cursor = String(nextCursor);
                    await sleep(jitter());
                }
            } catch (err) {
                console.warn(`扫描项目 ${project.title} 失败:`, err);
            }
        }

        // 根目录对话
        progressCb('加载项目外对话列表…');
        for (const is_archived of [false, true]) {
            let offset = 0, has_more = true, page = 0;
            const seenInBucket = new Set();
            do {
                progressCb(`加载项目外对话 ${is_archived ? 'Archived' : 'Active'} 第 ${++page} 页…`);
                const r = await fetchWithRetry(`/backend-api/conversations?offset=${offset}&limit=${PAGE_LIMIT}&order=updated${is_archived ? '&is_archived=true' : ''}`, { headers });
                if (!r.ok) throw new Error(`列举项目外对话列表失败 (${r.status})`);
                const j = await r.json();
                const items = Array.isArray(j.items) ? j.items : [];
                if (items.length > 0) {
                    let newInPage = 0;
                    items.forEach(it => {
                        const raw = it && (it.conversation || it);
                        const cid = raw && (raw.id || raw.conversation_id);
                        if (cid && !seenInBucket.has(String(cid))) {
                            seenInBucket.add(String(cid));
                            newInPage++;
                        }
                        pushItem(it);
                    });
                    offset += items.length;
                    if (newInPage === 0) {
                        has_more = false;
                    } else {
                        const effectiveLimit = Number.isFinite(j.limit) && j.limit > 0
                            ? Math.min(PAGE_LIMIT, j.limit)
                            : PAGE_LIMIT;
                        has_more = typeof j.has_more === 'boolean'
                            ? j.has_more
                            : typeof j.hasMore === 'boolean'
                                ? j.hasMore
                                : Number.isFinite(j.total) && j.total > 0
                                    ? offset < j.total
                                    : items.length >= effectiveLimit;
                    }
                } else {
                    has_more = false;
                }
                await sleep(jitter());
            } while (has_more);
        }

        progressCb(`已加载 ${all.length} 个对话，可勾选导出。`);
        return all;
    }

    async function getConversation(id, workspaceId) {
        const headers = buildHeaders(workspaceId);
        const r = await fetchWithRetry(`/backend-api/conversation/${encodeURIComponent(id)}`, { headers });
        if (!r.ok) throw new Error(`获取对话详情失败 conv ${id} (${r.status})`);
        const j = await r.json();
        j.__fetched_at = new Date().toISOString();
        return j;
    }

    // --- 工作空间自动检测 Workspace detection ---
    function detectAllWorkspaceIds() {
        const foundIds = new Set(capturedWorkspaceIds);
        try {
            const data = JSON.parse(document.getElementById('__NEXT_DATA__')?.textContent || '{}');
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) {
                Object.values(accounts).forEach(acc => {
                    const id = acc?.account?.id || acc?.id;
                    if (id) foundIds.add(String(id));
                });
            }
        } catch (_) {}
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (!key) continue;
                if (key.includes('account') || key.includes('workspace')) {
                    const value = localStorage.getItem(key);
                    if (!value) continue;
                    const cleaned = value.replace(/"/g, '').trim();
                    if (/^(?:ws-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(cleaned)) {
                        foundIds.add(cleaned);
                    }
                }
            }
        } catch (_) {}
        return Array.from(foundIds);
    }

    // --- 对话框UI函数 Simple export dialog ---
    function createConversationRow(item, projectTitle = '', indented = false) {
        const row = document.createElement('label');
        Object.assign(row.style, {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: indented ? '4px 2px 4px 16px' : '4px 2px',
            borderBottom: '1px solid #eee',
            gap: '8px'
        });
        const titleSpan = document.createElement('span');
        Object.assign(titleSpan.style, {
            flex: '1',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
        });
        const displayTitle = String(item.title || '未命名对话');
        titleSpan.textContent = displayTitle;
        titleSpan.title = displayTitle;

        const checkbox = document.createElement('input');
        checkbox.className = 'conv-check';
        checkbox.type = 'checkbox';
        checkbox.checked = true;
        checkbox.dataset.id = String(item.id || '');
        checkbox.dataset.project = item.projectId ? String(item.projectId) : '';
        checkbox.dataset.projectTitle = projectTitle ? String(projectTitle) : '';
        checkbox.dataset.title = displayTitle;

        row.appendChild(titleSpan);
        row.appendChild(checkbox);
        return row;
    }

    function showExportDialog() {
        if (document.getElementById('export-dialog-overlay')) return;
        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', top: '0', left: '0', width: '100%', height: '100%',
            background: 'rgba(0,0,0,0.45)', zIndex: '99998', display: 'flex',
            alignItems: 'center', justifyContent: 'center'
        });
        const dialog = document.createElement('div');
        Object.assign(dialog.style, {
            background: '#fff', borderRadius: '10px', padding: '18px', width: '460px',
            maxWidth: 'calc(100vw - 24px)', boxShadow: '0 6px 24px rgba(0,0,0,.2)',
            fontFamily: 'sans-serif', color: '#333'
        });
        dialog.innerHTML = `
            <h2 style="margin:0 0 12px 0;font-size:18px;">导出会话</h2>
            <div style="margin-bottom:10px;">
                <label><input type="checkbox" id="fmt-json" checked> JSON</label>
                <label style="margin-left:10px;"><input type="checkbox" id="fmt-md" checked> Markdown</label>
                <label style="margin-left:10px;"><input type="checkbox" id="fmt-html" checked> HTML</label>
            </div>
            <div style="margin:10px 0;">
                <label><input type="radio" name="mode" value="personal" checked> 个人空间</label>
                <label style="margin-left:12px;"><input type="radio" name="mode" value="team"> 团队空间</label>
            </div>
            <div id="team-area" style="display:none;">
                <div style="font-size:12px;color:#555;margin-bottom:6px;">自动检测到的 Workspace IDs（如有）：</div>
                <div id="detected" style="font-size:12px;color:#333;margin-bottom:6px;word-break:break-all;"></div>
                <input type="text" id="team-id" placeholder="或在此粘贴 Team Workspace ID (ws-...)" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:6px;box-sizing:border-box;">
            </div>
            <div id="conv-select-area" style="margin-top:12px;border-top:1px solid #eee;padding-top:10px;">
                <div style="font-size:13px;font-weight:600;margin-bottom:6px;">选择要导出的对话</div>
                <div id="conv-select-status" style="font-size:12px;color:#666;margin-bottom:6px;">加载中…</div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                    <button type="button" id="conv-refresh" style="padding:4px 8px;border:1px solid #ccc;border-radius:6px;background:#f5f5f5;cursor:pointer;font-size:12px;">刷新列表</button>
                    <label style="font-size:12px;color:#555;"><input type="checkbox" id="conv-select-all" checked> 全选</label>
                </div>
                <div id="conv-list" style="max-height:180px;overflow-y:auto;border:1px solid #eee;border-radius:6px;padding:6px;background:#fafafa;font-size:13px;line-height:1.4;"></div>
            </div>
            <div style="margin-top:14px;display:flex;justify-content:flex-end;gap:10px;">
                <button type="button" id="dlg-cancel" style="padding:8px 12px;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer;">取消</button>
                <button type="button" id="dlg-start" style="padding:8px 12px;border:none;border-radius:8px;background:#10a37f;color:#fff;cursor:pointer;font-weight:bold;">开始导出</button>
            </div>
        `;
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);

        const radioPersonal = dialog.querySelector('input[name="mode"][value="personal"]');
        const radioTeam = dialog.querySelector('input[name="mode"][value="team"]');
        const teamArea = dialog.querySelector('#team-area');
        const detectedDiv = dialog.querySelector('#detected');
        const teamInput = dialog.querySelector('#team-id');
        const convStatus = dialog.querySelector('#conv-select-status');
        const convListEl = dialog.querySelector('#conv-list');
        const convRefresh = dialog.querySelector('#conv-refresh');
        const convSelectAll = dialog.querySelector('#conv-select-all');
        const convCache = {};
        let loadToken = 0;

        const renderConversationList = (items) => {
            convListEl.textContent = '';
            if (!items.length) {
                const empty = document.createElement('div');
                empty.style.fontSize = '12px';
                empty.style.color = '#777';
                empty.textContent = '暂无可用对话';
                convListEl.appendChild(empty);
                convSelectAll.checked = false;
                return;
            }

            const roots = [];
            const projectMap = {};
            const projectOrder = [];
            items.forEach(it => {
                if (it.projectId) {
                    if (!projectMap[it.projectId]) {
                        projectMap[it.projectId] = { title: it.projectTitle || it.projectId, list: [] };
                        projectOrder.push(it.projectId);
                    }
                    projectMap[it.projectId].list.push(it);
                } else {
                    roots.push(it);
                }
            });

            const frag = document.createDocumentFragment();

            // 项目分组
            projectOrder.forEach(pid => {
                const detail = projectMap[pid];
                if (!detail.list.length) return;
                const wrap = document.createElement('details');
                wrap.style.margin = '6px 0';
                const summary = document.createElement('summary');
                summary.style.cursor = 'pointer';
                summary.style.fontWeight = '600';
                summary.textContent = `项目 ${detail.title} (${detail.list.length})`;
                wrap.appendChild(summary);

                detail.list.forEach(item => {
                    wrap.appendChild(createConversationRow(item, detail.title, true));
                });
                frag.appendChild(wrap);
            });

            // 根目录对话
            roots.forEach(item => {
                frag.appendChild(createConversationRow(item, '', false));
            });

            convListEl.appendChild(frag);
            convSelectAll.checked = true;
        };

        const ids = detectAllWorkspaceIds();
        const determineWorkspace = () => {
            const mode = radioTeam.checked ? 'team' : 'personal';
            if (mode === 'personal') return { mode, workspaceId: null };
            const manual = teamInput.value.trim();
            const workspaceId = manual || ids[0] || '';
            return { mode, workspaceId };
        };

        const syncTeamAreaVisibility = () => {
            teamArea.style.display = radioTeam.checked ? 'block' : 'none';
        };

        const loadConversationList = async (showWarnOnMissing = false, forceRefresh = false) => {
            syncTeamAreaVisibility();
            const { mode, workspaceId } = determineWorkspace();
            if (mode === 'team' && !workspaceId) {
                convStatus.textContent = '请输入有效的 Team Workspace ID 后再刷新列表。';
                convListEl.textContent = '';
                convSelectAll.checked = false;
                if (showWarnOnMissing) alert('请输入一个有效的 Team Workspace ID 再加载对话列表。');
                return;
            }
            const cacheKey = `${mode}:${workspaceId || 'personal'}`;
            if (forceRefresh) delete convCache[cacheKey];
            if (convCache[cacheKey]) {
                convStatus.textContent = `已加载 ${convCache[cacheKey].length} 个对话（缓存）`;
                renderConversationList(convCache[cacheKey]);
                return;
            }
            const token = ++loadToken;
            convStatus.textContent = '加载对话列表中…';
            convListEl.textContent = '';
            try {
                const data = await listConversationMetas(mode, workspaceId || null, (msg) => {
                    if (token === loadToken) convStatus.textContent = msg;
                });
                if (token !== loadToken) return;
                convCache[cacheKey] = data;
                renderConversationList(data);
            } catch (e) {
                if (token !== loadToken) return;
                convStatus.textContent = `加载失败: ${e.message}`;
                const errEl = document.createElement('div');
                errEl.style.fontSize = '12px';
                errEl.style.color = '#c00';
                errEl.textContent = '无法加载对话列表';
                convListEl.appendChild(errEl);
                convSelectAll.checked = false;
            }
        };

        convSelectAll.addEventListener('change', () => {
            convListEl.querySelectorAll('.conv-check').forEach(cb => { cb.checked = convSelectAll.checked; });
        });
        convListEl.addEventListener('change', () => {
            const checks = Array.from(convListEl.querySelectorAll('.conv-check'));
            convSelectAll.checked = checks.length > 0 && checks.every(cb => cb.checked);
        });
        convRefresh.onclick = () => { loadConversationList(true, true); };

        if (ids.length) {
            detectedDiv.textContent = ids.join(' , ');
            radioTeam.checked = true;
            radioPersonal.checked = false;
        }
        syncTeamAreaVisibility();
        radioTeam.addEventListener('change', () => { loadConversationList(); });
        radioPersonal.addEventListener('change', () => { loadConversationList(); });
        teamInput.addEventListener('change', () => { loadConversationList(); });
        loadConversationList();

        const closeDialog = () => { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); };
        dialog.querySelector('#dlg-cancel').onclick = closeDialog;
        dialog.querySelector('#dlg-start').onclick = async () => {
            const formats = {
                json: dialog.querySelector('#fmt-json').checked,
                markdown: dialog.querySelector('#fmt-md').checked,
                html: dialog.querySelector('#fmt-html').checked
            };
            if (!formats.json && !formats.markdown && !formats.html) {
                alert('请至少选择一种导出格式！');
                return;
            }
            const mode = radioTeam.checked ? 'team' : 'personal';
            let workspaceId = null;
            if (mode === 'team') {
                const manual = teamInput.value.trim();
                workspaceId = manual || ids[0] || '';
                if (!workspaceId) {
                    alert('请选择或输入一个有效的 Team Workspace ID！');
                    return;
                }
            }
            const readSelected = () => Array.from(dialog.querySelectorAll('.conv-check:checked')).map(cb => ({
                id: cb.dataset.id || '',
                projectId: cb.dataset.project || null,
                projectTitle: cb.dataset.projectTitle || '',
                title: cb.dataset.title || ''
            })).filter(item => Boolean(item.id));

            const selected = readSelected();
            if (!selected.length) {
                if (!dialog.querySelectorAll('.conv-check').length) {
                    await loadConversationList(true);
                    const retrySelected = readSelected();
                    if (!retrySelected.length) {
                        alert('请至少勾选一个要导出的对话。');
                        return;
                    }
                    selected.push(...retrySelected);
                } else {
                    alert('请至少勾选一个要导出的对话。');
                    return;
                }
            }
            closeDialog();
            exportFormats.mode = mode;
            exportFormats.workspaceId = workspaceId;
            await startExportProcess(mode, workspaceId, formats, selected);
        };
        overlay.onclick = (e) => { if (e.target === overlay) closeDialog(); };
    }

    function addBtn() {
        if (!document.body || document.getElementById('gpt-rescue-btn')) return;
        const b = document.createElement('button');
        b.id = 'gpt-rescue-btn';
        b.type = 'button';
        b.textContent = 'Export Conversations';
        Object.assign(b.style, {
            position: 'fixed', bottom: '24px', right: '24px', zIndex: '99997',
            padding: '10px 14px', borderRadius: '8px', border: 'none', cursor: 'pointer',
            fontWeight: 'bold', background: '#10a37f', color: '#fff', fontSize: '14px',
            boxShadow: '0 3px 12px rgba(0,0,0,.15)', userSelect: 'none'
        });
        b.onclick = showExportDialog;
        document.body.appendChild(b);
    }

    let addBtnScheduled = false;
    function scheduleAddBtn() {
        if (addBtnScheduled) return;
        addBtnScheduled = true;
        requestAnimationFrame(() => {
            addBtnScheduled = false;
            addBtn();
        });
    }

    let observedBody = null;
    const bodyObserver = new MutationObserver(() => {
        if (!document.getElementById('gpt-rescue-btn')) scheduleAddBtn();
    });
    const rootObserver = new MutationObserver(() => {
        if (document.body && document.body !== observedBody) {
            observedBody = document.body;
            bodyObserver.disconnect();
            bodyObserver.observe(document.body, { childList: true });
        }
        if (!document.getElementById('gpt-rescue-btn')) scheduleAddBtn();
    });

    if (document.documentElement) {
        rootObserver.observe(document.documentElement, { childList: true });
    }
    if (document.body) {
        observedBody = document.body;
        bodyObserver.observe(document.body, { childList: true });
        addBtn();
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            if (document.body && document.body !== observedBody) {
                observedBody = document.body;
                bodyObserver.observe(document.body, { childList: true });
            }
            addBtn();
        }, { once: true });
    }
})();
