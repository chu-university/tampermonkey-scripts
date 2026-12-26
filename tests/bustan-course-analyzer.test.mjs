import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// ---------------------------------------------------------------------------
// Minimal DOM implementation (enough to test real querySelector/children/attrs)
// ---------------------------------------------------------------------------
class NodeEl {
    constructor(tag, attrs = {}, text = '') {
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.children = [];
        this._text = text;
        this.parentElement = null;
    }
    append(...kids) {
        for (const k of kids) {
            k.parentElement = this;
            this.children.push(k);
        }
        return this;
    }
    getAttribute(name) {
        return name in this.attrs ? this.attrs[name] : null;
    }
    hasAttribute(name) {
        return name in this.attrs;
    }
    get id() {
        return this.attrs.id || '';
    }
    get className() {
        return this.attrs.class || '';
    }
    get textContent() {
        if (!this.children.length) return this._text;
        return this._text + this.children.map((c) => c.textContent).join(' ');
    }
    matchesSingle(sel) {
        sel = sel.trim();
        if (sel.startsWith('#')) return this.id === sel.slice(1);
        const parts = sel.split('.');
        const tag = parts[0];
        const classes = parts.slice(1);
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        const myClasses = this.className.split(/\s+/).filter(Boolean);
        return classes.every((c) => myClasses.includes(c));
    }
    querySelectorAll(selector) {
        const groups = selector.split(',').map((s) => s.trim());
        const out = [];
        const walk = (node, ancestors) => {
            for (const c of node.children) {
                for (const g of groups) {
                    const tokens = g.split(/\s+/).filter(Boolean);
                    const last = tokens[tokens.length - 1];
                    if (c.matchesSingle(last)) {
                        if (tokens.length === 1) {
                            out.push(c);
                            break;
                        }
                        // Check simple ancestor chain
                        let idx = tokens.length - 2;
                        for (let a = ancestors.length - 1; a >= 0 && idx >= 0; a--) {
                            if (ancestors[a].matchesSingle(tokens[idx])) idx--;
                        }
                        if (idx < 0) {
                            out.push(c);
                            break;
                        }
                    }
                }
                walk(c, [...ancestors, c]);
            }
        };
        walk(this, [this]);
        return out;
    }
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }
}

const el = (tag, attrs, text = '') => new NodeEl(tag, attrs, text);
const tr = (cells, attrs = {}) => {
    const row = el('tr', attrs);
    for (const c of cells) {
        row.append(c instanceof NodeEl ? c : el('td', {}, String(c)));
    }
    return row;
};
const tbl = (rows, attrs = {}) => {
    const t = el('table', attrs);
    const tb = el('tbody');
    rows.forEach((r) => tb.append(r));
    t.append(tb);
    return t;
};

// Load the real userscript via test hook
const code = fs.readFileSync(new URL('../scripts/bustan-course-analyzer.user.js', import.meta.url), 'utf8');
let api = null;
const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Boolean,
    RegExp,
    JSON,
    URLSearchParams,
    globalThis: {},
};
sandbox.globalThis.__BUSTAN_ANALYZER_TEST_HOOK__ = (exported) => {
    api = exported;
};
vm.runInNewContext(code, sandbox);
assert.ok(api, 'Expected test hook to export userscript functions');

// ---------------------------------------------------------------------------
// Test 1: Normalization (Bug #1 regression)
// ---------------------------------------------------------------------------
assert.equal(api.normKey('StandardCode'), 'standardcode');
assert.equal(api.normKey('CourseName'), 'coursename');
assert.equal(api.normKey('آخرین‌نمره'), 'آخریننمره');
assert.equal(api.normText('null'), '');
assert.equal(api.parseNum('null'), null);
assert.equal(api.parseNum('۱۵.۵۶'), 15.56);

