/*
 * Work in Prospects — pipeline rules (qualification, probability stages, gates, values, migration).
 * One file, loaded by the page (<script src="./pipeline.js">) and imported by the Netlify
 * functions and the migration script, so every screen and every save path applies the same rules.
 * Exposes globalThis.AtomPipeline.
 */
(function (root) {
  'use strict';

  var STAGES = [
    { key: 'p10', pct: 10, label: '10%', name: 'Requirement', need: 'There is a requirement and a conversation has happened.' },
    { key: 'p50', pct: 50, label: '50%', name: 'Engaged', need: 'The client is investing time in the deal.' },
    { key: 'p75', pct: 75, label: '75%', name: 'Strong interest', need: 'Interest is at the stronger end of the 50–75% band.' },
    { key: 'p90', pct: 90, label: '90%', name: 'Decision', need: 'Decision maker said yes to the script, budget approved, confirmation received.' },
    { key: 'p100', pct: 100, label: 'Won', name: 'Contracted', need: 'The contract is signed.' }
  ];
  var STAGE_KEYS = STAGES.map(function (s) { return s.key; });
  // Board order: unqualified first, then the probability ladder.
  var POSITIONS = ['unqualified'].concat(STAGE_KEYS);
  var STATUSES = ['active', 'postponed', 'lost'];
  var STATUS_LABELS = { active: 'Active', postponed: 'Postponed', lost: 'Lost' };
  var REQUIRED_DOC_TYPES = ['Brief', 'Contract', 'Script'];
  // Signed off with the team: today's stage names → probability stage (qualified prospects only).
  var LEGACY_STAGE_MAP = { contacted: 'p10', pitch: 'p50', proposal: 'p50', negotiation: 'p75', won: 'p100' };

  var LIMITS = { brand: 200, shortText: 200, text: 2000, note: 1000, competitors: 30, competitorName: 120, competitorNotes: 500, history: 500, maxValue: 1e11 };

  function str(v) { return v == null ? '' : String(v).trim(); }
  function stageInfo(key) { for (var i = 0; i < STAGES.length; i++) if (STAGES[i].key === key) return STAGES[i]; return null; }
  function positionLabel(pos) { if (pos === 'unqualified') return 'Unqualified'; var s = stageInfo(pos); return s ? s.label : str(pos); }
  function positionOf(p) { return p && p.qualification === 'qualified' && stageInfo(p.stage) ? p.stage : 'unqualified'; }
  function positionIndex(pos) { return POSITIONS.indexOf(pos); }
  function isLegacy(p) { return !p || (p.qualification !== 'qualified' && p.qualification !== 'unqualified'); }
  function statusOf(p) { return STATUSES.indexOf(p && p.status) >= 0 ? p.status : 'active'; }

  function hasDoc(p, type) {
    var t = String(type).toLowerCase();
    return ((p && p.docs) || []).some(function (d) { return d && str(d.type).toLowerCase() === t && (str(d.url) || str(d.name)); });
  }
  function firstDoc(p, type) {
    var t = String(type).toLowerCase();
    var list = ((p && p.docs) || []).filter(function (d) { return d && str(d.type).toLowerCase() === t; });
    return list.length ? list[0] : null;
  }
  function namedCompetitors(p) { return ((p && p.competitors) || []).filter(function (c) { return c && str(c.name); }); }

  function probability(p) { var pos = positionOf(p); var s = stageInfo(pos); return s ? s.pct : 0; }
  function dealValue(p) { var v = Number(p && p.dealValue); return isFinite(v) && v > 0 ? v : 0; }
  // Derived, never stored, so it can't go stale. Unqualified prospects weigh nothing.
  function weightedValue(p) { return Math.round(dealValue(p) * probability(p) / 100); }

  // ---------- Money: "12L", "1.5 Cr", "5-10L", "₹50,000" → rupees ----------
  var UNIT = { cr: 1e7, crore: 1e7, crores: 1e7, l: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5, lk: 1e5, m: 1e6, mn: 1e6, million: 1e6, k: 1e3, thousand: 1e3 };
  var UNIT_RE = '(crores?|cr|lakhs?|lacs?|lac|lk|l|million|mn|m|thousand|k)?';
  function parseINR(input) {
    if (typeof input === 'number') return isFinite(input) && input >= 0 ? Math.round(input) : null;
    var s = str(input).toLowerCase();
    if (!s) return null;
    if (/\b(tbd|tba|tbc|n\/?a|unknown|nil)\b/.test(s)) return null;
    s = s.replace(/₹|\brs\.?|\binr\b/g, ' ').replace(/(\d),(?=\d)/g, '$1');
    var range = new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + UNIT_RE + '\\s*(?:-|–|—|to)\\s*(\\d+(?:\\.\\d+)?)\\s*' + UNIT_RE + '(?![a-z])').exec(s);
    var num, unit;
    if (range) { num = parseFloat(range[1]); unit = range[2] || range[4]; }
    else {
      var one = new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + UNIT_RE + '(?![a-z])').exec(s);
      if (!one) return null;
      num = parseFloat(one[1]); unit = one[2];
    }
    if (!isFinite(num)) return null;
    var v = unit ? num * UNIT[unit] : num;
    // A bare small number ("12") is ambiguous (rupees? lakhs?) — refuse rather than guess.
    if (!unit && v < 1000) return null;
    v = Math.round(v);
    return v > 0 && v <= LIMITS.maxValue ? v : null;
  }
  function trimNum(n) { return String(Math.round(n * 100) / 100).replace(/\.0+$/, ''); }
  function formatINR(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return '';
    if (n >= 1e7) return '₹' + trimNum(n / 1e7) + 'Cr';
    if (n >= 1e5) return '₹' + trimNum(n / 1e5) + 'L';
    return '₹' + Math.round(n).toLocaleString('en-IN');
  }

  // ---------- Gates ----------
  // Each step lists what must be true to ENTER it. 'p10' is entered by qualifying.
  var REQUIREMENTS = {
    p10: [
      { id: 'intentCallDate', label: 'Intent call date', test: function (p) { return /^\d{4}-\d{2}-\d{2}$/.test(str(p.intentCallDate)); } },
      { id: 'briefDoc', label: 'A link to the Brief', test: function (p) { return hasDoc(p, 'Brief'); } }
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
      { id: 'contractDoc', label: 'A link to the signed Contract', test: function (p) { return hasDoc(p, 'Contract'); } }
    ]
  };

  /**
   * Can prospect p move to target ('unqualified' | 'p10'…'p100')?
   * Forward moves must meet the gate of every stage passed through; backward moves are
   * always allowed but need a one-line note.
   * → { ok, same, backward, needsNote, missing:[{id,label,stage}], checks:[{id,label,stage,ok}] }
   */
  function canMoveTo(p, target) {
    var res = { ok: false, same: false, backward: false, needsNote: false, missing: [], checks: [], target: target, from: positionOf(p) };
    var ti = positionIndex(target), ci = positionIndex(res.from);
    if (ti < 0) { res.missing.push({ id: 'target', label: 'Unknown stage "' + target + '"', stage: target }); return res; }
    if (ti === ci) { res.ok = true; res.same = true; return res; }
    if (ti < ci) { res.ok = true; res.backward = true; res.needsNote = true; return res; }
    for (var i = ci + 1; i <= ti; i++) {
      var step = POSITIONS[i];
      (REQUIREMENTS[step] || []).forEach(function (r) {
        var ok = !!r.test(p || {});
        var c = { id: r.id, label: r.label, stage: step, ok: ok };
        res.checks.push(c);
        if (!ok) res.missing.push(c);
      });
    }
    res.ok = res.missing.length === 0;
    return res;
  }
  // The checklist for the next rung up (what the owner should work on now).
  function nextStep(p) {
    var i = positionIndex(positionOf(p));
    if (i < 0 || i >= POSITIONS.length - 1) return null;
    var target = POSITIONS[i + 1];
    var r = canMoveTo(p, target);
    return { target: target, label: positionLabel(target), checks: r.checks, ok: r.ok };
  }

  // ---------- Validation (both layers) ----------
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  function validateProspect(p) {
    var e = [];
    function chk(cond, msg) { if (!cond) e.push(msg); }
    if (!p || typeof p !== 'object') return ['not an object'];
    chk(typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 64, 'id is required');
    chk(typeof p.brand === 'string' && str(p.brand).length > 0 && p.brand.length <= LIMITS.brand, 'brand is required (max ' + LIMITS.brand + ' characters)');
    chk(p.qualification === 'qualified' || p.qualification === 'unqualified', 'qualification must be qualified or unqualified');
    if (p.qualification === 'unqualified') chk(p.stage == null || p.stage === '', 'unqualified prospects cannot have a probability stage');
    if (p.qualification === 'qualified') chk(STAGE_KEYS.indexOf(p.stage) >= 0, 'qualified prospects need a probability stage');
    chk(STATUSES.indexOf(statusOf(p)) >= 0 && (p.status == null || STATUSES.indexOf(p.status) >= 0), 'status must be active, postponed or lost');
    chk(p.dealValue == null || (typeof p.dealValue === 'number' && isFinite(p.dealValue) && p.dealValue >= 0 && p.dealValue <= LIMITS.maxValue), 'deal value must be a positive amount');
    chk(!str(p.intentCallDate) || DATE_RE.test(str(p.intentCallDate)), 'intent call date must be a date');
    ['engagementNote', 'confirmationNote', 'differentiator', 'overrideReason'].forEach(function (k) {
      chk(p[k] == null || (typeof p[k] === 'string' && p[k].length <= LIMITS.text), k + ' is too long (max ' + LIMITS.text + ')');
    });
    chk(p.decisionMaker == null || (typeof p.decisionMaker === 'string' && p.decisionMaker.length <= LIMITS.shortText), 'decision maker is too long');
    ['scriptApproved', 'budgetApproved', 'competitorsUnknown', 'needsReview'].forEach(function (k) {
      chk(p[k] == null || typeof p[k] === 'boolean', k + ' must be true or false');
    });
    if (p.competitors != null) {
      chk(Array.isArray(p.competitors) && p.competitors.length <= LIMITS.competitors, 'up to ' + LIMITS.competitors + ' competitors');
      (Array.isArray(p.competitors) ? p.competitors : []).forEach(function (c, i) {
        chk(c && typeof c.name === 'string' && str(c.name).length > 0 && c.name.length <= LIMITS.competitorName, 'competitor ' + (i + 1) + ' needs a name');
        chk(c && (c.notes == null || (typeof c.notes === 'string' && c.notes.length <= LIMITS.competitorNotes)), 'competitor ' + (i + 1) + ' notes are too long');
      });
    }
    if (p.stageHistory != null) {
      chk(Array.isArray(p.stageHistory) && p.stageHistory.length <= LIMITS.history, 'stage history is too long');
      (Array.isArray(p.stageHistory) ? p.stageHistory : []).forEach(function (h, i) {
        chk(h && typeof h.at === 'number' && typeof h.stage === 'string', 'stage history entry ' + (i + 1) + ' is malformed');
        chk(h && (h.note == null || (typeof h.note === 'string' && h.note.length <= LIMITS.note)), 'stage history note ' + (i + 1) + ' is too long');
      });
    }
    return e;
  }

  // ---------- Migration (one-time script + safety net for records still in the old shape) ----------
  function priorStageFromUpdates(p, current) {
    // setStage() logged "Moved from X to Y." — find the stage a Lost/Postponed prospect came from.
    var ups = (p && p.updates) || [];
    for (var i = ups.length - 1; i >= 0; i--) {
      var m = /^Moved from (.+) to (.+)\.$/.exec(str(ups[i] && ups[i].text));
      if (m && str(m[2]).toLowerCase() === str(current).toLowerCase()) return str(m[1]);
    }
    return '';
  }
  function migrateProspect(p, opts) {
    opts = opts || {};
    var now = opts.now || Date.now();
    if (!isLegacy(p)) return { prospect: p, report: null };
    var legacy = str(p.stage);
    var low = legacy.toLowerCase();
    var status = /lost|declin|reject|dropped/.test(low) ? 'lost' : (/pos?t?pon|hold|park|pause|defer/.test(low) ? 'postponed' : 'active');
    var effective = status === 'active' ? legacy : priorStageFromUpdates(p, legacy);
    var eff = effective.toLowerCase();
    var reasons = [];
    var qualification = 'unqualified', stage = null;
    if (status === 'active' && /\bwon\b|\bwin\b/.test(low)) {
      qualification = 'qualified'; stage = 'p100'; status = 'active';
      if (!hasDoc(p, 'Contract')) reasons.push('missing_contract');
    } else if (hasDoc(p, 'Brief') && LEGACY_STAGE_MAP[eff]) {
      qualification = 'qualified'; stage = LEGACY_STAGE_MAP[eff];
    } else {
      if (!hasDoc(p, 'Brief')) reasons.push('no_brief');
      else if (eff && eff !== 'new') reasons.push('unknown_stage');
    }
    var raw = str(p.value);
    var parsed = p.dealValue != null && isFinite(Number(p.dealValue)) ? Number(p.dealValue) : parseINR(raw);
    if (parsed == null && raw) reasons.push('value_unparsed');
    if (parsed == null && !raw) reasons.push('value_missing');
    var out = {};
    for (var k in p) if (Object.prototype.hasOwnProperty.call(p, k)) out[k] = p[k];
    out.legacyStage = legacy;
    out.qualification = qualification;
    out.stage = stage;
    out.status = status;
    out.qualifiedAt = qualification === 'qualified' ? now : null;
    out.intentCallDate = str(p.intentCallDate);
    out.dealValue = parsed;
    out.valueNote = raw && raw !== formatINR(parsed) ? raw : '';
    out.value = parsed != null ? formatINR(parsed) : raw;
    out.engagementNote = str(p.engagementNote);
    out.decisionMaker = str(p.decisionMaker);
    out.scriptApproved = p.scriptApproved === true;
    out.budgetApproved = p.budgetApproved === true;
    out.confirmationNote = str(p.confirmationNote);
    out.competitors = Array.isArray(p.competitors) ? p.competitors : [];
    out.competitorsUnknown = p.competitorsUnknown === true;
    out.differentiator = str(p.differentiator);
    out.overrideReason = '';
    out.needsReview = true;
    out.reviewReasons = reasons;
    out.stageHistory = (Array.isArray(p.stageHistory) ? p.stageHistory : []).concat([{
      kind: 'migrated', stage: qualification === 'qualified' ? stage : 'unqualified', from: legacy || 'none',
      by: opts.by || 'Migration', at: now, note: 'Migrated from "' + (legacy || 'no stage') + '"' + (status !== 'active' ? ' (' + status + ')' : '')
    }]);
    out._u = now;
    return { prospect: out, report: { id: p.id, brand: p.brand, from: legacy, to: qualification === 'qualified' ? positionLabel(stage) : 'Unqualified', status: status, dealValue: parsed, reasons: reasons } };
  }

  var REVIEW_LABELS = {
    missing_contract: 'Won but no Contract link — add it in Docs',
    no_brief: 'No Brief link — add it in Docs, then qualify',
    unknown_stage: 'Old stage had no mapping — pick a stage',
    value_unparsed: 'Deal value couldn\'t be read — enter an amount',
    value_missing: 'No deal value'
  };

  function sameJSON(a, b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b); }

  /**
   * Server-side review of a write to the 'prospects' row.
   * before: prospects currently stored; after: prospects being written; ctx: { isMaster }.
   * Returns { prospects, rejected:[{id, brand, error}] } — rejected records are replaced by
   * their stored version (or dropped if new), so one bad record never blocks the others.
   */
  function reviewProspectsWrite(before, after, ctx) {
    ctx = ctx || {};
    var byId = {};
    (Array.isArray(before) ? before : []).forEach(function (p) { if (p && p.id) byId[p.id] = p; });
    var out = [], rejected = [];
    (Array.isArray(after) ? after : []).forEach(function (a) {
      if (!a || typeof a !== 'object' || !a.id) return;
      var b = byId[a.id];
      if (b && sameJSON(a, b)) { out.push(a); return; }
      var err = reviewOne(b, a, ctx);
      if (err) { rejected.push({ id: a.id, brand: str(a.brand), error: err }); if (b) out.push(b); }
      else out.push(a);
    });
    return { prospects: out, rejected: rejected };
  }
  function reviewOne(b, a, ctx) {
    // Records still in the old shape are tolerated untouched; once touched they must be valid.
    if (isLegacy(a)) return b && isLegacy(b) ? null : 'This browser is running an old version of the board. Reload the page.';
    var errs = validateProspect(a);
    if (errs.length) return 'Invalid: ' + errs.slice(0, 3).join('; ');
    if (!b) {
      if (positionOf(a) !== 'unqualified') return 'New prospects start as Unqualified.';
      return null;
    }
    var base = isLegacy(b) ? migrateProspect(b, { now: 0 }).prospect : b;
    // A record still in the old shape is judged as if the migration had run on it.
    var from = positionOf(base), to = positionOf(a);
    if (from === to) return null;
    var bh = Array.isArray(base.stageHistory) ? base.stageHistory.length : 0;
    var ah = Array.isArray(a.stageHistory) ? a.stageHistory : [];
    var h = ah.length > bh ? ah[ah.length - 1] : null;
    if (!h || h.stage !== to) return 'Stage changes must be recorded in the stage history.';
    var probe = {};
    for (var k in a) if (Object.prototype.hasOwnProperty.call(a, k)) probe[k] = a[k];
    probe.qualification = base.qualification; probe.stage = base.stage;
    var r = canMoveTo(probe, to);
    if (r.backward) return str(h.note) ? null : 'Moving a deal back needs a one-line note.';
    if (r.ok) return null;
    if (h.override && str(h.overrideReason)) {
      return ctx.isMaster ? null : 'Only Master access can override a stage gate.';
    }
    return 'Gate not met for ' + positionLabel(to) + ': ' + r.missing.map(function (m) { return m.label; }).join(', ') + '.';
  }

  var api = {
    STAGES: STAGES, STAGE_KEYS: STAGE_KEYS, POSITIONS: POSITIONS, STATUSES: STATUSES, STATUS_LABELS: STATUS_LABELS,
    REQUIRED_DOC_TYPES: REQUIRED_DOC_TYPES, LEGACY_STAGE_MAP: LEGACY_STAGE_MAP, REQUIREMENTS: REQUIREMENTS, REVIEW_LABELS: REVIEW_LABELS, LIMITS: LIMITS,
    stageInfo: stageInfo, positionOf: positionOf, positionIndex: positionIndex, positionLabel: positionLabel, statusOf: statusOf, isLegacy: isLegacy,
    hasDoc: hasDoc, firstDoc: firstDoc, namedCompetitors: namedCompetitors,
    probability: probability, dealValue: dealValue, weightedValue: weightedValue, parseINR: parseINR, formatINR: formatINR,
    canMoveTo: canMoveTo, nextStep: nextStep, validateProspect: validateProspect,
    migrateProspect: migrateProspect, reviewProspectsWrite: reviewProspectsWrite
  };
  root.AtomPipeline = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
