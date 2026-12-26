// ==UserScript==
// @name         تحلیلگر هوشمند دروس و کارنامه بوستان (Bustan Course Analyzer)
// @namespace    https://github.com/CHU-Projects/tampermonkey-scripts
// @version      2.0.0
// @description  تحلیل تعاملی دروس رشته، کارنامه تحصیلی ستونی، انتخاب واحد ترم جاری، سبدهای درسی، روند ترم‌ها و شبیه‌ساز ترم بعد در سامانه بوستان (با دریافت پس‌زمینه بدون چشمک‌زدن صفحه)
// @homepageURL  https://github.com/CHU-Projects/tampermonkey-scripts
// @supportURL   https://github.com/CHU-Projects/tampermonkey-scripts/issues
// @downloadURL  https://raw.githubusercontent.com/CHU-Projects/tampermonkey-scripts/main/scripts/bustan-course-analyzer.user.js
// @updateURL    https://raw.githubusercontent.com/CHU-Projects/tampermonkey-scripts/main/scripts/bustan-course-analyzer.user.js
// @match        https://bustan.tvu.ac.ir/*
// @match        https://bustan.nus.ac.ir/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const STORAGE_KEY = 'bustan_course_analyzer_v2';
    const LEGACY_STORAGE_KEYS = ['bustan_course_analyzer_v1'];
    const HOST_ID = 'bst-ana-root';

    // -------------------------------------------------------------------------
    // Helpers: Persian / Arabic normalization & number conversion
    // -------------------------------------------------------------------------
    const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
    const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

    function toEnDigits(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/[۰-۹]/g, (d) => FA_DIGITS.indexOf(d))
            .replace(/[٠-٩]/g, (d) => AR_DIGITS.indexOf(d));
    }

    function toFaDigits(str) {
        if (str === null || str === undefined) return '';
        return String(str).replace(/\d/g, (d) => FA_DIGITS[Number(d)]);
    }

    function normText(str) {
        if (str === null || str === undefined) return '';
        const s = toEnDigits(String(str))
            .replace(/ي/g, 'ی')
            .replace(/ى/g, 'ی')
            .replace(/ك/g, 'ک')
            .replace(/ة/g, 'ه')
            .replace(/\u00a0/g, ' ') // NBSP
            .replace(/\s+/g, ' ')
            .trim();
        return s.toLowerCase() === 'null' ? '' : s;
    }

    function normSearch(str) {
        return normText(str).replace(/\u200c/g, ' ').replace(/\s+/g, ' ').toLowerCase();
    }

    // Lowercased key for reliable matching of both ASCII data-field and Persian headers
    function normKey(str) {
        return normText(str)
            .replace(/\u200c/g, '')
            .toLowerCase()
            .replace(/\s+/g, '')
            .replace(/[()\-_:\.،؛/\\]/g, '');
    }

    function normCode(code) {
        const s = toEnDigits(String(code || '')).replace(/\D+/g, '');
        return s.replace(/^0+/, '') || s;
    }

    function parseNum(val) {
        if (val === null || val === undefined || val === '') return null;
        const s = toEnDigits(String(val)).trim();
        if (!s || s.toLowerCase() === 'null') return null;
        const cleaned = s.replace(/[^\d.\-]/g, '');
        if (!cleaned || cleaned === '-' || cleaned === '.') return null;
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : null;
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function mapTypeName(raw) {
        const k = normKey(raw);
        if (!k) return 'نامشخص';
        if (k.includes('عمومیاختیاری') || k.includes('عموماخت')) return 'عمومی اختیاری';
        if (k.startsWith('تخص')) return 'تخصصی';
        if (k.startsWith('پایه')) return 'پایه';
        if (k.startsWith('عمو')) return 'عمومی';
        if (k.startsWith('اخت')) return 'اختیاری';
        if (k.startsWith('جبر')) return 'جبرانی';
        if (k.startsWith('پرو')) return 'پروژه';
        if (k.startsWith('کارآموز') || k === 'کار') return 'کارآموزی';
        return normText(raw);
    }

    function formatUnits(n) {
        if (n === null || n === undefined || !Number.isFinite(n)) return '0';
        return Number.isInteger(n) ? String(n) : n.toFixed(1);
    }

    function formatTimeFa(iso) {
        if (!iso) return '';
        try {
            const d = new Date(iso);
            return d.toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
        } catch {
            return '';
        }
    }

    // -------------------------------------------------------------------------
    // DOM Table Helpers (prevent nested-table collisions)
    // -------------------------------------------------------------------------
    function isLeafTable(table) {
        return Boolean(table && !table.querySelector('table'));
    }

    function getDirectRows(table) {
        if (!table) return [];
        const rows = [];
        for (const child of Array.from(table.children || [])) {
            const tag = (child.tagName || '').toUpperCase();
            if (tag === 'TR') {
                rows.push(child);
            } else if (tag === 'TBODY' || tag === 'THEAD' || tag === 'TFOOT') {
                for (const r of Array.from(child.children || [])) {
                    if ((r.tagName || '').toUpperCase() === 'TR') rows.push(r);
                }
            }
        }
        return rows;
    }

    function getRowCells(tr) {
        if (!tr) return [];
        return Array.from(tr.children || []).filter((el) => {
            const tag = (el.tagName || '').toUpperCase();
            return tag === 'TD' || tag === 'TH';
        });
    }

    // -------------------------------------------------------------------------
    // Local Storage (Strictly non-PII course/grade data only)
    // -------------------------------------------------------------------------
    function emptyCache() {
        return { curriculum: null, transcript: null, enroll: null, simFailed: [] };
    }

    function cleanupLegacyStorage() {
        try {
            for (const key of LEGACY_STORAGE_KEYS) {
                localStorage.removeItem(key);
            }
        } catch {
            // ignore
        }
    }

    function loadCache() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return emptyCache();
            const parsed = JSON.parse(raw);
            return {
                curriculum: parsed.curriculum || null,
                transcript: parsed.transcript || null,
                enroll: parsed.enroll || null,
                simFailed: Array.isArray(parsed.simFailed) ? parsed.simFailed : [],
            };
        } catch {
            return emptyCache();
        }
    }

    function saveCache(cache) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
        } catch (e) {
            console.warn('[BustanAnalyzer] Could not save cache:', e);
        }
    }

    function clearAllCache() {
        try {
            localStorage.removeItem(STORAGE_KEY);
            for (const key of LEGACY_STORAGE_KEYS) {
                localStorage.removeItem(key);
            }
        } catch (e) {
            console.warn('[BustanAnalyzer] Could not clear cache:', e);
        }
    }

    // -------------------------------------------------------------------------
    // Pure Parsers (work on both DOMParser documents and live document)
    // -------------------------------------------------------------------------
    function parsePreCodes(raw) {
        const cleaned = normText(raw);
        if (!cleaned) return [];
        return cleaned
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((item) => {
                const isCo = item.startsWith('ه:') || item.startsWith('ه ');
                return { code: normCode(item), type: isCo ? 'co' : 'pre' };
            })
            .filter((x) => x.code);
    }

    // 1A) «دروس رشته» from Kendo GetDataSource JSON array (preferred — zero DOM fragility)
    function parseCurriculumItems(arr) {
        if (!Array.isArray(arr) || !arr.length) return null;
        const rows = [];
        for (const r of arr) {
            if (!r || typeof r !== 'object') continue;
            const code = normCode(r.StandardCode);
            const name = normText(r.CourseName);
            if (!code || !name) continue;
            const theory = parseNum(r.TheoryCredit) ?? 0;
            const practical = parseNum(r.WorkshopCredit) ?? 0;
            const total = parseNum(r.Credit) ?? theory + practical;
            rows.push({
                code,
                name,
                type: mapTypeName(r.CourseTypeName),
                theory,
                practical,
                total,
                preText: normText(r.PreCourseNames),
                preCodes: parsePreCodes(r.PreCourseIDs),
                box: normText(r.CourseBoxName) || 'ندارد',
                minPassCredit: parseNum(r.MinimumPassedCredit),
                minPassSem: parseNum(r.MinimumPassedSemester),
                sugSem: parseNum(r.SuggestedPassedSemester),
                lastScore: parseNum(r.LastScore),
                scoreTypeId: parseNum(r.ScoreTypeID),
                scoreSemId: parseNum(r.ScoreSemesterID),
                removeTypeId: parseNum(r.RemoveTypeID),
            });
        }
        if (!rows.length) return null;
        return { capturedAt: new Date().toISOString(), rows };
    }

    // 1B) «دروس رشته» passive capture from live DOM / Kendo Grid
    function parseCurriculumDoc(doc, win) {
        const rootDoc = doc || document;
        const rootWin = win || (typeof window !== 'undefined' ? window : null);
        const gridEl = rootDoc.querySelector('#Grid');
        if (!gridEl) return null;

        // Wait until async Kendo loading overlay finishes
        if (gridEl.querySelector('.k-loading-mask')) return null;

        // Verify this #Grid is actually «دروس رشته» (case-insensitive via normKey)
        const headerEls = Array.from(gridEl.querySelectorAll('th.k-header'));
        const headers = headerEls.map((th) => normKey(th.getAttribute('data-field') || th.textContent || ''));
        const isCurriculum =
            headers.some((h) => h === 'standardcode' || h.includes('کداستاندارد')) &&
            headers.some((h) => h === 'coursename' || h === 'درس') &&
            headers.some((h) => h.includes('precourse') || h.includes('پیشنیاز') || h.includes('coursebox') || h.includes('سبد'));
        if (!isCurriculum) return null;

        // Prefer Kendo DataSource if available on live window
        const $ = rootWin && rootWin.jQuery;
        if ($) {
            try {
                const widget = $(gridEl).data('kendoGrid');
                if (widget && widget.dataSource && typeof widget.dataSource.data === 'function') {
                    const rawData = widget.dataSource.data();
                    const arr = typeof rawData.toJSON === 'function' ? rawData.toJSON() : Array.from(rawData);
                    if (arr.length > 0) {
                        return parseCurriculumItems(arr);
                    }
                }
            } catch {
                // fall through to DOM scraping
            }
        }

        // Fallback DOM scraping (works even without jQuery)
        const colMap = {};
        headerEls.forEach((th, idx) => {
            const key = normKey(th.getAttribute('data-field') || th.textContent);
            if (key === 'coursename' || key === 'درس') colMap.name = idx;
            else if (key === 'lastscore' || key.includes('آخریننمره')) colMap.lastScore = idx;
            else if (key === 'standardcode' || key.includes('کداستاندارد')) colMap.code = idx;
            else if (key === 'coursetypename' || key.includes('نوعدرس')) colMap.type = idx;
            else if (key === 'theorycredit' || key.includes('واحدتئوری')) colMap.theory = idx;
            else if (key === 'workshopcredit' || key.includes('واحدعملی')) colMap.practical = idx;
            else if (key === 'precoursenames' || key.includes('پیشنیازها')) colMap.preText = idx;
            else if (key === 'precourseids' || key.includes('کدپیشنیازها')) colMap.preCodes = idx;
            else if (key === 'courseboxname' || key.includes('سبددرسی')) colMap.box = idx;
            else if (key === 'suggestedpassedsemester' || key.includes('ترمپیشنهادی')) colMap.sugSem = idx;
            else if (key === 'minimumpassedcredit' || key.includes('حداقلواحد')) colMap.minPassCredit = idx;
            else if (key === 'minimumpassedsemester' || key.includes('حداقلترم')) colMap.minPassSem = idx;
        });

        const trs = Array.from(gridEl.querySelectorAll('tbody tr.k-master-row'));
        if (!trs.length) return null;

        const rows = [];
        for (const tr of trs) {
            const tds = getRowCells(tr);
            const get = (i) => (i !== undefined && tds[i] ? normText(tds[i].textContent) : '');
            const code = normCode(get(colMap.code));
            const name = get(colMap.name);
            if (!code || !name) continue;
            const theory = parseNum(get(colMap.theory)) ?? 0;
            const practical = parseNum(get(colMap.practical)) ?? 0;
            rows.push({
                code,
                name,
                type: mapTypeName(get(colMap.type)),
                theory,
                practical,
                total: theory + practical,
                preText: get(colMap.preText),
                preCodes: parsePreCodes(get(colMap.preCodes)),
                box: get(colMap.box) || 'ندارد',
                minPassCredit: parseNum(get(colMap.minPassCredit)),
                minPassSem: parseNum(get(colMap.minPassSem)),
                sugSem: parseNum(get(colMap.sugSem)),
                lastScore: parseNum(get(colMap.lastScore)),
                scoreTypeId: null,
                scoreSemId: null,
                removeTypeId: null,
            });
        }
        if (!rows.length) return null;
        return { capturedAt: new Date().toISOString(), rows };
    }

    // 2) «کارنامه تحصیلی(ستونی)» (#studentWorkbookPrintArea)
    // Explicitly guards against nested tables[3..5] inside tables[2] row 30!
    function parseTranscriptDoc(doc) {
        const rootDoc = doc || document;
        const area = rootDoc.querySelector('#studentWorkbookPrintArea');
        if (!area) return null;

        const allTables = Array.from(area.querySelectorAll('table'));
        if (!allTables.length) return null;

        const meta = {
            degree: '',
            major: '',
            entryTerm: '',
            gpa: null,
            passedUnits: null,
            failedUnits: null,
            termsCount: null,
            probationTerms: null,
        };

        // 2a) Academic metadata from leaf table tables[1] (non-PII fields ONLY)
        const metaTable = allTables.find((t) => {
            if (!isLeafTable(t)) return false;
            const k = normKey(t.textContent);
            return k.includes('مقطع') && k.includes('نیمسالورود');
        });

        if (metaTable) {
            for (const tr of getDirectRows(metaTable)) {
                const cells = getRowCells(tr);
                for (let i = 0; i < cells.length; i++) {
                    const txt = normText(cells[i].textContent);
                    const nextTxt = cells[i + 1] ? normText(cells[i + 1].textContent) : '';
                    let labelRaw = txt;
                    let val = '';
                    if (txt.includes(':')) {
                        const idx = txt.indexOf(':');
                        labelRaw = txt.slice(0, idx);
                        val = normText(txt.slice(idx + 1)) || nextTxt;
                    } else {
                        val = nextTxt;
                    }
                    const label = normKey(labelRaw);
                    if (!label || !val) continue;

                    // Strictly whitelist non-PII academic fields
                    if (label === 'مقطع') meta.degree = val;
                    else if (label === 'رشته') meta.major = val;
                    else if (label === 'نیمسالورود') meta.entryTerm = toEnDigits(val);
                    else if (label === 'معدلکل') {
                        const n = parseNum(val);
                        if (n !== null && n <= 20) meta.gpa = n;
                    } else if (label === 'واحدگذراندهکل') {
                        const n = parseNum(val);
                        if (n !== null) meta.passedUnits = n;
                    } else if (label === 'واحدردشدهکل') {
                        const n = parseNum(val);
                        if (n !== null) meta.failedUnits = n;
                    } else if (label === 'تعدادنیمسالمشروطکل') {
                        const n = parseNum(val);
                        if (n !== null) meta.probationTerms = n;
                    } else if (label === 'سنواتگذراندهکل') {
                        const n = parseNum(val);
                        if (n !== null) meta.termsCount = n;
                    }
                }
            }
        }

        // 2b) Overall totals leaf table (tables[3]) — cross-check GPA & totals
        const totalsTable = allTables.find((t) => {
            if (!isLeafTable(t)) return false;
            const trs = getDirectRows(t);
            if (trs.length < 2) return false;
            const hKey = normKey(trs[0].textContent);
            return hKey.includes('قبولیکل') && hKey.includes('معدلکل') && hKey.includes('انتخابیکل');
        });
        if (totalsTable) {
            const trs = getDirectRows(totalsTable);
            const hCells = getRowCells(trs[0]).map((c) => normKey(c.textContent));
            const vCells = getRowCells(trs[1]).map((c) => normText(c.textContent));
            hCells.forEach((hk, idx) => {
                const n = parseNum(vCells[idx]);
                if (n === null) return;
                if (hk === 'معدلکل' && n <= 20) meta.gpa = n;
                else if (hk === 'قبولیکل' && meta.passedUnits === null) meta.passedUnits = n;
                else if (hk === 'ترمهایمشروطی' && meta.probationTerms === null) meta.probationTerms = n;
            });
        }

        // 2c) Main columnar transcript table (tables[2])
        let mainTable = null;
        let headerCells = [];
        for (const t of allTables) {
            const trs = getDirectRows(t);
            if (!trs.length) continue;
            const cells = getRowCells(trs[0]).map((c) => normText(c.textContent));
            const joined = normKey(cells.join(' '));
            if (joined.includes('کددرس') && joined.includes('نامدرس') && joined.includes('وضعیت')) {
                mainTable = t;
                headerCells = cells;
                break;
            }
        }
        if (!mainTable) return null;

        const termCols = [];
        const colIdx = {};
        headerCells.forEach((h, i) => {
            const k = normKey(h);
            if (k.includes('کددرس')) colIdx.code = i;
            else if (k.includes('نامدرس')) colIdx.name = i;
            else if (k === 'نوع') colIdx.type = i;
            else if (k.includes('تعدادواحد')) colIdx.total = i;
            else if (k.includes('تئوری')) colIdx.theory = i;
            else if (k.includes('عملی')) colIdx.practical = i;
            else if (k === 'نمره') colIdx.score = i;
            else if (k.includes('وضعیت')) colIdx.status = i;
            else if (k.startsWith('ترم')) {
                const termCode = toEnDigits(h).replace(/\D+/g, '');
                if (termCode) termCols.push({ index: i, term: termCode });
            }
        });

        const rows = [];
        for (const tr of getDirectRows(mainTable).slice(1)) {
            if (tr.querySelector('table')) continue; // skip row 30 containing nested tables[3..5]
            const tds = getRowCells(tr);
            if (tds.length < 8) continue;
            const code = normCode(tds[colIdx.code]?.textContent);
            const name = normText(tds[colIdx.name]?.textContent);
            if (!code || !name) continue;

            const termGrades = {};
            const attempts = [];
            for (const tc of termCols) {
                const rawCell = normText(tds[tc.index]?.textContent);
                if (!rawCell) continue;
                const g = parseNum(rawCell);
                termGrades[tc.term] = g !== null ? g : rawCell;
                attempts.push({ term: tc.term, score: g, raw: rawCell });
            }

            rows.push({
                code,
                name,
                type: mapTypeName(tds[colIdx.type]?.textContent),
                total: parseNum(tds[colIdx.total]?.textContent) ?? 0,
                theory: parseNum(tds[colIdx.theory]?.textContent) ?? 0,
                practical: parseNum(tds[colIdx.practical]?.textContent) ?? 0,
                finalScore: parseNum(tds[colIdx.score]?.textContent),
                status: normText(tds[colIdx.status]?.textContent),
                termGrades,
                attempts,
            });
        }

        // 2d) Unit requirements leaf table (tables[4]: نوع‌واحد / حداقل / پاس شده / توضیحات)
        const requirements = [];
        const reqTable = allTables.find((t) => {
            if (!isLeafTable(t)) return false;
            const trs = getDirectRows(t);
            if (trs.length < 2) return false;
            const hKey = normKey(trs[0].textContent);
            return hKey.includes('نوعواحد') && hKey.includes('حداقل') && hKey.includes('پاسشده');
        });
        if (reqTable) {
            for (const tr of getDirectRows(reqTable).slice(1)) {
                const tds = getRowCells(tr).map((c) => normText(c.textContent));
                if (tds.length < 3 || !tds[0]) continue;
                const minU = parseNum(tds[1]);
                const passU = parseNum(tds[2]);
                if (minU === null && passU === null) continue;
                requirements.push({
                    type: mapTypeName(tds[0]),
                    required: minU ?? 0,
                    passed: passU ?? 0,
                    rawNote: tds[3] || '',
                });
            }
        }

        // 2e) Per-term summary leaf table (tables[5]: وضعیت ترم / انتخابی ترم / قبولی ترم / معدل ترم ...)
        const termSummaries = [];
        const termTable = allTables.find((t) => {
            if (!isLeafTable(t)) return false;
            const k = normKey(t.textContent);
            return k.includes('انتخابیترم') && k.includes('معدلترم');
        });
        if (termTable) {
            const rowMap = {};
            for (const tr of getDirectRows(termTable)) {
                const cells = getRowCells(tr).map((c) => normText(c.textContent));
                if (cells.length < 2) continue;
                rowMap[normKey(cells[0])] = cells.slice(1);
            }
            termCols.forEach((tc, idx) => {
                const pick = (arr) => (arr && arr[idx] !== undefined ? arr[idx] : '');
                termSummaries.push({
                    term: tc.term,
                    status: pick(rowMap['وضعیتترم']),
                    selected: parseNum(pick(rowMap['انتخابیترم'])),
                    effective: parseNum(pick(rowMap['موثرترم'])),
                    passed: parseNum(pick(rowMap['قبولیترم'])),
                    gpa: parseNum(pick(rowMap['معدلترم'])),
                    cumSelected: parseNum(pick(rowMap['انتخابیکل'])),
                    cumEffective: parseNum(pick(rowMap['موثرکل'])),
                    cumPassed: parseNum(pick(rowMap['قبولیکل'])),
                    cumGpa: parseNum(pick(rowMap['معدلکل'])),
                });
            });
        }

        if (!rows.length) return null;
        return {
            capturedAt: new Date().toISOString(),
            meta,
            terms: termCols.map((tc) => tc.term),
            rows,
            requirements,
            termSummaries,
        };
    }

    // 3) «چاپ انتخاب واحد» (#studentEnrollPrintArea)
    // Explicitly classifies آزمون before گروه so 'ساعت' inside exam text never overwrites schedule!
    function parseEnrollDoc(doc, sidebarTermFallback) {
        const rootDoc = doc || document;
        const area = rootDoc.querySelector('#studentEnrollPrintArea');
        if (!area) return null;

        const allTables = Array.from(area.querySelectorAll('table'));
        let termCode = '';

        // 3a) Detect active term from summary leaf table (tables[1] row: نیمسال انتخاب واحد -> ترم اول 1405 - 051)
        for (const t of allTables) {
            if (!isLeafTable(t)) continue;
            for (const tr of getDirectRows(t)) {
                const cells = getRowCells(tr);
                for (let i = 0; i < cells.length; i++) {
                    const k = normKey(cells[i].textContent);
                    if (k.includes('نیمسالانتخابواحد')) {
                        const val = normText(cells[i + 1]?.textContent || cells[i].textContent);
                        // Extract 3-digit semester code (prefer code after '-' like "1405 - 051")
                        const mDash = val.match(/[-–]\s*(\d{3})\b/);
                        const mAny = val.match(/\b(\d{3})\b/);
                        if (mDash) termCode = mDash[1];
                        else if (mAny) termCode = mAny[1];
                    }
                }
            }
            if (termCode) break;
        }
        if (!termCode && sidebarTermFallback) termCode = toEnDigits(sidebarTermFallback);

        // 3b) Find enrolled courses leaf table
        const courseTable = allTables.find((t) => {
            if (!isLeafTable(t)) return false;
            const k = normKey(t.textContent);
            return k.includes('کداستاندارد') && k.includes('واحدتئوری') && k.includes('واحدعملی');
        });
        if (!courseTable) return null;

        const trs = getDirectRows(courseTable);
        let colIdx = { name: 0, code: 1, theory: 2, practical: 3, total: 4 };
        const rows = [];
        let current = null;

        for (const tr of trs) {
            const tds = getRowCells(tr);
            if (!tds.length) continue;

            const joinedKey = normKey(tds.map((c) => c.textContent).join(' '));
            if (joinedKey.includes('کداستاندارد') && joinedKey.includes('واحدتئوری')) {
                tds.forEach((c, i) => {
                    const hk = normKey(c.textContent);
                    if (hk === 'درس') colIdx.name = i;
                    else if (hk.includes('کداستاندارد')) colIdx.code = i;
                    else if (hk.includes('واحدتئوری')) colIdx.theory = i;
                    else if (hk.includes('واحدعملی')) colIdx.practical = i;
                    else if (hk === 'واحد') colIdx.total = i;
                });
                continue;
            }

            // Detail / spacer rows (colspan)
            if (tds.length === 1 && tds[0].hasAttribute('colspan')) {
                const txt = normText(tds[0].textContent);
                if (!txt || !current) continue;
                const k = normKey(txt);
                // Check آزمون / امتحان FIRST (exam strings also contain 'ساعت'!)
                if (k.startsWith('آزمون') || k.startsWith('امتحان') || k.includes('طبقاعلاممدرس')) {
                    current.exam = current.exam ? `${current.exam} | ${txt}` : txt;
                } else if (k.startsWith('گروهدرسی') || k.startsWith('گروه')) {
                    current.schedule = current.schedule ? `${current.schedule} | ${txt}` : txt;
                } else if (!current.schedule) {
                    current.schedule = txt;
                } else {
                    current.exam = current.exam ? `${current.exam} | ${txt}` : txt;
                }
                continue;
            }

            // Main course row: 5 columns with numeric StandardCode
            if (tds.length >= 5) {
                const rawCode = normText(tds[colIdx.code]?.textContent);
                if (!/^\d+$/.test(rawCode)) continue;
                const code = normCode(rawCode);
                const name = normText(tds[colIdx.name]?.textContent);
                if (!code || !name) continue;
                current = {
                    code,
                    name,
                    theory: parseNum(tds[colIdx.theory]?.textContent) ?? 0,
                    practical: parseNum(tds[colIdx.practical]?.textContent) ?? 0,
                    total: parseNum(tds[colIdx.total]?.textContent) ?? 0,
                    schedule: '',
                    exam: '',
                };
                rows.push(current);
            }
        }

        if (!rows.length) return null;
        return {
            capturedAt: new Date().toISOString(),
            term: termCode || 'جاری',
            rows,
        };
    }

    // -------------------------------------------------------------------------
    // Core Reconciliation & Analysis Engine
    // -------------------------------------------------------------------------
    function analyze(cache) {
        const currRows = cache.curriculum?.rows || [];
        const transRows = cache.transcript?.rows || [];
        const enrollRows = cache.enroll?.rows || [];
        const simFailedSet = new Set(cache.simFailed || []);

        const currByCode = new Map(currRows.map((r) => [r.code, r]));
        const transByCode = new Map(transRows.map((r) => [r.code, r]));
        const enrollByCode = new Map(enrollRows.map((r) => [r.code, r]));

        const currentTerm =
            cache.enroll?.term ||
            (cache.transcript?.terms?.length ? cache.transcript.terms[cache.transcript.terms.length - 1] : 'جاری');

        const allCodes = new Set([...currByCode.keys(), ...transByCode.keys(), ...enrollByCode.keys()]);
        const courses = [];

        for (const code of allCodes) {
            const c = currByCode.get(code);
            const t = transByCode.get(code);
            const e = enrollByCode.get(code);

            const total = c?.total ?? t?.total ?? e?.total ?? 0;
            const theory = c?.theory ?? t?.theory ?? e?.theory ?? 0;
            const practical = c?.practical ?? t?.practical ?? e?.practical ?? 0;
            const type = c?.type || t?.type || 'نامشخص';
            const name = c?.name || t?.name || e?.name || code;
            const box = c?.box || 'ندارد';
            const preText = c?.preText || '';
            const preCodes = c?.preCodes || [];
            const sugSem = c?.sugSem ?? null;
            const minPassCredit = c?.minPassCredit ?? null;

            const attempts = t?.attempts || [];
            const priorFails = attempts.filter((a) => {
                if (a.term === currentTerm) return false;
                if (a.score === null) return false;
                return a.score < 10 || (t?.status === 'ناتمام' && a.score === 0);
            });
            const hasIncompleteStatus = Boolean(t?.status && t.status.includes('ناتمام'));

            const inEnroll = Boolean(e) || (c?.scoreTypeId === 255 && c?.lastScore === null);
            const isPassed =
                (t && !hasIncompleteStatus && (t.finalScore ?? 0) >= 10) ||
                (!t && c && c.scoreTypeId === 1 && (c.lastScore ?? 0) >= 10);

            let status = 'never';
            if (isPassed) status = 'passed';
            else if (inEnroll) status = 'in_progress';
            else if (hasIncompleteStatus || priorFails.length > 0) status = 'failed_unresolved';

            const simFailed = status === 'in_progress' && simFailedSet.has(code);

            courses.push({
                code,
                name,
                type,
                theory,
                practical,
                total,
                box,
                preText,
                preCodes,
                sugSem,
                minPassCredit,
                finalScore: t?.finalScore ?? c?.lastScore ?? null,
                transcriptStatus: t?.status || '',
                attempts,
                priorFails,
                schedule: e?.schedule || '',
                exam: e?.exam || '',
                status,
                simFailed,
                hasResolvedFail: isPassed && priorFails.length > 0,
            });
        }

        // Prerequisite & corequisite readiness check
        const passedCodes = new Set(courses.filter((x) => x.status === 'passed').map((x) => x.code));
        const activeOrPassedCodes = new Set(
            courses.filter((x) => x.status === 'passed' || (x.status === 'in_progress' && !x.simFailed)).map((x) => x.code)
        );
        const passedUnitsActual = courses.filter((x) => x.status === 'passed').reduce((s, x) => s + x.total, 0);
        const projectedPassedUnits = courses
            .filter((x) => x.status === 'passed' || (x.status === 'in_progress' && !x.simFailed))
            .reduce((s, x) => s + x.total, 0);

        const courseByCode = new Map(courses.map((x) => [x.code, x]));
        for (const item of courses) {
            const missingPre = [];
            const missingCo = [];
            for (const p of item.preCodes) {
                const target = courseByCode.get(p.code);
                const label = target ? target.name : p.code;
                if (p.type === 'pre') {
                    if (!activeOrPassedCodes.has(p.code)) {
                        missingPre.push({ code: p.code, name: label, reason: 'پاس/اخذ نشده' });
                    } else if (!passedCodes.has(p.code)) {
                        missingPre.push({ code: p.code, name: label, reason: 'در حال گذراندن' });
                    }
                } else if (!activeOrPassedCodes.has(p.code)) {
                    missingCo.push({ code: p.code, name: label });
                }
            }
            const lockedByMinCredit = item.minPassCredit !== null && item.minPassCredit > projectedPassedUnits;
            item.missingPre = missingPre;
            item.missingCo = missingCo;
            item.lockedByMinCredit = lockedByMinCredit;
            item.prereqOk = missingPre.every((m) => m.reason === 'در حال گذراندن') && !lockedByMinCredit;
        }

        // Simulator corequisite alerts
        const simWarnings = [];
        for (const item of courses) {
            if (item.status !== 'in_progress' || item.simFailed) continue;
            for (const p of item.preCodes) {
                if (p.type === 'co' && simFailedSet.has(p.code)) {
                    const coTarget = courseByCode.get(p.code);
                    simWarnings.push(
                        `درس «${item.name}» همنیاز «${coTarget?.name || p.code}» است؛ در صورت افتادن «${coTarget?.name || p.code}»، وضعیت این آزمایشگاه/همنیاز را با آموزش چک کن.`
                    );
                }
            }
        }

        // Requirements breakdown by course type
        const reqSource = cache.transcript?.requirements || [];
        const reqRows = reqSource.map((rq) => {
            const inProg = courses
                .filter((x) => x.type === rq.type && x.status === 'in_progress' && !x.simFailed)
                .reduce((s, x) => s + x.total, 0);
            const simFailU = courses
                .filter((x) => x.type === rq.type && x.status === 'in_progress' && x.simFailed)
                .reduce((s, x) => s + x.total, 0);
            const passed = courses
                .filter((x) => x.type === rq.type && x.status === 'passed')
                .reduce((s, x) => s + x.total, 0);
            const passedEffective = Math.max(rq.passed, passed);
            const stillNeededToTake = Math.max(0, rq.required - passedEffective - inProg);
            const totalNotPassed = Math.max(0, rq.required - passedEffective);

            return {
                type: rq.type,
                required: rq.required,
                passed: passedEffective,
                inProgress: inProg,
                simFailed: simFailU,
                stillNeededToTake,
                totalNotPassed,
            };
        });

        const totalRequired = reqRows.length
            ? reqRows.reduce((s, r) => s + r.required, 0)
            : cache.transcript?.meta?.passedUnits || 0;
        const totalPassed = reqRows.length ? reqRows.reduce((s, r) => s + r.passed, 0) : passedUnitsActual;
        const totalInProgressKept = reqRows.length
            ? reqRows.reduce((s, r) => s + r.inProgress, 0)
            : courses.filter((x) => x.status === 'in_progress' && !x.simFailed).reduce((s, x) => s + x.total, 0);
        const totalInProgressRaw = courses
            .filter((x) => x.status === 'in_progress')
            .reduce((s, x) => s + x.total, 0);
        const totalSimFailed = courses
            .filter((x) => x.status === 'in_progress' && x.simFailed)
            .reduce((s, x) => s + x.total, 0);
        const totalNeededAfterTerm = reqRows.reduce((s, r) => s + r.stillNeededToTake, 0);
        const totalNotPassed = Math.max(0, totalRequired - totalPassed);

        // Course Baskets (سبد درسی)
        const boxMap = new Map();
        for (const item of courses) {
            if (!item.box || item.box === 'ندارد') continue;
            if (!boxMap.has(item.box)) boxMap.set(item.box, []);
            boxMap.get(item.box).push(item);
        }
        const baskets = Array.from(boxMap.entries())
            .map(([name, items]) => {
                const hasPassed = items.some((x) => x.status === 'passed');
                const hasInProg = items.some((x) => x.status === 'in_progress' && !x.simFailed);
                const isOptionalType = items.every((x) => x.type === 'عمومی اختیاری');
                return {
                    name,
                    items,
                    hasPassed,
                    hasInProg,
                    isOptionalType,
                    needsOne: !isOptionalType && !hasPassed && !hasInProg,
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name, 'fa'));

        // Smart recommendations for next term
        const recommended = [];
        const stillNeededByType = new Map(reqRows.map((r) => [r.type, r.stillNeededToTake]));

        for (const item of courses) {
            if (item.status === 'failed_unresolved' || item.simFailed) {
                recommended.push({
                    category: item.simFailed
                        ? 'شبیه‌سازی افتادن در ترم جاری (نیاز به اخذ مجدد)'
                        : 'افتاده / ناتمام قبلی (نیاز به اخذ مجدد)',
                    course: item,
                    priority: item.type === 'اختیاری' ? 2 : 1,
                });
            }
        }
        for (const b of baskets) {
            if (b.needsOne) {
                for (const item of b.items) {
                    recommended.push({
                        category: `تکمیل ${b.name} (${item.type})`,
                        course: item,
                        priority: 1,
                    });
                }
            }
        }
        for (const [type, needed] of stillNeededByType.entries()) {
            if (needed <= 0 || type === 'عمومی') continue;
            for (const item of courses.filter((x) => x.type === type && x.status === 'never')) {
                recommended.push({
                    category: `تکمیل ${formatUnits(needed)} واحد ${type} باقی‌مانده`,
                    course: item,
                    priority: item.prereqOk ? 2 : 3,
                });
            }
        }

        const counts = {
            passed: courses.filter((x) => x.status === 'passed').length,
            in_progress: courses.filter((x) => x.status === 'in_progress').length,
            failed_unresolved: courses.filter((x) => x.status === 'failed_unresolved').length,
            fails_tab: courses.filter((x) => x.status === 'failed_unresolved' || x.priorFails.length > 0 || x.simFailed).length,
            never: courses.filter((x) => x.status === 'never').length,
            total: courses.length,
        };

        const meta = {
            degree: '',
            major: '',
            entryTerm: '',
            gpa: null,
            passedUnits: null,
            failedUnits: null,
            termsCount: null,
            probationTerms: null,
            ...(cache.transcript?.meta || {}),
        };

        return {
            currentTerm,
            meta,
            courses,
            reqRows,
            baskets,
            recommended,
            simWarnings,
            counts,
            totals: {
                required: totalRequired,
                passed: totalPassed,
                inProgressRaw: totalInProgressRaw,
                inProgressKept: totalInProgressKept,
                simFailed: totalSimFailed,
                notPassed: totalNotPassed,
                neededNextTerm: totalNeededAfterTerm,
            },
            termSummaries: cache.transcript?.termSummaries || [],
        };
    }

    // Expose pure helpers for automated Node verification (no-op in browser)
    if (typeof globalThis !== 'undefined' && typeof globalThis.__BUSTAN_ANALYZER_TEST_HOOK__ === 'function') {
        globalThis.__BUSTAN_ANALYZER_TEST_HOOK__({
            normText,
            normKey,
            normCode,
            parseNum,
            mapTypeName,
            parseCurriculumItems,
            parseCurriculumDoc,
            parseTranscriptDoc,
            parseEnrollDoc,
            analyze,
        });
        return;
    }

    // -------------------------------------------------------------------------
    // Silent Background Fetcher via fetch() + DOMParser (Zero UI Flicker!)
    // -------------------------------------------------------------------------
    function getLiveCsrfToken(doc) {
        const root = doc || document;
        const inputs = Array.from(root.querySelectorAll('input[name="__RequestVerificationToken"]'));
        for (const el of inputs) {
            if (el.value) return el.value;
        }
        return '';
    }

    function findSidebarLink(matcher) {
        const links = Array.from(document.querySelectorAll('ul.sidebar-menu a'));
        return links.find((a) => matcher(normSearch(a.textContent)));
    }

    function extractPageId(link) {
        if (!link) return null;
        const onclick = link.getAttribute('onclick') || '';
        const m = onclick.match(/partialClick\(\s*'([^']+)'/);
        return m ? m[1] : null;
    }

    function extractSidebarEnrollTerm() {
        const link = findSidebarLink((t) => t.includes('چاپ انتخاب واحد'));
        if (!link) return '';
        const m = normText(link.textContent).match(/(\d{3})/);
        return m ? m[1] : '';
    }

    async function postPartialView(pageId, csrf) {
        const url = `/home/GetPartialView?pageId=${encodeURIComponent(pageId)}&keyId=&additionalInfo=humanClick`;
        const body = new URLSearchParams();
        body.set('__RequestVerificationToken', csrf);
        const resp = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
            },
            body: body.toString(),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status} while fetching partial view`);
        return resp.text();
    }

    async function fetchCurriculumSilent(pageId, baseCsrf) {
        const html = await postPartialView(pageId, baseCsrf);
        const doc = new DOMParser().parseFromString(html, 'text/html');

        // Extract dynamic GetDataSource URL (rotates per session!)
        const dsMatch = html.match(/\/Home\/GetDataSource\?ModelName=[^"'&\s\\]+&(?:amp;)?gridPrimaryKey=[^"'&\s\\]+/i);
        if (!dsMatch) {
            // Fallback to HTML scraping if grid data was embedded directly
            const parsed = parseCurriculumDoc(doc, null);
            if (parsed) return parsed;
            throw new Error('آدرس GetDataSource دروس رشته در پاسخ سرور یافت نشد');
        }
        const dsUrl = dsMatch[0].replace(/&amp;/g, '&');

        const gridWrap = doc.querySelector('#dynamicGirdView') || doc;
        const gridCsrf = getLiveCsrfToken(gridWrap) || baseCsrf;
        const searchCtx = gridWrap.querySelector('input[name="gridsearchtexttoken"]')?.value || '';

        const allData = [];
        let page = 1;
        const pageSize = 1000;
        let totalExpected = null;

        while (page <= 10) {
            const body = new URLSearchParams();
            body.set('sort', '');
            body.set('page', String(page));
            body.set('pageSize', String(pageSize));
            body.set('group', '');
            body.set('filter', '');
            body.set('__RequestVerificationToken', gridCsrf);
            body.set('gridSearchContext', searchCtx);

            const resp = await fetch(dsUrl, {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                body: body.toString(),
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status} while fetching GetDataSource`);
            const json = await resp.json();
            const chunk = Array.isArray(json?.Data) ? json.Data : [];
            allData.push(...chunk);
            if (typeof json?.Total === 'number') totalExpected = json.Total;
            if (!chunk.length || (totalExpected !== null && allData.length >= totalExpected)) break;
            page++;
        }

        const parsed = parseCurriculumItems(allData);
        if (!parsed) throw new Error('لیست دروس رشته خالی برگردانده شد');
        return parsed;
    }

    async function fetchAllFromBustan(onProgress) {
        const csrf = getLiveCsrfToken(document);
        if (!csrf) {
            throw new Error('توکن امنیتی صفحه پیدا نشد (مطمئن شو وارد سامانه بوستان شده‌ای)');
        }

        const cache = loadCache();
        const errors = [];

        const steps = [
            {
                key: 'curriculum',
                label: 'دروس رشته',
                matcher: (txt) => txt === 'دروس رشته' || txt.includes('دروس رشته'),
                run: async (pageId) => fetchCurriculumSilent(pageId, csrf),
            },
            {
                key: 'transcript',
                label: 'کارنامه تحصیلی(ستونی)',
                matcher: (txt) => txt.includes('کارنامه تحصیلی') && txt.includes('ستونی'),
                run: async (pageId) => {
                    const html = await postPartialView(pageId, csrf);
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const parsed = parseTranscriptDoc(doc);
                    if (!parsed) throw new Error('جدول کارنامه ستونی در پاسخ سرور پیدا نشد');
                    return parsed;
                },
            },
            {
                key: 'enroll',
                label: 'چاپ انتخاب واحد ترم جاری',
                matcher: (txt) => txt.includes('چاپ انتخاب واحد'),
                run: async (pageId) => {
                    const html = await postPartialView(pageId, csrf);
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const parsed = parseEnrollDoc(doc, extractSidebarEnrollTerm());
                    if (!parsed) throw new Error('جدول چاپ انتخاب واحد در پاسخ سرور پیدا نشد');
                    return parsed;
                },
            },
        ];

        for (let i = 0; i < steps.length; i++) {
            const s = steps[i];
            if (onProgress) {
                onProgress(`در حال دریافت بی‌صدا: «${s.label}» (${toFaDigits(i + 1)}/${toFaDigits(steps.length)})...`);
            }
            try {
                const link = findSidebarLink(s.matcher);
                const pageId = extractPageId(link);
                if (!pageId) {
                    errors.push(`لینک «${s.label}» در منوی سمت راست پیدا نشد`);
                    continue;
                }
                const data = await s.run(pageId);
                if (data) {
                    cache[s.key] = data;
                    saveCache(cache);
                    updateFabBadge();
                }
            } catch (err) {
                errors.push(`${s.label}: ${err.message || err}`);
            }
        }

        return { cache, errors };
    }

    // Passive fallback capture whenever user browses those pages naturally
    function tryPassiveCapture() {
        const cache = loadCache();
        let changed = false;

        const c = parseCurriculumDoc(document, window);
        if (c && c.rows.length) {
            cache.curriculum = c;
            changed = true;
        }
        const t = parseTranscriptDoc(document);
        if (t && t.rows.length) {
            cache.transcript = t;
            changed = true;
        }
        const e = parseEnrollDoc(document, extractSidebarEnrollTerm());
        if (e && e.rows.length) {
            cache.enroll = e;
            changed = true;
        }

        if (changed) {
            saveCache(cache);
            updateFabBadge();
        }
        return changed;
    }

    // -------------------------------------------------------------------------
    // Export helpers (Markdown & JSON)
    // -------------------------------------------------------------------------
    function buildMarkdownSummary(analysis) {
        const { totals, meta, reqRows, courses, baskets, currentTerm } = analysis;
        const lines = [];
        lines.push(`# گزارش وضعیت تحصیلی بوستان`);
        if (meta.major) lines.push(`- **رشته:** ${meta.major}`);
        if (meta.degree) lines.push(`- **مقطع:** ${meta.degree}`);
        if (typeof meta.gpa === 'number') lines.push(`- **معدل کل:** ${meta.gpa.toFixed(2)}`);
        lines.push(
            `- **واحد کل لازم:** ${formatUnits(totals.required)} | **پاس‌شده:** ${formatUnits(totals.passed)} | **در حال گذراندن (${currentTerm}):** ${formatUnits(totals.inProgressRaw)} | **باقی‌مانده برای ترم بعد:** ${formatUnits(totals.neededNextTerm)}`
        );
        if (totals.simFailed > 0) {
            lines.push(`- **شبیه‌سازی افتادن:** ${formatUnits(totals.simFailed)} واحد از ترم ${currentTerm} افتاده فرض شده است.`);
        }
        lines.push('');
        lines.push('## وضعیت به تفکیک نوع واحد');
        lines.push('| نوع | حداقل | پاس‌شده | در حال گذراندن | مانده اخذنشده |');
        lines.push('|---|---:|---:|---:|---:|');
        for (const r of reqRows.filter((x) => x.required > 0 || x.passed > 0 || x.inProgress > 0)) {
            lines.push(
                `| ${r.type} | ${formatUnits(r.required)} | ${formatUnits(r.passed)} | ${formatUnits(r.inProgress)} | ${formatUnits(r.stillNeededToTake)} |`
            );
        }
        lines.push('');
        lines.push(`## دروس در حال گذراندن (ترم ${currentTerm})`);
        for (const c of courses.filter((x) => x.status === 'in_progress')) {
            const flag = c.simFailed ? ' [شبیه‌سازی: افتاده]' : '';
            lines.push(`- ${c.code} — ${c.name} (${formatUnits(c.total)} واحد، ${c.type})${flag}${c.exam ? ` | ${c.exam}` : ''}`);
        }
        const needBaskets = baskets.filter((b) => b.needsOne);
        if (needBaskets.length) {
            lines.push('');
            lines.push('## سبدهای عمومی ناقص');
            for (const b of needBaskets) {
                lines.push(`- **${b.name}:** یکی از ← ${b.items.map((i) => `${i.name} (${i.code})`).join(' / ')}`);
            }
        }
        return lines.join('\n');
    }

    function downloadJson(cache, analysis) {
        const payload = {
            exportedAt: new Date().toISOString(),
            version: '2.0.0',
            summary: analysis ? analysis.totals : null,
            meta: analysis ? analysis.meta : null,
            cache,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `bustan-analysis-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    }

    // -------------------------------------------------------------------------
    // Shadow DOM Host & Isolated Styles (Immune to Bootstrap / Kendo / Dark Reader)
    // -------------------------------------------------------------------------
    const SHADOW_CSS = `
:host {
    all: initial;
    font-family: Vazirmatn, IRANSans, "Segoe UI", Tahoma, sans-serif;
    direction: rtl;
}
* { box-sizing: border-box; }

.fab {
    position: fixed;
    left: 20px;
    bottom: 20px;
    z-index: 2147483000;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: linear-gradient(135deg, #0f172a 0%, #1d4ed8 100%);
    color: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.35);
    border-radius: 999px;
    padding: 10px 18px;
    font-family: inherit;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 10px 28px rgba(2, 6, 23, 0.55);
    transition: transform .16s ease, box-shadow .16s ease;
    direction: rtl;
}
.fab:hover { transform: translateY(-2px); box-shadow: 0 14px 34px rgba(29, 78, 216, 0.5); }
.fab-badge {
    background: #22c55e;
    color: #052e16;
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 11px;
    font-weight: 800;
}
.fab-badge.partial { background: #f59e0b; color: #451a03; }
.fab-badge.empty { background: #94a3b8; color: #0f172a; }

.overlay {
    position: fixed;
    inset: 0;
    z-index: 2147483001;
    background: rgba(2, 6, 23, 0.78);
    backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    direction: rtl;
}
.dialog {
    width: min(1260px, 100%);
    height: min(92vh, 940px);
    background: #0f172a;
    color: #e2e8f0;
    border: 1px solid #334155;
    border-radius: 18px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.7);
}
.header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 20px;
    background: linear-gradient(90deg, #1e293b 0%, #0f172a 100%);
    border-bottom: 1px solid #334155;
    flex-wrap: wrap;
}
.title { font-size: 16px; font-weight: 800; color: #f8fafc; margin: 0; }
.subtitle {
    font-size: 12px;
    color: #94a3b8;
    margin-top: 5px;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}
.actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.btn {
    border: 1px solid #475569;
    background: #1e293b;
    color: #e2e8f0;
    padding: 7px 12px;
    border-radius: 9px;
    font-size: 12px;
    font-family: inherit;
    font-weight: 600;
    cursor: pointer;
    transition: background .15s, border-color .15s, opacity .15s;
}
.btn:hover:not(:disabled) { background: #334155; border-color: #64748b; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn.primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
.btn.primary:hover:not(:disabled) { background: #1d4ed8; }
.btn.danger { background: rgba(225, 29, 72, 0.16); border-color: rgba(244, 63, 94, 0.55); color: #fda4af; }
.btn.danger:hover:not(:disabled) { background: rgba(225, 29, 72, 0.32); }
.btn.danger-confirm { background: #e11d48; border-color: #fb7185; color: #fff; }

.body {
    padding: 16px 20px;
    overflow-y: auto;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 14px;
}
.banner {
    padding: 10px 14px;
    border-radius: 10px;
    font-size: 12.5px;
    line-height: 1.7;
}
.banner.info { background: rgba(37, 99, 235, 0.18); border: 1px solid rgba(59, 130, 246, 0.45); color: #bfdbfe; }
.banner.warn { background: rgba(245, 158, 11, 0.15); border: 1px solid rgba(245, 158, 11, 0.45); color: #fde68a; }
.banner.err { background: rgba(225, 29, 72, 0.18); border: 1px solid rgba(244, 63, 94, 0.5); color: #fecdd3; }
.banner.ok { background: rgba(22, 163, 74, 0.18); border: 1px solid rgba(34, 197, 94, 0.45); color: #bbf7d0; }

.kpis {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
    gap: 10px;
}
.kpi {
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 12px;
    padding: 12px 14px;
}
.kpi-label { font-size: 11.5px; color: #94a3b8; }
.kpi-value { font-size: 22px; font-weight: 800; margin-top: 4px; color: #f8fafc; }
.kpi.green .kpi-value { color: #4ade80; }
.kpi.amber .kpi-value { color: #fbbf24; }
.kpi.rose .kpi-value { color: #fb7185; }
.kpi.sky .kpi-value { color: #38bdf8; }
.kpi-sub { font-size: 11px; color: #94a3b8; margin-top: 2px; }

.card {
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 12px;
    padding: 14px 16px;
}
.card h3 {
    margin: 0 0 11px;
    font-size: 13.5px;
    color: #f1f5f9;
    font-weight: 700;
}
.req-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
    gap: 10px;
}
.req-item { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 10px 12px; }
.req-head { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; margin-bottom: 7px; }
.bar {
    height: 10px;
    border-radius: 999px;
    background: #334155;
    overflow: hidden;
    display: flex;
}
.bar-seg { height: 100%; transition: width .22s ease; }
.bar-seg.passed { background: #22c55e; }
.bar-seg.inprog { background: #f59e0b; }
.bar-seg.simfail { background: #f43f5e; }
.legend { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 10px; font-size: 11.5px; color: #cbd5e1; }
.dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-left: 5px; vertical-align: middle; }

.baskets {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(235px, 1fr));
    gap: 10px;
}
.basket {
    background: #0f172a;
    border: 1px solid #334155;
    border-radius: 10px;
    padding: 10px 12px;
    font-size: 12px;
}
.basket.ok { border-color: rgba(34, 197, 94, 0.45); }
.basket.prog { border-color: rgba(245, 158, 11, 0.45); }
.basket.miss { border-color: rgba(244, 63, 94, 0.65); background: rgba(136, 19, 55, 0.16); }
.basket-title { display: flex; justify-content: space-between; font-weight: 700; margin-bottom: 6px; color: #f8fafc; }
.basket-items { color: #cbd5e1; line-height: 1.7; }

.tabs-bar {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
}
.tablist { display: flex; gap: 6px; flex-wrap: wrap; }
.tab {
    background: #0f172a;
    color: #94a3b8;
    border: 1px solid #334155;
    border-radius: 999px;
    padding: 6px 12px;
    font-size: 12px;
    font-family: inherit;
    cursor: pointer;
    font-weight: 600;
}
.tab.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
.search {
    background: #0f172a;
    color: #f8fafc;
    border: 1px solid #475569;
    border-radius: 9px;
    padding: 6px 12px;
    font-size: 12.5px;
    font-family: inherit;
    min-width: 220px;
}
.search::placeholder { color: #64748b; }

.table-wrap { overflow-x: auto; border: 1px solid #334155; border-radius: 10px; }
table.tbl {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
    background: #0f172a;
    color: #e2e8f0;
}
table.tbl th, table.tbl td {
    padding: 9px 10px;
    border-bottom: 1px solid #1e293b;
    text-align: right;
    vertical-align: middle;
}
table.tbl th {
    background: #1e293b;
    color: #cbd5e1;
    font-weight: 700;
    position: sticky;
    top: 0;
    white-space: nowrap;
}
table.tbl tr:hover td { background: rgba(51, 65, 85, 0.35); }
table.tbl tr.sim-failed td { background: rgba(159, 18, 57, 0.24); }

.pill {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
}
.pill.passed { background: rgba(34,197,94,.18); color: #86efac; border: 1px solid rgba(34,197,94,.4); }
.pill.inprog { background: rgba(245,158,11,.18); color: #fcd34d; border: 1px solid rgba(245,158,11,.45); }
.pill.failed { background: rgba(244,63,94,.2); color: #fda4af; border: 1px solid rgba(244,63,94,.5); }
.pill.never { background: rgba(148,163,184,.16); color: #cbd5e1; border: 1px solid rgba(148,163,184,.35); }
.pill.info { background: rgba(56,189,248,.16); color: #7dd3fc; border: 1px solid rgba(56,189,248,.4); }

.sim-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    user-select: none;
    font-size: 11.5px;
    font-weight: 600;
    color: #fda4af;
}
.sim-toggle input { width: 15px; height: 15px; cursor: pointer; accent-color: #e11d48; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; direction: ltr; display: inline-block; }
.small { font-size: 11px; color: #94a3b8; }
.empty-state { text-align: center; padding: 36px 16px; color: #94a3b8; font-size: 13.5px; line-height: 1.8; }
.src { padding: 2px 9px; border-radius: 999px; border: 1px solid #334155; background: #0f172a; font-size: 11px; }
.src.ok { border-color: rgba(34,197,94,.5); color: #86efac; }
.src.miss { border-color: rgba(244,63,94,.5); color: #fda4af; }
    `;

    // -------------------------------------------------------------------------
    // UI State & Shadow DOM Rendering
    // -------------------------------------------------------------------------
    let shadowRoot = null;
    const uiState = {
        modalOpen: false,
        activeTab: 'remaining',
        search: '',
        busy: false,
        confirmClear: false,
        banner: null, // { type: 'info' | 'ok' | 'warn' | 'err', text: string }
    };

    function ensureHost() {
        let host = document.getElementById(HOST_ID);
        if (!host) {
            host = document.createElement('div');
            host.id = HOST_ID;
            document.body.appendChild(host);
        }
        if (!shadowRoot) {
            shadowRoot = host.shadowRoot || host.attachShadow({ mode: 'open' });
            const style = document.createElement('style');
            style.textContent = SHADOW_CSS;
            shadowRoot.appendChild(style);

            const fabWrap = document.createElement('div');
            fabWrap.id = 'fab-wrap';
            shadowRoot.appendChild(fabWrap);

            const modalWrap = document.createElement('div');
            modalWrap.id = 'modal-wrap';
            shadowRoot.appendChild(modalWrap);
        }
        return shadowRoot;
    }

    function updateFabBadge() {
        if (!shadowRoot) return;
        const fabWrap = shadowRoot.getElementById('fab-wrap');
        if (!fabWrap) return;
        const cache = loadCache();
        const ready = [cache.curriculum, cache.transcript, cache.enroll].filter(Boolean).length;
        const cls = ready === 0 ? 'empty' : ready < 3 ? 'partial' : '';
        fabWrap.innerHTML = `<button class="fab" type="button" id="fab-btn"><span>📊 تحلیل واحدها</span><span class="fab-badge ${cls}">${toFaDigits(ready)}/۳</span></button>`;
        fabWrap.querySelector('#fab-btn')?.addEventListener('click', () => openModal());
    }

    function closeModal() {
        uiState.modalOpen = false;
        uiState.confirmClear = false;
        if (shadowRoot) {
            const modalWrap = shadowRoot.getElementById('modal-wrap');
            if (modalWrap) modalWrap.innerHTML = '';
        }
    }

    function setBanner(type, text, autoClearMs = 0) {
        uiState.banner = text ? { type, text } : null;
        if (uiState.modalOpen) renderModal();
        if (autoClearMs > 0 && text) {
            const stamp = text;
            setTimeout(() => {
                if (uiState.banner && uiState.banner.text === stamp) {
                    uiState.banner = null;
                    if (uiState.modalOpen) renderModal();
                }
            }, autoClearMs);
        }
    }

    function renderRowsForTab(analysis) {
        const q = normSearch(uiState.search);
        const matchSearch = (c) =>
            !q ||
            normSearch(c.name).includes(q) ||
            normSearch(c.code).includes(q) ||
            normSearch(c.type).includes(q) ||
            normSearch(c.box).includes(q) ||
            normSearch(c.exam).includes(q) ||
            normSearch(c.schedule).includes(q);

        if (uiState.activeTab === 'recommended') {
            const list = analysis.recommended.filter((r) => matchSearch(r.course));
            if (!list.length) return `<div class="empty-state">موردی برای نمایش یافت نشد.</div>`;
            return `
<div class="table-wrap"><table class="tbl">
<thead><tr><th>دلیل / دسته</th><th>کد</th><th>نام درس</th><th>نوع</th><th>واحد</th><th>وضعیت پیش‌نیاز</th><th>سبد / توضیحات</th></tr></thead>
<tbody>
${list
    .sort((a, b) => a.priority - b.priority)
    .map(({ category, course: c }) => {
        const preBadge = c.prereqOk
            ? `<span class="pill passed">مجاز</span>`
            : `<span class="pill failed">نیازمند پیش‌نیاز</span>`;
        const preDetail = [
            c.preText ? escapeHtml(c.preText) : '',
            c.lockedByMinCredit ? `حداقل ${toFaDigits(c.minPassCredit)} واحد پاس‌شده` : '',
        ]
            .filter(Boolean)
            .join(' | ');
        return `<tr>
            <td><span class="pill ${c.simFailed || c.status === 'failed_unresolved' ? 'failed' : 'info'}">${escapeHtml(category)}</span></td>
            <td><span class="mono">${escapeHtml(c.code)}</span></td>
            <td><strong>${escapeHtml(c.name)}</strong></td>
            <td>${escapeHtml(c.type)}</td>
            <td>${toFaDigits(formatUnits(c.total))}</td>
            <td>${preBadge}${preDetail ? `<div class="small">${preDetail}</div>` : ''}</td>
            <td class="small">${c.box !== 'ندارد' ? escapeHtml(c.box) : '—'}</td>
        </tr>`;
    })
    .join('')}
</tbody></table></div>`;
        }

        let rows = [];
        switch (uiState.activeTab) {
            case 'remaining':
                rows = analysis.courses.filter((c) => c.status !== 'passed');
                break;
            case 'in_progress':
                rows = analysis.courses.filter((c) => c.status === 'in_progress');
                break;
            case 'fails':
                rows = analysis.courses.filter(
                    (c) => c.status === 'failed_unresolved' || c.priorFails.length > 0 || c.simFailed
                );
                break;
            case 'passed':
                rows = analysis.courses.filter((c) => c.status === 'passed');
                break;
            default:
                rows = analysis.courses;
        }
        rows = rows.filter(matchSearch);

        const order = { failed_unresolved: 0, in_progress: 1, never: 2, passed: 3 };
        rows.sort(
            (a, b) =>
                (order[a.status] ?? 9) - (order[b.status] ?? 9) ||
                a.type.localeCompare(b.type, 'fa') ||
                a.code.localeCompare(b.code)
        );

        if (!rows.length) {
            return `<div class="empty-state">در این تب موردی مطابق جستجو پیدا نشد.</div>`;
        }

        const showSimCol = uiState.activeTab === 'in_progress' || uiState.activeTab === 'remaining';
        return `
<div class="table-wrap"><table class="tbl">
<thead><tr>
    <th>کد</th>
    <th>نام درس</th>
    <th>نوع</th>
    <th>واحد (ت/ع)</th>
    <th>وضعیت</th>
    <th>نمره / سابقه</th>
    ${showSimCol ? `<th>شبیه‌ساز ترم ${toFaDigits(analysis.currentTerm)}</th>` : ''}
    <th>سبد / پیش‌نیاز / برنامه و امتحان</th>
</tr></thead>
<tbody>
${rows
    .map((c) => {
        let badge = '';
        if (c.status === 'passed') badge = `<span class="pill passed">پاس‌شده</span>`;
        else if (c.simFailed) badge = `<span class="pill failed">شبیه‌سازی: افتاده</span>`;
        else if (c.status === 'in_progress') badge = `<span class="pill inprog">در حال گذراندن</span>`;
        else if (c.status === 'failed_unresolved') badge = `<span class="pill failed">افتاده / ناتمام</span>`;
        else badge = `<span class="pill never">اخذنشده</span>`;

        const attemptsTxt = c.attempts.length
            ? c.attempts
                  .map((a) => `ترم ${toFaDigits(a.term)}: ${a.score != null ? toFaDigits(a.score) : escapeHtml(a.raw)}`)
                  .join(' ← ')
            : '—';
        const scoreCell =
            c.finalScore != null && c.status === 'passed'
                ? `<strong>${toFaDigits(c.finalScore)}</strong>${c.priorFails.length > 0 ? `<div class="small">سابقه: ${attemptsTxt}</div>` : ''}`
                : `<span class="small">${attemptsTxt}</span>`;

        const extra = [];
        if (c.box && c.box !== 'ندارد') extra.push(`سبد: ${escapeHtml(c.box)}`);
        if (c.preText) extra.push(`پیش‌نیاز/همنیاز: ${escapeHtml(c.preText)}`);
        if (c.exam) extra.push(`📝 ${escapeHtml(toFaDigits(c.exam))}`);
        if (c.schedule && (uiState.activeTab === 'in_progress' || uiState.activeTab === 'remaining')) {
            extra.push(`🕒 ${escapeHtml(toFaDigits(c.schedule))}`);
        }

        const simCell = showSimCol
            ? c.status === 'in_progress'
                ? `<td><label class="sim-toggle"><input type="checkbox" data-sim-code="${escapeHtml(c.code)}" ${c.simFailed ? 'checked' : ''} /> فرض کن بیفتم</label></td>`
                : `<td class="small">—</td>`
            : '';

        return `<tr class="${c.simFailed ? 'sim-failed' : ''}">
            <td><span class="mono">${escapeHtml(c.code)}</span></td>
            <td><strong>${escapeHtml(c.name)}</strong></td>
            <td>${escapeHtml(c.type)}</td>
            <td>${toFaDigits(formatUnits(c.total))} <span class="small">(${toFaDigits(c.theory)}/${toFaDigits(c.practical)})</span></td>
            <td>${badge}</td>
            <td>${scoreCell}</td>
            ${simCell}
            <td class="small" style="max-width:340px;line-height:1.65;">${extra.length ? extra.join('<br>') : '—'}</td>
        </tr>`;
    })
    .join('')}
</tbody></table></div>`;
    }

    function renderModal() {
        ensureHost();
        const modalWrap = shadowRoot.getElementById('modal-wrap');
        if (!modalWrap) return;

        const cache = loadCache();
        const hasAny = Boolean(cache.curriculum || cache.transcript || cache.enroll);
        const analysis = hasAny ? analyze(cache) : null;

        const srcBadge = (label, obj, count) =>
            `<span class="src ${obj ? 'ok' : 'miss'}">${obj ? '✓' : '✕'} ${label}${obj ? ` (${toFaDigits(count)})` : ''}</span>`;

        const lastSyncIso = cache.transcript?.capturedAt || cache.curriculum?.capturedAt || cache.enroll?.capturedAt;

        let bodyHtml = '';
        if (!hasAny) {
            bodyHtml = `
                <div class="empty-state">
                    <p style="font-size:15px;color:#f8fafc;margin-bottom:8px;">هنوز داده‌ای ذخیره نشده است.</p>
                    <p>روی دکمه <strong>«↻ دریافت و تحلیل خودکار»</strong> کلیک کن تا هر سه بخش (<em>دروس رشته</em>، <em>کارنامه ستونی</em> و <em>چاپ انتخاب واحد</em>) به‌صورت بی‌صدا در پس‌زمینه خوانده شوند—بدون اینکه صفحه فعلی بوستان عوض شود.</p>
                </div>`;
        } else {
            const { totals, meta, reqRows, baskets, counts, simWarnings, currentTerm, termSummaries } = analysis;
            const progPct = totals.required > 0 ? Math.min(100, (totals.passed / totals.required) * 100) : 0;
            const inProgPct =
                totals.required > 0 ? Math.min(100 - progPct, (totals.inProgressKept / totals.required) * 100) : 0;
            const simPct =
                totals.required > 0 ? Math.min(100 - progPct - inProgPct, (totals.simFailed / totals.required) * 100) : 0;
            const nextTermAlert =
                totals.neededNextTerm > 20
                    ? `<div class="banner warn">⚠️ با فرض فعلی، برای ترم بعد <strong>${toFaDigits(formatUnits(totals.neededNextTerm))} واحد</strong> می‌ماند که از سقف عادی ۲۰ واحد بیشتر است (ممکن است نیازمند مجوز ۲۴ واحد ترم آخر یا ترم تابستان باشد).</div>`
                    : '';

            bodyHtml = `
                ${simWarnings.length ? `<div class="banner warn">⚠️ ${simWarnings.map(escapeHtml).join('<br>⚠️ ')}</div>` : ''}
                ${nextTermAlert}

                <div class="kpis">
                    <div class="kpi sky">
                        <div class="kpi-label">کل واحد لازم</div>
                        <div class="kpi-value">${toFaDigits(formatUnits(totals.required))}</div>
                        <div class="kpi-sub">${meta.degree ? escapeHtml(meta.degree) : 'از کارنامه'}</div>
                    </div>
                    <div class="kpi green">
                        <div class="kpi-label">پاس‌شده قطعی</div>
                        <div class="kpi-value">${toFaDigits(formatUnits(totals.passed))}</div>
                        <div class="kpi-sub">${toFaDigits(progPct.toFixed(1))}٪ پیشرفت</div>
                    </div>
                    <div class="kpi amber">
                        <div class="kpi-label">در حال گذراندن (ترم ${toFaDigits(currentTerm)})</div>
                        <div class="kpi-value">${toFaDigits(formatUnits(totals.inProgressKept))}</div>
                        <div class="kpi-sub">${totals.simFailed > 0 ? `(${toFaDigits(formatUnits(totals.simFailed))} واحد افتاده فرض شد)` : `${toFaDigits(counts.in_progress)} درس اخذشده`}</div>
                    </div>
                    <div class="kpi rose">
                        <div class="kpi-label">باقی‌مانده برای ترم بعد</div>
                        <div class="kpi-value">${toFaDigits(formatUnits(totals.neededNextTerm))}</div>
                        <div class="kpi-sub">${totals.simFailed > 0 ? 'با احتساب افتادن‌های شبیه‌سازی‌شده' : 'اگر همه دروس ترم جاری پاس شوند'}</div>
                    </div>
                    <div class="kpi">
                        <div class="kpi-label">جمع «واحد پاس‌نشده»</div>
                        <div class="kpi-value">${toFaDigits(formatUnits(totals.notPassed))}</div>
                        <div class="kpi-sub">مطابق شمارنده تسویه‌حساب بوستان</div>
                    </div>
                    <div class="kpi">
                        <div class="kpi-label">معدل کل / سنوات</div>
                        <div class="kpi-value">${typeof meta.gpa === 'number' ? toFaDigits(meta.gpa.toFixed(2)) : '—'}</div>
                        <div class="kpi-sub">${meta.termsCount != null ? `${toFaDigits(meta.termsCount)} ترم گذرانده` : ''}${meta.failedUnits != null ? ` • ${toFaDigits(meta.failedUnits)} ردشده` : ''}</div>
                    </div>
                </div>

                <div class="card">
                    <h3>پیشرفت کلی تا فارغ‌التحصیلی</h3>
                    <div class="bar" style="height:14px;">
                        <div class="bar-seg passed" style="width:${progPct.toFixed(2)}%"></div>
                        <div class="bar-seg inprog" style="width:${inProgPct.toFixed(2)}%"></div>
                        <div class="bar-seg simfail" style="width:${simPct.toFixed(2)}%"></div>
                    </div>
                    <div class="legend">
                        <span><span class="dot" style="background:#22c55e;"></span>پاس‌شده (${toFaDigits(formatUnits(totals.passed))})</span>
                        <span><span class="dot" style="background:#f59e0b;"></span>در حال گذراندن (${toFaDigits(formatUnits(totals.inProgressKept))})</span>
                        ${totals.simFailed > 0 ? `<span><span class="dot" style="background:#f43f5e;"></span>شبیه‌سازی افتاده (${toFaDigits(formatUnits(totals.simFailed))})</span>` : ''}
                        <span><span class="dot" style="background:#334155;"></span>اخذنشده (${toFaDigits(formatUnits(Math.max(0, totals.required - totals.passed - totals.inProgressRaw)))})</span>
                    </div>
                </div>

                ${
                    reqRows.length
                        ? `<div class="card">
                            <h3>وضعیت به تفکیک نوع واحد</h3>
                            <div class="req-grid">
                                ${reqRows
                                    .filter((r) => r.required > 0 || r.passed > 0 || r.inProgress > 0)
                                    .map((r) => {
                                        const denom = Math.max(r.required, r.passed + r.inProgress + r.simFailed, 1);
                                        const p = (r.passed / denom) * 100;
                                        const ip = (r.inProgress / denom) * 100;
                                        const sf = (r.simFailed / denom) * 100;
                                        const done = r.stillNeededToTake === 0;
                                        return `<div class="req-item">
                                            <div class="req-head">
                                                <strong>${escapeHtml(r.type)}</strong>
                                                <span style="color:${done ? '#4ade80' : '#fda4af'};font-weight:700;">
                                                    ${done ? '✓ کامل (با این ترم)' : `${toFaDigits(formatUnits(r.stillNeededToTake))} واحد مانده`}
                                                </span>
                                            </div>
                                            <div class="bar">
                                                <div class="bar-seg passed" style="width:${p.toFixed(1)}%"></div>
                                                <div class="bar-seg inprog" style="width:${ip.toFixed(1)}%"></div>
                                                <div class="bar-seg simfail" style="width:${sf.toFixed(1)}%"></div>
                                            </div>
                                            <div class="small" style="margin-top:6px;">
                                                پاس: ${toFaDigits(formatUnits(r.passed))} | ترم جاری: ${toFaDigits(formatUnits(r.inProgress))}${r.simFailed ? ` | افتاده فرضی: ${toFaDigits(formatUnits(r.simFailed))}` : ''} | لازم: ${toFaDigits(formatUnits(r.required))}
                                            </div>
                                        </div>`;
                                    })
                                    .join('')}
                            </div>
                        </div>`
                        : ''
                }

                ${
                    baskets.length
                        ? `<div class="card">
                            <h3>وضعیت سبدهای درسی (عمومی)</h3>
                            <div class="baskets">
                                ${baskets
                                    .map((b) => {
                                        const cls = b.hasPassed ? 'ok' : b.hasInProg ? 'prog' : b.isOptionalType ? '' : 'miss';
                                        const lbl = b.hasPassed
                                            ? '✓ تکمیل‌شده'
                                            : b.hasInProg
                                            ? '⏳ در حال گذراندن'
                                            : b.isOptionalType
                                            ? 'اختیاری (۰ واحد لازم)'
                                            : '⚠ نیاز به اخذ ۱ درس';
                                        return `<div class="basket ${cls}">
                                            <div class="basket-title"><span>${escapeHtml(b.name)}</span><span>${lbl}</span></div>
                                            <div class="basket-items">${b.items
                                                .map(
                                                    (i) =>
                                                        `${i.status === 'passed' ? '✅ ' : i.status === 'in_progress' ? '🟡 ' : '▫️ '}${escapeHtml(i.name)} (${escapeHtml(i.code)})`
                                                )
                                                .join('<br>')}</div>
                                        </div>`;
                                    })
                                    .join('')}
                            </div>
                        </div>`
                        : ''
                }

                ${
                    termSummaries.length
                        ? `<div class="card">
                            <h3>روند ترم‌ها</h3>
                            <div class="table-wrap"><table class="tbl">
                                <thead><tr><th>ترم</th><th>وضعیت</th><th>انتخابی ترم</th><th>قبولی ترم</th><th>معدل ترم</th><th>قبولی کل</th><th>معدل کل</th></tr></thead>
                                <tbody>
                                    ${termSummaries
                                        .map(
                                            (ts) => `<tr>
                                                <td><strong>${toFaDigits(ts.term)}</strong></td>
                                                <td class="small">${escapeHtml(ts.status || '—')}</td>
                                                <td>${ts.selected != null ? toFaDigits(ts.selected) : '—'}</td>
                                                <td>${ts.passed != null ? toFaDigits(ts.passed) : '—'}</td>
                                                <td><strong>${typeof ts.gpa === 'number' ? toFaDigits(ts.gpa.toFixed(2)) : '—'}</strong></td>
                                                <td>${ts.cumPassed != null ? toFaDigits(ts.cumPassed) : '—'}</td>
                                                <td><strong>${typeof ts.cumGpa === 'number' ? toFaDigits(ts.cumGpa.toFixed(2)) : '—'}</strong></td>
                                            </tr>`
                                        )
                                        .join('')}
                                </tbody>
                            </table></div>
                        </div>`
                        : ''
                }

                <div class="card">
                    <div class="tabs-bar">
                        <div class="tablist">
                            <button class="tab ${uiState.activeTab === 'remaining' ? 'active' : ''}" data-tab="remaining">همه پاس‌نشده‌ها (${toFaDigits(counts.in_progress + counts.failed_unresolved + counts.never)})</button>
                            <button class="tab ${uiState.activeTab === 'in_progress' ? 'active' : ''}" data-tab="in_progress">ترم ${toFaDigits(currentTerm)} / شبیه‌ساز (${toFaDigits(counts.in_progress)})</button>
                            <button class="tab ${uiState.activeTab === 'recommended' ? 'active' : ''}" data-tab="recommended">پیشنهاد ترم بعد (${toFaDigits(analysis.recommended.length)})</button>
                            <button class="tab ${uiState.activeTab === 'fails' ? 'active' : ''}" data-tab="fails">افتاده و سابقه رد (${toFaDigits(counts.fails_tab)})</button>
                            <button class="tab ${uiState.activeTab === 'passed' ? 'active' : ''}" data-tab="passed">پاس‌شده‌ها (${toFaDigits(counts.passed)})</button>
                            <button class="tab ${uiState.activeTab === 'all' ? 'active' : ''}" data-tab="all">همه (${toFaDigits(counts.total)})</button>
                        </div>
                        <input class="search" id="search-input" type="search" placeholder="جستجوی نام، کد، سبد یا امتحان..." value="${escapeHtml(uiState.search)}" />
                    </div>
                    ${renderRowsForTab(analysis)}
                </div>
            `;
        }

        const clearBtnHtml = uiState.confirmClear
            ? `<button class="btn danger-confirm" id="btn-clear-confirm">تأیید پاک‌کردن همه داده‌ها؟</button><button class="btn" id="btn-clear-cancel">انصراف</button>`
            : `<button class="btn danger" id="btn-clear" ${uiState.busy || !hasAny ? 'disabled' : ''}>🗑 پاک‌کردن داده‌ها</button>`;

        modalWrap.innerHTML = `
<div class="overlay" id="overlay">
    <div class="dialog" role="dialog" aria-modal="true">
        <div class="header">
            <div>
                <h2 class="title">تحلیلگر هوشمند دروس و کارنامه بوستان <span class="small" style="font-weight:500;">v2.0</span></h2>
                <div class="subtitle">
                    ${analysis?.meta?.major ? `<span>${escapeHtml(analysis.meta.major)}</span><span>•</span>` : ''}
                    ${srcBadge('دروس رشته', cache.curriculum, cache.curriculum?.rows?.length || 0)}
                    ${srcBadge('کارنامه ستونی', cache.transcript, cache.transcript?.rows?.length || 0)}
                    ${srcBadge('انتخاب واحد جاری', cache.enroll, cache.enroll?.rows?.length || 0)}
                    ${lastSyncIso ? `<span class="small">بروزرسانی: ${escapeHtml(formatTimeFa(lastSyncIso))}</span>` : ''}
                </div>
            </div>
            <div class="actions">
                <button class="btn primary" id="btn-fetch" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '⏳ در حال دریافت...' : '↻ دریافت و تحلیل خودکار'}</button>
                ${analysis ? `<button class="btn" id="btn-copy">کپی خلاصه</button>` : ''}
                ${analysis ? `<button class="btn" id="btn-json">خروجی JSON</button>` : ''}
                ${analysis && cache.simFailed?.length ? `<button class="btn" id="btn-reset-sim">ریست شبیه‌ساز</button>` : ''}
                ${clearBtnHtml}
                <button class="btn" id="btn-close">بستن ✕</button>
            </div>
        </div>
        <div class="body">
            ${uiState.banner ? `<div class="banner ${uiState.banner.type}">${escapeHtml(uiState.banner.text)}</div>` : ''}
            ${bodyHtml}
        </div>
    </div>
</div>`;

        // Bind events inside Shadow DOM
        modalWrap.querySelector('#overlay')?.addEventListener('click', (e) => {
            if (e.target.id === 'overlay') closeModal();
        });
        modalWrap.querySelector('#btn-close')?.addEventListener('click', closeModal);
        modalWrap.querySelector('#btn-fetch')?.addEventListener('click', runSync);

        modalWrap.querySelector('#btn-copy')?.addEventListener('click', async () => {
            const md = buildMarkdownSummary(analyze(loadCache()));
            try {
                await navigator.clipboard.writeText(md);
                setBanner('ok', 'خلاصه گزارش با موفقیت در کلیپ‌بورد کپی شد.', 3000);
            } catch {
                setBanner('warn', 'دسترسی کلیپ‌بورد مسدود بود؛ خروجی در کنسول چاپ شد.', 3500);
                console.log(md);
            }
        });

        modalWrap.querySelector('#btn-json')?.addEventListener('click', () => {
            const c = loadCache();
            downloadJson(c, analyze(c));
            setBanner('ok', 'فایل JSON ذخیره شد.', 2500);
        });

        modalWrap.querySelector('#btn-reset-sim')?.addEventListener('click', () => {
            const c = loadCache();
            c.simFailed = [];
            saveCache(c);
            renderModal();
        });

        modalWrap.querySelector('#btn-clear')?.addEventListener('click', () => {
            uiState.confirmClear = true;
            renderModal();
        });
        modalWrap.querySelector('#btn-clear-cancel')?.addEventListener('click', () => {
            uiState.confirmClear = false;
            renderModal();
        });
        modalWrap.querySelector('#btn-clear-confirm')?.addEventListener('click', () => {
            clearAllCache();
            uiState.confirmClear = false;
            uiState.search = '';
            uiState.activeTab = 'remaining';
            updateFabBadge();
            setBanner('ok', 'همه داده‌های ذخیره‌شده و شبیه‌ساز پاک شدند. هر وقت خواستی «دریافت و تحلیل خودکار» را بزن.', 4500);
        });

        modalWrap.querySelectorAll('[data-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                uiState.activeTab = btn.getAttribute('data-tab');
                renderModal();
            });
        });

        const searchEl = modalWrap.querySelector('#search-input');
        if (searchEl) {
            searchEl.addEventListener('input', (e) => {
                uiState.search = e.target.value;
                const pos = e.target.selectionStart;
                renderModal();
                const nextInput = shadowRoot.getElementById('modal-wrap')?.querySelector('#search-input');
                if (nextInput) {
                    nextInput.focus();
                    try {
                        nextInput.setSelectionRange(pos, pos);
                    } catch {
                        // ignore
                    }
                }
            });
        }

        modalWrap.querySelectorAll('[data-sim-code]').forEach((chk) => {
            chk.addEventListener('change', (e) => {
                const code = e.target.getAttribute('data-sim-code');
                const c = loadCache();
                const set = new Set(c.simFailed || []);
                if (e.target.checked) set.add(code);
                else set.delete(code);
                c.simFailed = Array.from(set);
                saveCache(c);
                renderModal();
            });
        });
    }

    async function runSync() {
        if (uiState.busy) return;
        uiState.busy = true;
        uiState.confirmClear = false;
        setBanner('info', 'در حال دریافت بی‌صدا از بوستان...');
        try {
            const { errors } = await fetchAllFromBustan((msg) => setBanner('info', msg));
            if (errors.length) {
                setBanner('warn', `دریافت با چند خطای جزئی انجام شد: ${errors.join(' | ')}`);
            } else {
                setBanner('ok', 'هر ۳ بخش (دروس رشته، کارنامه ستونی و انتخاب واحد) با موفقیت دریافت و تحلیل شد.', 4000);
            }
        } catch (err) {
            setBanner('err', `خطا در دریافت اطلاعات: ${err.message || err}`);
        } finally {
            uiState.busy = false;
            updateFabBadge();
            if (uiState.modalOpen) renderModal();
        }
    }

    function openModal() {
        uiState.modalOpen = true;
        uiState.confirmClear = false;
        tryPassiveCapture();
        renderModal();

        // Best UX: if any of the 3 sources is missing on open, auto-fetch silently right away!
        const c = loadCache();
        if ((!c.curriculum || !c.transcript || !c.enroll) && !uiState.busy) {
            runSync();
        }
    }

    // -------------------------------------------------------------------------
    // Init + MutationObserver for passive capture
    // -------------------------------------------------------------------------
    function init() {
        // Only activate on logged-in Bustan pages that have sidebar or #divContainer
        if (!document.querySelector('ul.sidebar-menu') && !document.getElementById('divContainer')) {
            return;
        }
        cleanupLegacyStorage();
        ensureHost();
        updateFabBadge();
        tryPassiveCapture();

        const container = document.getElementById('divContainer') || document.body;
        let timer = null;
        const obs = new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                tryPassiveCapture();
            }, 400);
        });
        obs.observe(container, { childList: true, subtree: true });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && uiState.modalOpen) closeModal();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