// ---------------------------------------------------------------------------
// Test 2: Curriculum DOM fallback with mixed-case data-field & literal "null"
// ---------------------------------------------------------------------------
const gridDoc = el('div');
const grid = el('div', { id: 'Grid' });
const thead = el('thead');
const hrow = el('tr');
[
    ['CourseName', 'درس'],
    ['LastScore', 'آخرین‌نمره'],
    ['StandardCode', 'کداستاندارد'],
    ['CourseTypeName', 'نوع‌درس'],
    ['TheoryCredit', 'واحدتئوری'],
    ['WorkshopCredit', 'واحدعملی'],
    ['PreCourseNames', 'پیش‌نیازها'],
    ['PreCourseIDs', 'کدپیش‌نیازها'],
    ['CourseBoxName', 'سبددرسی'],
    ['MinimumPassedCredit', 'حداقل‌واحدپاس‌شده'],
    ['SuggestedPassedSemester', 'ترم‌پیشنهادی'],
].forEach(([field, title]) => hrow.append(el('th', { class: 'k-header', 'data-field': field }, title)));
thead.append(hrow);
const tbody = el('tbody');
tbody.append(
    tr(
        ['برنامه‌نويسي سيستمي', '15', '705012', 'تخصصي', '2', '1', 'پ:رياضي گسسته | ه:كارگاه سيستم‌‌عامل', 'پ:705005|ه:705017', 'ندارد', 'null', '2'],
        { class: 'k-master-row' }
    ),
    tr(['تفسير موضوعي قرآن', 'null', '9116', 'عمومي', '2', '0', 'null', 'null', 'سبد يک درس 05', 'null', 'null'], { class: 'k-master-row' })
);
grid.append(el('table').append(thead, tbody));
gridDoc.append(grid);

const domCurr = api.parseCurriculumDoc(gridDoc, null);
assert.ok(domCurr, 'parseCurriculumDoc should succeed without jQuery (DOM fallback)');
assert.equal(domCurr.rows.length, 2);
assert.equal(domCurr.rows[0].code, '705012');
assert.equal(domCurr.rows[0].lastScore, 15);
assert.deepEqual(JSON.parse(JSON.stringify(domCurr.rows[0].preCodes)), [
    { code: '705005', type: 'pre' },
    { code: '705017', type: 'co' },
]);
assert.equal(domCurr.rows[1].lastScore, null);
assert.equal(domCurr.rows[1].preText, '');
assert.equal(domCurr.rows[1].box, 'سبد یک درس 05');

// Verify loading mask blocks premature passive capture
grid.append(el('div', { class: 'k-loading-mask' }));
assert.equal(api.parseCurriculumDoc(gridDoc, null), null, 'Should return null while .k-loading-mask is active');

// ---------------------------------------------------------------------------
// Test 3: Curriculum JSON parser (background GetDataSource payload)
// ---------------------------------------------------------------------------
const currJson = api.parseCurriculumItems([
    { StandardCode: '705007', CourseName: 'هوش مصنوعي', CourseTypeName: 'تخصصي', TheoryCredit: 3, WorkshopCredit: 0, Credit: 3, PreCourseNames: 'پ:طراحي الگوريتم', PreCourseIDs: 'پ:705013', CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '705008', CourseName: 'آزمايشگاه هوش مصنوعي', CourseTypeName: 'تخصصي', TheoryCredit: 0, WorkshopCredit: 1, Credit: 1, PreCourseNames: 'ه:هوش مصنوعي', PreCourseIDs: 'ه:705007', CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '705019', CourseName: 'امنيت اطلاعات', CourseTypeName: 'تخصصي', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, PreCourseNames: 'پ:مهندسي اينترنت', PreCourseIDs: 'پ:705016', CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '705023', CourseName: 'كارآموزي', CourseTypeName: 'كارآموزي', TheoryCredit: 0, WorkshopCredit: 2, Credit: 2, MinimumPassedCredit: 44, CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '705024', CourseName: 'پروژه', CourseTypeName: 'پروژه', TheoryCredit: 0, WorkshopCredit: 3, Credit: 3, MinimumPassedCredit: 44, CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '705029', CourseName: 'داده‌كاوي', CourseTypeName: 'اختياري', TheoryCredit: 2, WorkshopCredit: 1, Credit: 3, PreCourseNames: 'پ:آمار و احتمالات', PreCourseIDs: 'پ:9997508', CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '705025', CourseName: 'پردازش تصوير كاربردي', CourseTypeName: 'اختياري', TheoryCredit: 2, WorkshopCredit: 1, Credit: 3, CourseBoxName: 'ندارد', LastScore: null, ScoreTypeID: 0, ScoreSemesterID: 0 },
    { StandardCode: '9123', CourseName: 'ورزش 1', CourseTypeName: 'عمومي', TheoryCredit: 0, WorkshopCredit: 1, Credit: 1, CourseBoxName: 'سبد يک درس 02', LastScore: null, ScoreTypeID: 255, ScoreSemesterID: 170 },
    { StandardCode: '9116', CourseName: 'تفسير موضوعي قرآن', CourseTypeName: 'عمومي', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, CourseBoxName: 'سبد يک درس 05', LastScore: null, ScoreTypeID: 0, ScoreSemesterID: 0 },
    { StandardCode: '9117', CourseName: 'تفسير موضوعي نهج البلاغه', CourseTypeName: 'عمومي', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, CourseBoxName: 'سبد يک درس 05', LastScore: null, ScoreTypeID: 0, ScoreSemesterID: 0 },
    { StandardCode: '9103', CourseName: 'انديشه اسلامي(2)', CourseTypeName: 'عمومي', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, CourseBoxName: 'سبد يک درس 01', LastScore: 10, ScoreTypeID: 1, ScoreSemesterID: 164 },
    { StandardCode: '9110', CourseName: 'انقلاب اسلامي ايران', CourseTypeName: 'عمومي', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, CourseBoxName: 'سبد يک درس 03', LastScore: 14, ScoreTypeID: 1, ScoreSemesterID: 165 },
    { StandardCode: '9114', CourseName: 'تاريخ تحليلي صدر اسلام', CourseTypeName: 'عمومي', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, CourseBoxName: 'سبد يک درس 04', LastScore: 18, ScoreTypeID: 1, ScoreSemesterID: 168 },
    { StandardCode: '9140', CourseName: 'مكتب شهيد سليماني', CourseTypeName: 'عمومي اختياري', TheoryCredit: 2, WorkshopCredit: 0, Credit: 2, CourseBoxName: 'سبد يک درس 06', LastScore: null, ScoreTypeID: 0, ScoreSemesterID: 0 },
]);
assert.equal(currJson.rows.length, 14);

