/*
 * Work in Prospects — deal rules shared by the page (<script src="./rules.js">) and the server (board.mjs).
 *   1. Qualification: a prospect is Qualified once it has an intent call date and a Brief link.
 *      Only Qualified prospects can leave the entry stage (New) for an active stage.
 *   2. Probability lives inside each prospect and is worked out from what is filled in (never set by hand):
 *      10% intent call + Brief → 50% engagement + differentiator → 75% competitors → 90% decision, script, budget,
 *      confirmation → 100% signed Contract. Each level needs every level below it.
 *   3. The Won stage needs 100%.
 *   4. Only the people assigned to a deal, its creator or Master can change it; anyone signed in can post updates.
 * Exposes globalThis.AtomRules.
 */
(function (root) {
  'use strict';

  var PROBS = [
    { key: 'p10', pct: 10, label: '10%', name: 'Requirement', need: 'There is a requirement and a conversation has happened.' },
    { key: 'p50', pct: 50, label: '50%', name: 'Engaged', need: 'The client is investing time in the deal.' },
    { key: 'p75', pct: 75, label: '75%', name: 'Strong interest', need: 'Interest is at the stronger end of the 50–75% band.' },
    { key: 'p90', pct: 90, label: '90%', name: 'Decision', need: 'Decision maker said yes to the script, budget approved, confirmation received.' },
    { key: 'p100', pct: 100, label: '100%', name: 'Contracted', need: 'The contract is signed.' }
  ];
  var PROB_KEYS = PROBS.map(function (x) { return x.key; });
  // Bump when the saved deal format or the rules change: the server refuses saves from older pages.
  var BOARD_VERSION = 4;
  // More stage changes than this in one save (without Master) is treated as a broken page, not a person.
  var MAX_STAGE_CHANGES_PER_SAVE = 10;
  var LIMITS = { brand: 200, shortText: 200, text: 2000, note: 1000, competitors: 30, competitorName: 120, competitorNotes: 500, history: 500 };

  function str(v) { return v == null ? '' : String(v).trim(); }
  function probInfo(key) { for (var i = 0; i < PROBS.length; i++) if (PROBS[i].key === key) return PROBS[i]; return null; }
  // Qualification and probability are always read from the evidence (see derivedProbability), never from a stored flag.
  function isQualified(p) { return !!derivedProbability(p); }
  function probOf(p) { return derivedProbability(p); }
  function probIndex(key) { return key ? PROB_KEYS.indexOf(key) + 1 : 0; }   // 0 = none (unqualified)
  function probLabel(key) { var x = probInfo(key); return x ? x.label : 'Unqualified'; }
  function pct(p) { var x = probInfo(probOf(p)); return x ? x.pct : 0; }

  // Stage names are the team's own; recognise the special ones by meaning.
  function isWonStage(s) { return /\bwon\b|\bwin\b|closed.?won/i.test(str(s)); }
  function isLostStage(s) { return /\blost\b|\bloss\b|declin|reject|dropped|closed.?lost/i.test(str(s)); }
  function isParkedStage(s) { return /pos?t?pon|on.?hold|parked|paused|later|deferred/i.test(str(s)); }
  function isEntryStage(s, stages) { var n = str(s); return /^new$/i.test(n) || (Array.isArray(stages) && stages.length > 0 && n === stages[0]); }

  function hasDoc(p, type) {
    var t = String(type).toLowerCase();
    return ((p && p.docs) || []).some(function (d) { return d && str(d.type).toLowerCase() === t && (str(d.url) || str(d.name)); });
  }
  function firstDoc(p, type) {
    var t = String(type).toLowerCase();
    var l = ((p && p.docs) || []).filter(function (d) { return d && str(d.type).toLowerCase() === t; });
    return l.length ? l[0] : null;
  }
  function namedCompetitors(p) { return ((p && p.competitors) || []).filter(function (c) { return c && str(c.name); }); }

  // ---------- Money: deal values are free text ("5-10L", "1.5 Cr", "TBD") ----------
  var UNIT = { cr: 1e7, crore: 1e7, crores: 1e7, l: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5, k: 1e3 };
  function parseINR(input) {
    var t = str(input).toLowerCase();
    if (!t || /\b(tbd|tba|tbc|n\/?a|unknown|nil)\b/.test(t)) return null;
    t = t.replace(/₹|\brs\.?|\binr\b/g, ' ').replace(/(\d),(?=\d)/g, '$1');
    var U = '(crores?|cr|lakhs?|lacs?|lac|l|k)?';
    var m = new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + U + '(?:\\s*(?:-|–|to)\\s*\\d+(?:\\.\\d+)?\\s*' + U + ')?(?![a-z])').exec(t);
    if (!m) return null;
    var unit = m[2] || m[3];
    var v = unit ? parseFloat(m[1]) * UNIT[unit] : parseFloat(m[1]);
    return isFinite(v) && v > 0 && (unit || v >= 1000) ? Math.round(v) : null;   // a bare "12" is ambiguous: no guess
  }
  function formatINR(n) {
    n = Number(n);
    if (!isFinite(n) || n <= 0) return '₹0';
    var r = function (x) { return String(Math.round(x * 100) / 100); };
    return n >= 1e7 ? '₹' + r(n / 1e7) + 'Cr' : n >= 1e5 ? '₹' + r(n / 1e5) + 'L' : '₹' + Math.round(n).toLocaleString('en-IN');
  }
  function dealValue(p) { return parseINR(p && p.value) || 0; }
  function weightedValue(p) { return Math.round(dealValue(p) * pct(p) / 100); }

  // ---------- Requirements ----------
  var REQUIREMENTS = {
    p10: [
      { id: 'intentCallDate', label: 'Intent call date', test: function (p) { return /^\d{4}-\d{2}-\d{2}$/.test(str(p.intentCallDate)); } },
      { id: 'briefDoc', label: 'A link to the Brief (Docs)', test: function (p) { return hasDoc(p, 'Brief'); } }
    ],
    p50: [
      { id: 'engagementNote', label: 'Engagement evidence (how the client is investing time)', test: function (p) { return !!str(p.engagementNote); } },
      { id: 'differentiator', label: 'Our differentiator', test: function (p) { return !!str(p.differentiator); } }
    ],
    p75: [
      { id: 'competitors', label: 'At least one competitor, or "Not known yet" ticked', test: function (p) { return namedCompetitors(p).length > 0 || p.competitorsUnknown === true; } }
    ],
    p90: [
      { id: 'decisionMaker', label: 'Main decision maker (name and role)', test: function (p) { return !!str(p.decisionMaker); } },
      { id: 'scriptApproved', label: 'Decision maker approved the script', test: function (p) { return p.scriptApproved === true; } },
      { id: 'budgetApproved', label: 'Budget approved', test: function (p) { return p.budgetApproved === true; } },
      { id: 'confirmationNote', label: 'Confirmation (email, PO, verbal on call)', test: function (p) { return !!str(p.confirmationNote); } }
    ],
    p100: [
      { id: 'contractDoc', label: 'A link to the signed Contract (Docs)', test: function (p) { return hasDoc(p, 'Contract'); } }
    ]
  };

  /** The probability p has earned from what is filled in: the highest level whose requirements, and every level's below it, are met. */
  function derivedProbability(p) {
    var best = null;
    for (var i = 0; i < PROB_KEYS.length; i++) {
      var ok = REQUIREMENTS[PROB_KEYS[i]].every(function (r) { return !!r.test(p || {}); });
      if (!ok) break;
      best = PROB_KEYS[i];
    }
    return best;
  }
  /** Copy of p with qualification / probability / qualifiedAt matching its evidence. */
  function withDerived(p, now) {
    var out = {};
    for (var k in p) if (Object.prototype.hasOwnProperty.call(p, k)) out[k] = p[k];
    var d = derivedProbability(p);
    out.probability = d;
    out.qualification = d ? 'qualified' : 'unqualified';
    out.qualifiedAt = d ? (p.qualification === 'qualified' && p.qualifiedAt ? p.qualifiedAt : (now || Date.now())) : null;
    out.probHistory = Array.isArray(p.probHistory) ? p.probHistory : [];
    return out;
  }

  /**
   * Can p's probability move to target ('none' = unqualified, or 'p10'…'p100')?
   * Forward: every step passed through must meet its requirements (qualifying = reaching 10%).
   * Backward: always allowed, with a one-line note.
   */
  function canSetProbability(p, target) {
    var from = probOf(p) || 'none';
    var res = { ok: false, same: false, backward: false, needsNote: false, missing: [], checks: [], from: from, target: target };
    var ti = target === 'none' ? 0 : (PROB_KEYS.indexOf(target) >= 0 ? PROB_KEYS.indexOf(target) + 1 : -1);
    var ci = probIndex(from === 'none' ? null : from);
    if (ti < 0) { res.missing.push({ id: 'target', label: 'Unknown probability', stage: target }); return res; }
    if (ti === ci) { res.ok = true; res.same = true; return res; }
    if (ti < ci) { res.ok = true; res.backward = true; res.needsNote = true; return res; }
    for (var i = ci + 1; i <= ti; i++) {
      var step = PROB_KEYS[i - 1];
      REQUIREMENTS[step].forEach(function (r) {
        var c = { id: r.id, label: r.label, stage: step, ok: !!r.test(p || {}) };
        res.checks.push(c);
        if (!c.ok) res.missing.push(c);
      });
    }
    res.ok = res.missing.length === 0;
    return res;
  }
  function nextProbStep(p) {
    var i = probIndex(derivedProbability(p));
    if (i >= PROB_KEYS.length) return null;
    var target = PROB_KEYS[i];
    var checks = REQUIREMENTS[target].map(function (r) { return { id: r.id, label: r.label, stage: target, ok: !!r.test(p || {}) }; });
    return { target: target, label: probLabel(target), checks: checks, ok: checks.every(function (c) { return c.ok; }) };
  }

  /** Can p move to board stage `to`? → { ok, reasons:[{id,label}], needsQualify, needs100 } */
  function canMoveStage(p, to, stages) {
    var res = { ok: true, reasons: [], needsQualify: false, needs100: false };
    if (isLostStage(to) || isParkedStage(to) || isEntryStage(to, stages)) return res;
    if (!isQualified(p)) { res.ok = false; res.needsQualify = true; res.reasons.push({ id: 'qualified', label: 'The prospect must be Qualified (intent call date + Brief link) to leave ' + (stages && stages[0] ? stages[0] : 'New') }); }
    if (isWonStage(to) && probOf(p) !== 'p100') { res.ok = false; res.needs100 = true; res.reasons.push({ id: 'p100', label: 'Probability must be 100% (signed Contract) to mark it Won' }); }
    return res;
  }

  // ---------- People and permissions ----------
  function sameName(a, b) { return str(a && typeof a === 'object' ? a.name : a).toLowerCase() === str(b && typeof b === 'object' ? b.name : b).toLowerCase(); }
  function splitNames(v) {
    if (Array.isArray(v)) v = v.join(', ');
    return str(v).split(/\s*(?:,|&|\+|\/|\band\b)\s*/i).map(function (x) { return x.trim(); }).filter(Boolean);
  }
  /** Names on a deal's assignee field, matched against the team list the same way the page does. */
  function assigneeNames(assignee, people) {
    var team = (people || []).map(function (x) { return str(x && typeof x === 'object' ? x.name : x); }).filter(Boolean);
    var out = [];
    splitNames(assignee).forEach(function (x) {
      var parts = /\s/.test(x) && !team.some(function (t) { return sameName(t, x); }) ? x.split(/\s+/) : [x];
      parts.forEach(function (y) { var t = team.filter(function (n) { return sameName(n, y); })[0]; out.push(t || y); });
    });
    return out;
  }
  function canEditDeal(p, user, people) {
    if (!p) return true;
    if (!str(p.assignee) && !str(p.createdBy)) return true;
    if (sameName(p.createdBy, user)) return true;
    return assigneeNames(p.assignee, people).some(function (n) { return sameName(n, user); });
  }

  // ---------- Validation (both layers) ----------
  function validateProspect(p) {
    var e = [];
    function chk(c, m) { if (!c) e.push(m); }
    if (!p || typeof p !== 'object') return ['not an object'];
    chk(typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 64, 'id is required');
    chk(typeof p.brand === 'string' && str(p.brand).length > 0 && p.brand.length <= LIMITS.brand, 'brand is required');
    chk(typeof p.stage === 'string' && str(p.stage).length > 0, 'stage is required');
    chk(p.qualification == null || p.qualification === 'qualified' || p.qualification === 'unqualified', 'qualification must be qualified or unqualified');
    chk(p.probability == null || PROB_KEYS.indexOf(p.probability) >= 0, 'probability must be 10, 50, 75, 90 or 100%');
    chk(!(p.qualification !== 'qualified' && p.probability), 'only qualified prospects have a probability');
    chk(!(p.qualification === 'qualified' && !p.probability), 'qualified prospects need a probability');
    chk(!str(p.intentCallDate) || /^\d{4}-\d{2}-\d{2}$/.test(str(p.intentCallDate)), 'intent call date must be a date');
    ['engagementNote', 'confirmationNote', 'differentiator'].forEach(function (k) {
      chk(p[k] == null || (typeof p[k] === 'string' && p[k].length <= LIMITS.text), k + ' is too long');
    });
    chk(p.decisionMaker == null || (typeof p.decisionMaker === 'string' && p.decisionMaker.length <= LIMITS.shortText), 'decision maker is too long');
    ['scriptApproved', 'budgetApproved', 'competitorsUnknown'].forEach(function (k) { chk(p[k] == null || typeof p[k] === 'boolean', k + ' must be true or false'); });
    if (p.competitors != null) {
      chk(Array.isArray(p.competitors) && p.competitors.length <= LIMITS.competitors, 'up to ' + LIMITS.competitors + ' competitors');
      (Array.isArray(p.competitors) ? p.competitors : []).forEach(function (c, i) {
        chk(c && typeof c.name === 'string' && str(c.name).length > 0 && c.name.length <= LIMITS.competitorName, 'competitor ' + (i + 1) + ' needs a name');
        chk(c && (c.notes == null || (typeof c.notes === 'string' && c.notes.length <= LIMITS.competitorNotes)), 'competitor ' + (i + 1) + ' notes are too long');
      });
    }
    if (p.probHistory != null) {
      chk(Array.isArray(p.probHistory) && p.probHistory.length <= LIMITS.history, 'probability history is too long');
      (Array.isArray(p.probHistory) ? p.probHistory : []).forEach(function (h, i) {
        chk(h && typeof h.at === 'number' && typeof h.to === 'string', 'history entry ' + (i + 1) + ' is malformed');
        chk(h && (h.note == null || (typeof h.note === 'string' && h.note.length <= LIMITS.note)), 'history note ' + (i + 1) + ' is too long');
      });
    }
    return e;
  }

  // ---------- Records saved by the short-lived probability-column version (21–22 Dec) ----------
  var PIPE_TO_STAGE = { p10: 'Contacted', p50: 'Proposal', p75: 'Negotiation', p90: 'Negotiation', p100: 'Won' };
  function isPipelineShaped(p) {
    return !!p && (p.qualification === 'qualified' || p.qualification === 'unqualified') && (p.stage == null || p.stage === '' || PROB_KEYS.indexOf(p.stage) >= 0);
  }
  // Back to a named stage, keeping qualification, probability, competitors and the rest of the work done there.
  function fromPipelineShape(p) {
    if (!isPipelineShaped(p)) return p;
    var legacy = str(p.legacyStage);
    var hist = Array.isArray(p.stageHistory) ? p.stageHistory : [];
    var moved = hist.some(function (h) { return h && h.kind !== 'migrated' && h.kind !== 'created'; });
    var stage;
    if (p.status === 'lost') stage = isLostStage(legacy) ? legacy : 'Lost';
    else if (p.status === 'postponed') stage = isParkedStage(legacy) ? legacy : 'Postponed';
    else if (!moved && legacy) stage = legacy;
    else if (p.qualification === 'qualified' && PIPE_TO_STAGE[p.stage]) stage = PIPE_TO_STAGE[p.stage];
    else stage = legacy || 'New';
    var out = {};
    for (var k in p) if (Object.prototype.hasOwnProperty.call(p, k) && ['status', 'legacyStage', 'stageHistory', 'needsReview', 'reviewReasons', 'overrideReason', 'dealValue', 'valueNote'].indexOf(k) < 0) out[k] = p[k];
    out.stage = stage;
    out.value = str(p.valueNote || p.value);
    out.probability = p.qualification === 'qualified' && PROB_KEYS.indexOf(p.stage) >= 0 ? p.stage : null;
    out.qualification = out.probability ? 'qualified' : 'unqualified';
    out.probHistory = hist.filter(function (h) { return h && h.kind === 'stage' && PROB_KEYS.indexOf(h.stage) >= 0; })
      .map(function (h) { return { from: h.from, to: h.stage, by: h.by, at: h.at, note: h.note || '', override: !!h.override, overrideReason: h.overrideReason || '' }; });
    return out;
  }

  function sameJSON(a, b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b); }

  /**
   * Server-side review of a write to the 'prospects' row.
   * ctx: { isMaster, stages }. Rejected records keep their stored version, so one bad record never blocks the rest.
   */
  // Fields a non-editor's save may differ in: updates (checked separately), and fields the server works out itself.
  var EDIT_FREE_KEYS = { updates: 1, lastUpdateLabel: 1, _u: 1, probability: 1, qualification: 1, qualifiedAt: 1, probHistory: 1 };
  function updateKey(u) { return JSON.stringify(u == null ? null : u); }
  /** Updates others wrote must survive a save; new ones must be written by the person saving (or by the system). */
  function checkUpdates(b, a, user) {
    var before = Array.isArray(b && b.updates) ? b.updates : [];
    var after = Array.isArray(a.updates) ? a.updates : [];
    var count = {};
    after.forEach(function (u) { var k = updateKey(u); count[k] = (count[k] || 0) + 1; });
    var old = {};
    for (var i = 0; i < before.length; i++) {
      var u = before[i], k = updateKey(u);
      old[k] = (old[k] || 0) + 1;
      if (u && !u.system && !sameName(u.author, user)) {
        if (!count[k]) return 'Only the person who wrote an update can change or remove it.';
        count[k]--;
      }
    }
    for (var j = 0; j < after.length; j++) {
      var v = after[j], key = updateKey(v);
      if (old[key]) { old[key]--; continue; }
      if (!v || typeof v.text !== 'string' || v.text.length > LIMITS.text) return 'An update is missing its text or is too long.';
      if (!v.system && !sameName(v.author, user)) return 'Updates must be posted under your own name.';
    }
    return null;
  }
  // Missing, null, '', [] and false all mean "nothing here": the page fills such defaults in when it loads a deal.
  function isBlank(v) { return v == null || v === '' || v === false || (Array.isArray(v) && v.length === 0); }
  function sameValue(x, y) { return (isBlank(x) && isBlank(y)) || sameJSON(x, y); }
  function sameRecord(a, b, skip) {
    var keys = {};
    for (var k in a) if (Object.prototype.hasOwnProperty.call(a, k)) keys[k] = 1;
    for (var k2 in b) if (Object.prototype.hasOwnProperty.call(b, k2)) keys[k2] = 1;
    for (var key in keys) { if (key === '_u' || (skip && skip[key])) continue; if (!sameValue(a[key], b[key])) return false; }
    return true;
  }
  function onlyUpdatesChanged(b, a) { return sameRecord(a, b, EDIT_FREE_KEYS); }
  /**
   * Make a saved record match the rules: probability and qualification come from the evidence, and a change of
   * probability is recorded once in its history under the person saving.
   */
  function normalizeForSave(a, base, ctx) {
    var now = ctx.now || Date.now();
    var out = withDerived(a, now);
    var baseProb = base ? (derivedOrStored(base) || 'none') : 'none';
    var nextProb = out.probability || 'none';
    var baseLen = base && Array.isArray(base.probHistory) ? base.probHistory.length : 0;
    var kept = (base && Array.isArray(base.probHistory) ? base.probHistory : []).slice(0, baseLen);
    var added = out.probHistory.slice(baseLen).filter(function (h) { return h && typeof h.to === 'string' && typeof h.at === 'number'; });
    if (baseProb === nextProb) added = [];
    else {
      var last = added.length ? added[added.length - 1] : null;
      if (!last || last.to !== nextProb) added = [{ from: baseProb, to: nextProb, by: ctx.user || '', at: now, auto: true }];
      else added = [{ from: baseProb, to: nextProb, by: ctx.user || last.by || '', at: last.at, auto: true }];
    }
    out.probHistory = kept.concat(added).slice(-LIMITS.history);
    if (!base && ctx.user) out.createdBy = ctx.user;
    // When the server changed what the page sent, mark it newest so every page takes the server's version.
    var touched = ['probability', 'qualification', 'qualifiedAt', 'probHistory', 'createdBy'].some(function (k) { return !sameJSON(out[k], a[k]); });
    if (touched) out._u = Math.max(Number(a._u) || 0, now);
    return out;
  }
  function derivedOrStored(p) { var x = fromPipelineShape(p); return probOf(x); }

  /**
   * Server-side review of a write to the 'prospects' row.
   * ctx: { user, isMaster, stages, people, deletedIds, now }.
   * Rejected records keep their stored version, so one bad record never blocks the rest.
   */
  function reviewProspectsWrite(before, after, ctx) {
    ctx = ctx || {};
    var byId = {}, order = [];
    (Array.isArray(before) ? before : []).forEach(function (p) { if (p && p.id != null) { byId[p.id] = p; order.push(p.id); } });
    var deleted = {};
    (Array.isArray(ctx.deletedIds) ? ctx.deletedIds : []).forEach(function (id) { deleted[id] = true; });
    var out = [], rejected = [], seen = {}, stageMoves = [];
    (Array.isArray(after) ? after : []).forEach(function (raw) {
      if (!raw || typeof raw !== 'object' || raw.id == null) return;
      if (seen[raw.id]) return;
      seen[raw.id] = true;
      var b = byId[raw.id];
      if (b && (sameJSON(raw, b) || sameRecord(raw, b))) { out.push(b); return; }
      if (isPipelineShaped(raw)) { rejected.push({ id: raw.id, brand: str(raw.brand), error: 'This browser is running an old version of the board. Reload the page.' }); if (b) out.push(b); return; }
      var base = b ? fromPipelineShape(b) : null;
      var a = normalizeForSave(raw, base, ctx);
      if (base && sameJSON(a, b)) { out.push(b); return; }
      var err = reviewOne(base, a, ctx);
      if (err) { rejected.push({ id: a.id, brand: str(a.brand), error: err }); if (b) out.push(b); return; }
      if (base && str(base.stage) !== str(a.stage)) stageMoves.push({ idx: out.length, b: b, a: a });
      out.push(a);
    });
    // A page that moves many deals at once is out of date or broken: keep the stored stages.
    if (!ctx.isMaster && stageMoves.length > MAX_STAGE_CHANGES_PER_SAVE) {
      stageMoves.forEach(function (m) {
        out[m.idx] = m.b;
        rejected.push({ id: m.a.id, brand: str(m.a.brand), error: 'Too many deals changed stage in one save (' + stageMoves.length + '). Reload the page and try again.' });
      });
    }
    // A deal missing from the save is kept unless it was deliberately deleted.
    order.forEach(function (id) { if (!seen[id] && !deleted[id]) out.push(byId[id]); });
    return { prospects: out, rejected: rejected };
  }
  function reviewOne(base, a, ctx) {
    var errs = validateProspect(a);
    if (errs.length) return 'Invalid: ' + errs.slice(0, 3).join('; ');
    if (!base) {
      if (!isEntryStage(a.stage, ctx.stages) && !isLostStage(a.stage) && !isParkedStage(a.stage)) return 'New prospects start in ' + ((ctx.stages && ctx.stages[0]) || 'New') + '.';
      return null;
    }
    if (!ctx.isMaster) {
      var upd = checkUpdates(base, a, ctx.user);
      if (upd) return upd;
      if (!canEditDeal(base, ctx.user, ctx.people) && !onlyUpdatesChanged(base, a)) return 'Only the people assigned to ' + str(base.brand) + ', its creator or Master can change it. You can still post updates.';
    }
    if (str(base.stage) !== str(a.stage)) {
      var s = canMoveStage(a, a.stage, ctx.stages);
      if (!s.ok) return s.reasons.map(function (x) { return x.label; }).join('. ') + '.';
    }
    return null;
  }

  root.AtomRules = {
    BOARD_VERSION: BOARD_VERSION, MAX_STAGE_CHANGES_PER_SAVE: MAX_STAGE_CHANGES_PER_SAVE,
    PROBS: PROBS, PROB_KEYS: PROB_KEYS, REQUIREMENTS: REQUIREMENTS, LIMITS: LIMITS,
    probInfo: probInfo, probOf: probOf, probLabel: probLabel, pct: pct, isQualified: isQualified,
    isWonStage: isWonStage, isLostStage: isLostStage, isParkedStage: isParkedStage, isEntryStage: isEntryStage,
    hasDoc: hasDoc, firstDoc: firstDoc, namedCompetitors: namedCompetitors,
    parseINR: parseINR, formatINR: formatINR, dealValue: dealValue, weightedValue: weightedValue,
    canSetProbability: canSetProbability, nextProbStep: nextProbStep, canMoveStage: canMoveStage,
    derivedProbability: derivedProbability, withDerived: withDerived,
    sameName: sameName, splitNames: splitNames, assigneeNames: assigneeNames, canEditDeal: canEditDeal,
    validateProspect: validateProspect, isPipelineShaped: isPipelineShaped, fromPipelineShape: fromPipelineShape,
    reviewProspectsWrite: reviewProspectsWrite
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
