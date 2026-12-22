/*
 * Work in Prospects — deal rules shared by the page (<script src="./rules.js">) and the server (board.mjs).
 *   1. Qualification: a prospect is Qualified once it has an intent call date and a Brief link.
 *      Only Qualified prospects can leave the entry stage (New) for an active stage.
 *   2. Probability lives inside each prospect: 10% → 50% → 75% → 90% → 100%, each step with its own requirements.
 *   3. The Won stage needs 100%.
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
  var BOARD_VERSION = 3;
  // More stage changes than this in one save (without Master) is treated as a broken page, not a person.
  var MAX_STAGE_CHANGES_PER_SAVE = 10;
  var LIMITS = { brand: 200, shortText: 200, text: 2000, note: 1000, competitors: 30, competitorName: 120, competitorNotes: 500, history: 500 };

  function str(v) { return v == null ? '' : String(v).trim(); }
  function probInfo(key) { for (var i = 0; i < PROBS.length; i++) if (PROBS[i].key === key) return PROBS[i]; return null; }
  function isQualified(p) { return !!p && p.qualification === 'qualified'; }
  function probOf(p) { return isQualified(p) && probInfo(p.probability) ? p.probability : null; }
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
    var i = probIndex(probOf(p));
    if (i >= PROB_KEYS.length) return null;
    var target = PROB_KEYS[i];
    var r = canSetProbability(p, target);
    return { target: target, label: probLabel(target), checks: r.checks, ok: r.ok };
  }

  /** Can p move to board stage `to`? → { ok, reasons:[{id,label}], needsQualify, needs100 } */
  function canMoveStage(p, to, stages) {
    var res = { ok: true, reasons: [], needsQualify: false, needs100: false };
    if (isLostStage(to) || isParkedStage(to) || isEntryStage(to, stages)) return res;
    if (!isQualified(p)) { res.ok = false; res.needsQualify = true; res.reasons.push({ id: 'qualified', label: 'The prospect must be Qualified (intent call date + Brief link) to leave ' + (stages && stages[0] ? stages[0] : 'New') }); }
    if (isWonStage(to) && probOf(p) !== 'p100') { res.ok = false; res.needs100 = true; res.reasons.push({ id: 'p100', label: 'Probability must be 100% (signed Contract) to mark it Won' }); }
    return res;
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
  function reviewProspectsWrite(before, after, ctx) {
    ctx = ctx || {};
    var byId = {}, order = [];
    (Array.isArray(before) ? before : []).forEach(function (p) { if (p && p.id != null) { byId[p.id] = p; order.push(p.id); } });
    var deleted = {};
    (Array.isArray(ctx.deletedIds) ? ctx.deletedIds : []).forEach(function (id) { deleted[id] = true; });
    var out = [], rejected = [], seen = {}, stageMoves = [];
    (Array.isArray(after) ? after : []).forEach(function (a) {
      if (!a || typeof a !== 'object' || a.id == null) return;
      if (seen[a.id]) return;
      seen[a.id] = true;
      var b = byId[a.id];
      if (b && sameJSON(a, b)) { out.push(a); return; }
      var err = reviewOne(b, a, ctx);
      if (err) { rejected.push({ id: a.id, brand: str(a.brand), error: err }); if (b) out.push(b); return; }
      if (b && str(fromPipelineShape(b).stage) !== str(a.stage)) stageMoves.push({ idx: out.length, b: b, a: a });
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
  function reviewOne(b, a, ctx) {
    if (isPipelineShaped(a)) return b && isPipelineShaped(b) ? null : 'This browser is running an old version of the board. Reload the page.';
    var errs = validateProspect(a);
    if (errs.length) return 'Invalid: ' + errs.slice(0, 3).join('; ');
    var base = b ? fromPipelineShape(b) : null;
    if (!base) {
      if (isQualified(a)) return 'New prospects start as Unqualified.';
      if (!isEntryStage(a.stage, ctx.stages) && !isLostStage(a.stage) && !isParkedStage(a.stage)) return 'New prospects start in ' + ((ctx.stages && ctx.stages[0]) || 'New') + '.';
      return null;
    }
    // Probability / qualification change
    var fromP = probOf(base) || 'none', toP = probOf(a) || 'none';
    if (fromP !== toP) {
      var bh = Array.isArray(base.probHistory) ? base.probHistory.length : 0;
      var ah = Array.isArray(a.probHistory) ? a.probHistory : [];
      var h = ah.length > bh ? ah[ah.length - 1] : null;
      if (!h || h.to !== toP) return 'Probability changes must be recorded in the history.';
      var probe = {};
      for (var k in a) if (Object.prototype.hasOwnProperty.call(a, k)) probe[k] = a[k];
      probe.qualification = base.qualification; probe.probability = base.probability;
      var r = canSetProbability(probe, toP);
      if (r.backward) { if (!str(h.note)) return 'Moving probability back needs a one-line note.'; }
      else if (!r.ok) {
        if (!(h.override && str(h.overrideReason))) return 'Requirements not met for ' + probLabel(toP) + ': ' + r.missing.map(function (m) { return m.label; }).join(', ') + '.';
        if (!ctx.isMaster) return 'Only Master access can override a requirement.';
      }
    }
    // Stage change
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
    validateProspect: validateProspect, isPipelineShaped: isPipelineShaped, fromPipelineShape: fromPipelineShape,
    reviewProspectsWrite: reviewProspectsWrite
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