// ---------------------------------------------------------------------------
// Test 4: Transcript with NESTED tables[3..5] inside tables[2] (Bugs #2 & #3!)
// ---------------------------------------------------------------------------
const transDoc = el('div');
const wb = el('div', { id: 'studentWorkbookPrintArea' });

const t1Meta = tbl([
    tr(['نیمسال ورود:', '031', 'واحد گذرانده کل:', '48', 'امتیاز کل:', '777.75']),
    tr(['مقطع:', 'كارشناسي ناپيوسته', 'واحد رد شده کل:', '2', 'معدل کل:', '15.56']),
    tr(['رشته:', 'مهندسي حرفه اي كامپيوتر نرم‌افزار*705', 'سنوات گذرانده کل:', '5', 'تعداد نیمسال مشروط کل:', '0']),
]);

const t3Totals = tbl([
    tr(['ترمهای مشروطی', 'انتخابی کل', 'موثر کل', 'قبولی کل', 'نمرات کل', 'معدل کل']),
    tr(['0', '72', '50', '48', '777.75', '15.56']),
]);

const t4Reqs = tbl([
    tr(['نوع‌واحد', 'حداقل', 'پاس شده', 'توضیحات']),
    tr(['عمومي', '9', '6', '⚠']),
    tr(['پايه', '6', '6', '']),
    tr(['تخصصي', '42', '36', '⚠']),
    tr(['اختياري', '6', '0', '⚠']),
    tr(['جبراني', '0', '0', '']),
    tr(['عمومي اختياري', '0', '0', '']),
    tr(['پروژه', '3', '0', '⚠']),
    tr(['كارآموزي', '2', '0', '⚠']),
]);

const t5Terms = tbl([
    tr(['وضعیت ترم', 'عادي', 'عادي', 'عادي', 'عادي', 'ترم مجوز كميسيون مركز']),
    tr(['انتخابی ترم', '14', '17', '12', '14', '15']),
    tr(['موثر ترم', '14', '17', '12', '14', '15']),
    tr(['قبولي ترم', '12', '12', '12', '12', '0']),
    tr(['معدل ترم', '12.88', '12.38', '18.88', '15.46', '0.00']),
    tr(['انتخابی کل', '14', '31', '43', '57', '72']),
    tr(['موثر کل', '12', '24', '36', '50', '50']),
    tr(['قبولي کل', '12', '24', '36', '48', '48']),
    tr(['معدل کل', '13.69', '13.95', '15.59', '15.56', '15.56']),
]);

const nestedWrapperRow = el('tr');
nestedWrapperRow.append(el('td', { colspan: '5' }).append(t3Totals, t4Reqs));
nestedWrapperRow.append(el('td', { colspan: '17' }).append(t5Terms));

const t2Main = tbl([
    tr(['ردیف', 'کد درس', 'نام درس', 'نوع', 'تعداد واحد', 'تئوري', 'عملي', 'نمره', 'وضعیت', 'ترم 031', 'ترم 032', 'ترم 041', 'ترم 042', 'ترم 051']),
    tr(['1', '705005', 'رياضي گسسته', 'تخص', '2.0', '2.0', '0.0', '16.50', '', '8.00', '8.00', '16.50', '', '']),
    tr(['2', '9103', 'انديشه اسلامي(2)', 'عمو', '2.0', '2.0', '0.0', '10.00', '', '10.00', '', '', '', '']),
    tr(['3', '9110', 'انقلاب اسلامي ايران', 'عمو', '2.0', '2.0', '0.0', '14.00', '', '', '14.00', '', '', '']),
    tr(['4', '9114', 'تاريخ تحليلي صدر اسلام', 'عمو', '2.0', '2.0', '0.0', '18.00', '', '', '', '', '18.00', '']),
    tr(['5', '705019', 'امنيت اطلاعات', 'تخص', '2.0', '2.0', '0.0', '0.00', 'ناتمام', '', '', '', '0.00', '0.00']),
    tr(['6', '705007', 'هوش مصنوعي', 'تخص', '3.0', '3.0', '0.0', '0.00', 'ناتمام', '', '', '', '', '0.00']),
    tr(['7', '705008', 'آزمايشگاه هوش مصنوعي', 'تخص', '1.0', '0.0', '1.0', '0.00', 'ناتمام', '', '', '', '', '0.00']),
    tr(['8', '705024', 'پروژه', 'پرو', '3.0', '0.0', '3.0', '0.00', 'ناتمام', '', '', '', '', '0.00']),
    tr(['9', '705029', 'داده‌كاوي', 'اخت', '3.0', '2.0', '1.0', '0.00', 'ناتمام', '', '', '', '', '0.00']),
    tr(['10', '705023', 'كارآموزي', 'کار', '2.0', '0.0', '2.0', '0.00', 'ناتمام', '', '', '', '', '0.00']),
    tr(['11', '9123', 'ورزش 1', 'عمو', '1.0', '0.0', '1.0', '0.00', 'ناتمام', '', '', '', '', '0.00']),
    nestedWrapperRow,
]);

wb.append(el('table'), t1Meta, t2Main);
transDoc.append(wb);

const trans = api.parseTranscriptDoc(transDoc);
assert.ok(trans, 'parseTranscriptDoc should succeed');
assert.equal(trans.meta.gpa, 15.56, 'GPA must be 15.56 (NOT 13.69 from tables[5]!)');
assert.equal(trans.meta.passedUnits, 48);
assert.equal(trans.meta.failedUnits, 2);
assert.equal(trans.requirements.length, 8, 'Must parse exactly 8 rows from nested tables[4]');
assert.equal(trans.requirements.reduce((s, r) => s + r.required, 0), 68);
assert.equal(trans.requirements.reduce((s, r) => s + r.passed, 0), 48);
assert.equal(trans.termSummaries.length, 5);
assert.equal(trans.termSummaries[4].term, '051');
assert.equal(trans.termSummaries[4].selected, 15);
assert.equal(trans.termSummaries[4].cumGpa, 15.56);

// ---------------------------------------------------------------------------
// Test 5: Enroll parser with spacer rows & 'ساعت' inside آزمون (Bug #4!)
// ---------------------------------------------------------------------------
const enrollDoc = el('div');
const enArea = el('div', { id: 'studentEnrollPrintArea' });
const enMeta = tbl([
    tr(['نيمسال انتخاب واحد:', 'ترم اول 1405 - 051']),
]);
const enCourses = tbl([
    tr(['درس', 'کداستاندارد', 'واحدتئوری', 'واحدعملی', 'واحد']),
    tr([el('td', { colspan: '5' }, '')]),
    tr([el('td', { colspan: '5' }, '')]),
    tr(['آزمايشگاه هوش مصنوعي', '705008', '0.0', '1.0', '1.0']),
    tr([el('td', { colspan: '5' }, 'گروه‌درسي‌:1705303 - شنبه16:00تا19:00 [سايت كامپيوتر 111]')]),
    tr([el('td', { colspan: '5' }, 'آزمون:طبق اعلام مدرس ساعت - - مدت مشخص نشده - محل: مشخص نشده')]),
    tr(['امنيت اطلاعات', '705019', '2.0', '0.0', '2.0']),
    tr([el('td', { colspan: '5' }, 'گروه‌درسي‌:1705401 - دوشنبه13:00تا15:00 [كلاس 601]')]),
    tr([el('td', { colspan: '5' }, 'آزمون:1405/10/21 ساعت 10:30 - مدت مشخص نشده')]),
]);
enArea.append(enMeta, enCourses);
enrollDoc.append(enArea);

const enroll = api.parseEnrollDoc(enrollDoc, '');
assert.ok(enroll, 'parseEnrollDoc should succeed');
assert.equal(enroll.term, '051');
assert.equal(enroll.rows.length, 2);
assert.ok(enroll.rows[0].schedule.startsWith('گروهدرسی') || enroll.rows[0].schedule.startsWith('گروه‌درسی') || enroll.rows[0].schedule.startsWith('گروه درسی'), `Expected schedule to start with گروه, got: ${enroll.rows[0].schedule}`);
assert.ok(enroll.rows[0].exam.startsWith('آزمون:'), `Expected exam to start with آزمون:, got: ${enroll.rows[0].exam}`);
assert.ok(enroll.rows[1].exam.includes('1405/10/21'), 'Exam date should be preserved');

// ---------------------------------------------------------------------------
// Test 6: Full analyze() + Basket 05 + Term-6 Failure Simulator
// ---------------------------------------------------------------------------
const baseAnalysis = api.analyze({ curriculum: currJson, transcript: trans, enroll, simFailed: [] });
assert.equal(baseAnalysis.totals.required, 68);
assert.equal(baseAnalysis.totals.passed, 48);
assert.equal(baseAnalysis.totals.inProgressRaw, 15);
assert.equal(baseAnalysis.totals.neededNextTerm, 5);
assert.equal(baseAnalysis.totals.notPassed, 20);

const basket05 = baseAnalysis.baskets.find((b) => b.name.includes('05'));
assert.ok(basket05 && basket05.needsOne, 'Basket 05 must be flagged as needing 1 course');
const basket06 = baseAnalysis.baskets.find((b) => b.name.includes('06'));
assert.ok(basket06 && basket06.isOptionalType && !basket06.needsOne, 'Basket 06 is optional (0 units required)');

// Simulate failing AI (705007, 3u): neededNextTerm 5 -> 8 + corequisite warning for 705008!
const simAnalysis = api.analyze({ curriculum: currJson, transcript: trans, enroll, simFailed: ['705007'] });
assert.equal(simAnalysis.totals.neededNextTerm, 8);
assert.equal(simAnalysis.totals.simFailed, 3);
assert.equal(simAnalysis.simWarnings.length, 1, 'Must warn about corequisite 705008');

// Regression test: partial cache (curriculum only, transcript=null, enroll=null) must NOT leave meta fields undefined
const partialAnalysis = api.analyze({ curriculum: currJson, transcript: null, enroll: null, simFailed: [] });
assert.equal(partialAnalysis.meta.gpa, null);
assert.equal(partialAnalysis.meta.termsCount, null);
assert.equal(partialAnalysis.meta.failedUnits, null);
assert.ok(partialAnalysis.courses.length === 14);

console.log('ALL_TESTS_PASSED', {
    required: baseAnalysis.totals.required,
    passed: baseAnalysis.totals.passed,
    inProgress: baseAnalysis.totals.inProgressRaw,
    neededNextTerm: baseAnalysis.totals.neededNextTerm,
    notPassed: baseAnalysis.totals.notPassed,
    gpa: trans.meta.gpa,
    simNeededWithFail705007: simAnalysis.totals.neededNextTerm,
    simWarnings: simAnalysis.simWarnings.length,
});
