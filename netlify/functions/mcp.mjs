import '../../rules.js';
import { sql } from './_db.mjs';
import { requireBearer, origin } from './_oauth.mjs';
import { readBoard, commitProspect, prependToList, addPeople, rid, newProspectId, stamp, day, todayISO } from './_boardops.mjs';
import { listTodos, createTodo, updateTodo } from './_todos.mjs';
import { storeFromServer, configured as filesConfigured, CFG, client as s3client } from './_storage.mjs';
import { pushToNames } from './_push.mjs';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';

// The Claude plug-in: a remote MCP server (Streamable HTTP, stateless, JSON responses). Claude acts as the person who
// connected it, under the same rules as the board: rules.js reviews every change exactly as it reviews a page save.
const R = globalThis.AtomRules;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER = { name: 'work-in-prospects', title: 'Work in Prospects', version: '1.0.0' };
const MAX_BODY = 6 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;   // a file sent through Claude (Netlify caps a request at 6 MB)
const L = R.LIMITS;

const INSTRUCTIONS = [
  "Work in Prospects is a-tom Collective's sales pipeline board. You act as the signed-in team member, with their permissions.",
  'Find prospects by brand name (get_prospect / list_prospects). Only the people assigned to a deal, its creator or Master can change it; anyone can post updates.',
  'Probability is automatic and comes from what is filled in: 10% = intent call date + a Brief document; 50% = engagement evidence + our differentiator; ' +
  '75% = at least one competitor or "not known yet"; 90% = decision maker, script approved, budget approved, confirmation; 100% = a signed Contract document. ' +
  'A prospect must be at 10% to leave the first stage, and at 100% to move to Won.',
  'When the person shares a file or notes for a prospect, save it with add_document: pass file_base64 if you have the raw file bytes, otherwise put the content in text (it is saved as a text document). Use type Brief for briefs and intent-call notes unless they say otherwise.',
  'Dates are YYYY-MM-DD in India time. After changing a prospect, tell the person the new probability and what is still missing for the next level.',
].join('\n');

// ---------- helpers ----------
const str = (v) => (v == null ? '' : String(v).trim());
const toArr = (v) => (Array.isArray(v) ? v.filter(x => x != null) : []);
const lc = (s) => str(s).toLowerCase();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => DATE_RE.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
class UserError extends Error {}
const fail = (m) => { throw new UserError(m); };

function findProspect(board, ref) {
  const q = str(ref);
  if (!q) fail('Say which prospect (its brand name or id).');
  const list = board.prospects;
  const byId = list.find(p => String(p.id) === q);
  if (byId) return byId;
  const exact = list.filter(p => lc(p.brand) === lc(q));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) fail('More than one prospect is called "' + q + '": ' + exact.map(p => p.brand + ' (id ' + p.id + ', ' + p.stage + ')').join('; ') + '. Use the id.');
  const loose = (s) => lc(s).replace(/^(https?:\/\/)?(www\.)?/, '').replace(/[^a-z0-9]+/g, '');
  const k = loose(q);
  const near = list.filter(p => k && (loose(p.brand).includes(k) || (k.length >= 3 && k.includes(loose(p.brand)) && loose(p.brand).length >= 3)));
  if (near.length === 1) return near[0];
  if (near.length > 1) fail('"' + q + '" matches several prospects: ' + near.slice(0, 10).map(p => p.brand + ' (id ' + p.id + ')').join('; ') + '. Which one?');
  fail('No prospect called "' + q + '". Use list_prospects to search, or create_prospect to add it.');
}
function teamName(board, n) {
  const t = str(n);
  const hit = board.people.find(p => lc(p.name) === lc(t)) || board.people.filter(p => lc(p.name).split(/\s+/)[0] === lc(t)).find((x, i, a) => a.length === 1);
  return hit ? hit.name : null;
}
function cleanAssignee(board, v) {
  const list = Array.isArray(v) ? v.map(str) : R.splitNames(str(v));
  const out = [];
  for (const n of list.filter(Boolean)) {
    const t = teamName(board, n);
    if (!t) fail('"' + n + '" is not on the team. Team: ' + board.people.map(p => p.name).join(', ') + '.');
    if (!out.some(o => lc(o) === lc(t))) out.push(t);
  }
  return out.join(', ');
}
const probText = (p) => { const k = R.probOf(p); return k ? R.probLabel(k) + ' · ' + R.probInfo(k).name : 'Unqualified (0%)'; };
function missingForNext(p) {
  const n = R.nextProbStep(p);
  if (!n) return { next_level: null, missing: [] };
  return { next_level: n.label + ' · ' + R.probInfo(n.target).name, missing: n.checks.filter(c => !c.ok).map(c => c.label) };
}
function checklist(p) {
  return R.PROBS.map(lv => ({
    level: lv.label + ' · ' + lv.name,
    items: R.REQUIREMENTS[lv.key].map(r => ({ item: r.label, done: !!r.test(p) })),
  }));
}
const canEdit = (p, me, board) => R.canEditDeal(p, me.name, board.people);
function summary(p, me, board) {
  const last = toArr(p.updates)[0];
  return {
    id: p.id, brand: p.brand, stage: p.stage, assignee: p.assignee || '', priority: p.priority || '', value: p.value || '',
    probability: probText(p), ...missingForNext(p),
    next_action: p.nextMilestone || '', next_action_due: p.milestoneDate || '',
    last_update: last ? (last.author + ': ' + str(last.text).slice(0, 140)) : '',
    you_can_edit: canEdit(p, me, board),
  };
}
function details(p, me, board) {
  return {
    ...summary(p, me, board),
    category: p.category || '', source: p.source || '', tags: p.tags || '', created_by: p.createdBy || '', added: p.added || '',
    contact_person: p.contactPerson || '', contact_email: p.contactEmail || '', brief: p.brief || '', scope: p.scope || '',
    intent_call_date: p.intentCallDate || '', engagement_note: p.engagementNote || '', differentiator: p.differentiator || '',
    competitors: R.namedCompetitors(p).map(c => ({ name: c.name, notes: c.notes || '' })), competitors_unknown: p.competitorsUnknown === true,
    decision_maker: p.decisionMaker || '', script_approved: p.scriptApproved === true, budget_approved: p.budgetApproved === true,
    confirmation_note: p.confirmationNote || '',
    deliverables: toArr(p.deliverables).map(d => (typeof d === 'object' ? (d.text || d.name || '') : String(d))).filter(Boolean),
    documents: toArr(p.docs).map(d => ({ type: d.type, name: d.name, link: d.fileId ? 'file stored on the board (open it from the board)' : d.url, note: d.note || '' })),
    probability_checklist: checklist(p),
    recent_updates: toArr(p.updates).slice(0, 10).map(u => ({ by: u.author, when: u.date || '', text: u.text })),
  };
}

// Fields Claude may set: tool parameter → stored field, with how to clean it.
const FIELDS = {
  assignee: { key: 'assignee', kind: 'assignee', desc: 'Team member(s) on the deal, comma separated. Must be names on the team.' },
  priority: { key: 'priority', kind: 'priority', desc: 'High, Medium or Low.' },
  value: { key: 'value', kind: 'short', desc: 'Deal value as said, e.g. "5-10L", "1.5 Cr", "TBD".' },
  contact_person: { key: 'contactPerson', kind: 'short', desc: 'Client contact name and role.' },
  contact_email: { key: 'contactEmail', kind: 'email', desc: 'Client contact email.' },
  source: { key: 'source', kind: 'short', desc: 'Where the lead came from.' },
  tags: { key: 'tags', kind: 'short', desc: 'Comma-separated tags.' },
  category: { key: 'category', kind: 'category', desc: 'One of the board categories (see board_overview).' },
  brief: { key: 'brief', kind: 'text', desc: 'Short written summary of the requirement. (The 10% level needs a Brief document: use add_document.)' },
  scope: { key: 'scope', kind: 'text', desc: 'Scope of work.' },
  next_action: { key: 'nextMilestone', kind: 'short', desc: 'The next thing to do on this deal.' },
  next_action_due: { key: 'milestoneDate', kind: 'date', desc: 'Due date of the next action, YYYY-MM-DD.' },
  intent_call_date: { key: 'intentCallDate', kind: 'date', desc: 'Date of the intent call, YYYY-MM-DD. Needed for 10%.' },
  engagement_note: { key: 'engagementNote', kind: 'text', desc: 'How the client is investing time (meetings, data shared…). Needed for 50%.' },
  differentiator: { key: 'differentiator', kind: 'text', desc: 'Why a-tom wins this deal. Needed for 50%.' },
  competitors_unknown: { key: 'competitorsUnknown', kind: 'bool', desc: 'true if competitors are not known yet (counts for 75%).' },
  decision_maker: { key: 'decisionMaker', kind: 'short', desc: 'Main decision maker, name and role. Needed for 90%.' },
  script_approved: { key: 'scriptApproved', kind: 'bool', desc: 'Decision maker approved the script. Needed for 90%.' },
  budget_approved: { key: 'budgetApproved', kind: 'bool', desc: 'Budget approved. Needed for 90%.' },
  confirmation_note: { key: 'confirmationNote', kind: 'text', desc: 'The confirmation received (email, PO, verbal on call), with date. Needed for 90%.' },
};
function fieldSchema() {
  const props = {};
  for (const [k, f] of Object.entries(FIELDS)) {
    props[k] = f.kind === 'bool' ? { type: 'boolean', description: f.desc } : { type: 'string', description: f.desc + (f.kind !== 'assignee' ? ' Empty string clears it.' : '') };
  }
  props.competitors_add = { type: 'array', description: 'Competitors to add (counts for 75%).', maxItems: 10, items: { type: 'object', properties: { name: { type: 'string' }, notes: { type: 'string' } }, required: ['name'] } };
  props.competitors_remove = { type: 'array', description: 'Competitor names to remove.', maxItems: 10, items: { type: 'string' } };
  return props;
}
function applyFields(board, rec, args) {
  const changed = [];
  for (const [param, f] of Object.entries(FIELDS)) {
    if (args[param] === undefined) continue;
    let v = args[param];
    if (f.kind === 'bool') { if (typeof v !== 'boolean') fail(param + ' must be true or false.'); }
    else {
      if (v !== null && typeof v !== 'string' && !(f.kind === 'assignee' && Array.isArray(v))) fail(param + ' must be text.');
      v = Array.isArray(v) ? v : str(v);
      if (f.kind === 'short' && v.length > L.shortText) fail(param + ' is too long (max ' + L.shortText + ' characters).');
      if (f.kind === 'text' && v.length > L.text) fail(param + ' is too long (max ' + L.text + ' characters).');
      if (f.kind === 'date' && v && !validDate(v)) fail(param + ' must be a date like ' + todayISO() + '.');
      if (f.kind === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail('contact_email does not look like an email address.');
      if (f.kind === 'priority' && v) { const hit = board.priorities.find(x => lc(x) === lc(v)); if (!hit) fail('priority must be one of: ' + board.priorities.join(', ') + '.'); v = hit; }
      if (f.kind === 'category' && v) { const hit = board.categories.find(x => lc(x) === lc(v)); if (!hit) fail('category must be one of: ' + board.categories.join(', ') + '.'); v = hit; }
      if (f.kind === 'assignee') v = cleanAssignee(board, v);
    }
    const before = rec[f.key];
    const same = f.kind === 'bool' ? (before === true) === v : str(before) === v;
    if (!same) { changed.push({ field: param, from: f.kind === 'bool' ? before === true : str(before), to: v }); rec[f.key] = v; }
  }
  const comps = R.namedCompetitors(rec).map(c => ({ name: str(c.name), notes: str(c.notes) }));
  let compChanged = false;
  for (const c of toArr(args.competitors_add)) {
    const name = str(c && c.name).slice(0, L.competitorName);
    if (!name) continue;
    const notes = str(c.notes).slice(0, L.competitorNotes);
    const ex = comps.find(x => lc(x.name) === lc(name));
    if (ex) { if (notes && ex.notes !== notes) { ex.notes = notes; compChanged = true; } continue; }
    if (comps.length >= L.competitors) fail('A deal can list up to ' + L.competitors + ' competitors.');
    comps.push({ name, notes }); compChanged = true;
  }
  for (const n of toArr(args.competitors_remove)) {
    const i = comps.findIndex(x => lc(x.name) === lc(n));
    if (i >= 0) { comps.splice(i, 1); compChanged = true; }
  }
  if (compChanged) { rec.competitors = comps; changed.push({ field: 'competitors', to: comps.map(c => c.name).join(', ') || '(none)' }); }
  return changed;
}

async function afterSave(me, saved, { activity, assigned = [], mentions = [], mentionText = '' }) {
  const now = Date.now();
  const notes = [];
  for (const to of assigned.filter(n => lc(n) !== lc(me.name))) {
    notes.push({ id: now + '-' + rid(), kind: 'assign', to, from: me.name, prospectId: saved.id, prospectBrand: saved.brand, text: 'You are on ' + saved.brand + '.', ts: now, read: false });
  }
  for (const to of mentions.filter(n => lc(n) !== lc(me.name))) {
    notes.push({ id: now + '-' + rid(), kind: 'mention', to, from: me.name, prospectId: saved.id, prospectBrand: saved.brand, text: mentionText, ts: now, read: false });
  }
  if (activity) await prependToList('activity', [{ id: rid(), ts: now, who: me.name, text: saved.brand + ' — ' + activity + ' (via Claude)' }], 200);
  if (notes.length) {
    await prependToList('notifications', notes, 500);
    const url = '/?p=' + encodeURIComponent(saved.id);
    const a = notes.filter(n => n.kind === 'assign').map(n => n.to);
    const m = notes.filter(n => n.kind === 'mention').map(n => n.to);
    try {
      if (a.length) await pushToNames(a, { title: me.name + ' assigned you ' + saved.brand, body: saved.brief || ('You are on ' + saved.brand + '.'), url, tag: 'p-' + saved.id });
      if (m.length) await pushToNames(m, { title: me.name + ' tagged you · ' + saved.brand, body: mentionText.slice(0, 140), url, tag: 'p-' + saved.id });
    } catch (e) { /* phone alerts are best effort */ }
  }
}
function result(message, data) { return { message, ...data }; }

// ---------- tools ----------
const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const wr = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const P_REF = { type: 'string', description: 'The prospect: its brand name (e.g. "Pronto") or its id.' };

const TOOLS = [
  {
    name: 'board_overview', title: 'Board overview', annotations: ro,
    description: 'Who you are signed in as, the stages with counts, the probability levels and what each needs, the team, document types, categories and priorities. Call this first when unsure.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(me) {
      const b = await readBoard();
      const mine = b.prospects.filter(p => R.assigneeNames(p.assignee, b.people).some(n => lc(n) === lc(me.name)));
      return result('Signed in as ' + me.name + '.', {
        you: me.name, today: todayISO(),
        stages: b.stages.map(s => ({ stage: s, prospects: b.prospects.filter(p => p.stage === s).length })),
        probability_levels: R.PROBS.map(lv => ({ level: lv.label + ' · ' + lv.name, needs: R.REQUIREMENTS[lv.key].map(r => r.label) })),
        rules: ['A prospect must reach 10% to leave ' + (b.stages[0] || 'New') + '.', 'Won needs 100%.', 'Probability is worked out automatically from what is filled in.'],
        team: b.people.map(p => p.name), document_types: b.docTypes, categories: b.categories, priorities: b.priorities,
        your_prospects: mine.length, total_prospects: b.prospects.length,
      });
    },
  },
  {
    name: 'list_prospects', title: 'List prospects', annotations: ro,
    description: 'Search and list prospects with their stage, assignee, probability and what is missing for the next level. Filter by text, stage, assignee ("me" for yours) or probability.',
    inputSchema: {
      type: 'object', additionalProperties: false, properties: {
        query: { type: 'string', description: 'Text to look for in brand, contact, tags or brief.' },
        stage: { type: 'string', description: 'Only this stage.' },
        assignee: { type: 'string', description: 'Only deals with this person on them. "me" means you.' },
        probability: { type: 'string', enum: ['unqualified', '10', '50', '75', '90', '100'], description: 'Only deals at this probability.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max results (default 30).' },
      },
    },
    async run(me, a) {
      const b = await readBoard();
      let list = b.prospects;
      if (a.query) { const q = lc(a.query); list = list.filter(p => [p.brand, p.contactPerson, p.contactEmail, p.tags, p.brief, p.category].some(x => lc(x).includes(q))); }
      if (a.stage) list = list.filter(p => lc(p.stage) === lc(a.stage));
      if (a.assignee) { const who = lc(a.assignee) === 'me' ? me.name : (teamName(b, a.assignee) || a.assignee); list = list.filter(p => R.assigneeNames(p.assignee, b.people).some(n => lc(n) === lc(who))); }
      if (a.probability) list = list.filter(p => (a.probability === 'unqualified' ? !R.probOf(p) : R.pct(p) === Number(a.probability)));
      const limit = Math.min(Number(a.limit) || 30, 100);
      return result(list.length + ' prospect' + (list.length === 1 ? '' : 's') + ' found' + (list.length > limit ? ', showing ' + limit : '') + '.', {
        count: list.length, prospects: list.slice(0, limit).map(p => summary(p, me, b)),
      });
    },
  },
  {
    name: 'get_prospect', title: 'Get a prospect', annotations: ro,
    description: 'Everything about one prospect: details, qualification answers, competitors, documents, the probability checklist and recent updates.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { prospect: P_REF }, required: ['prospect'] },
    async run(me, a) {
      const b = await readBoard();
      const p = findProspect(b, a.prospect);
      return result(p.brand + ' — ' + p.stage + ', ' + probText(p) + '.', { prospect: details(p, me, b) });
    },
  },
  {
    name: 'create_prospect', title: 'Add a prospect', annotations: wr,
    description: 'Add a new prospect to the first stage. You are its creator, and it is assigned to you unless you name others. Any detail field can be filled in at the same time.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { brand: { type: 'string', description: 'Brand or company name, e.g. "Shaadi.com".' }, allow_duplicate: { type: 'boolean', description: 'Add it even if a prospect with this name exists.' }, ...fieldSchema() },
      required: ['brand'],
    },
    async run(me, a) {
      const brand = str(a.brand);
      if (!brand) fail('Give the brand name.');
      if (brand.length > L.brand) fail('The brand name is too long.');
      let changed = [];
      const r = await commitProspect(me, (b) => {
        const dup = b.prospects.find(p => lc(p.brand) === lc(brand));
        if (dup && !a.allow_duplicate) fail(dup.brand + ' is already on the board (id ' + dup.id + ', ' + dup.stage + ', ' + (dup.assignee || 'unassigned') + '). Update it instead, or pass allow_duplicate.');
        const rec = {
          id: newProspectId(), brand, stage: b.stages[0] || 'New', assignee: me.name, priority: '', value: '', contactPerson: '', contactEmail: '', source: '',
          tags: '', category: '', brief: '', scope: '', nextMilestone: '', milestoneDate: '', deliverables: [], createdBy: me.name, added: day(),
          lastUpdateLabel: 'Just now', stalled: false, docs: [], updates: [], qualification: 'unqualified', probability: null, competitors: [], probHistory: [], _u: Date.now(),
        };
        changed = applyFields(b, rec, a);
        if (rec.nextMilestone) rec.updates.unshift({ author: me.name, date: stamp(), text: 'Next action: ' + rec.nextMilestone + (rec.milestoneDate ? ' by ' + rec.milestoneDate : ''), system: true });
        return { id: rec.id, record: rec };
      });
      if (r.error) fail(r.error);
      const s = r.saved;
      await afterSave(me, s, { activity: 'New prospect added to the board.', assigned: R.assigneeNames(s.assignee, r.board.people) });
      return result('Added ' + s.brand + ' to ' + s.stage + ' (' + probText(s) + ').', { prospect: summary(s, me, r.board), filled: changed.map(c => c.field) });
    },
  },
  {
    name: 'update_prospect', title: 'Update a prospect', annotations: { ...wr, idempotentHint: true },
    description: 'Fill in or change a prospect\'s details and qualification answers. Only pass the fields to change. Probability updates itself from what is filled in.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { prospect: P_REF, ...fieldSchema() }, required: ['prospect'] },
    async run(me, a) {
      let changed = [], beforeProb = null, beforeAssignees = [];
      const r = await commitProspect(me, (b) => {
        const p = findProspect(b, a.prospect);
        if (!canEdit(p, me, b)) fail('Only the people assigned to ' + p.brand + ' (' + (p.assignee || 'nobody') + '), its creator or Master can change it. You can still post an update.');
        beforeProb = probText(p);
        beforeAssignees = R.assigneeNames(p.assignee, b.people);
        const rec = { ...p, docs: toArr(p.docs), updates: toArr(p.updates) };
        changed = applyFields(b, rec, a);
        if (!changed.length) return { error: 'nochange', p };
        rec._u = Date.now(); rec.lastUpdateLabel = 'Just now';
        return { id: rec.id, record: rec };
      });
      if (r.error === 'nochange') { const b = await readBoard(); const p = findProspect(b, a.prospect); return result('Nothing changed: ' + p.brand + ' already has those values.', { prospect: summary(p, me, b) }); }
      if (r.error) fail(r.error);
      const s = r.saved;
      const added = R.assigneeNames(s.assignee, r.board.people).filter(n => !beforeAssignees.some(x => lc(x) === lc(n)));
      await afterSave(me, s, { activity: 'Updated ' + changed.map(c => c.field.replace(/_/g, ' ')).join(', ') + '.', assigned: added });
      const after = probText(s);
      return result('Updated ' + s.brand + ': ' + changed.map(c => c.field.replace(/_/g, ' ')).join(', ') + '. Probability ' + (after === beforeProb ? 'stays ' + after : beforeProb + ' → ' + after) + '.', {
        changed, prospect: summary(s, me, r.board),
      });
    },
  },
  {
    name: 'move_stage', title: 'Move to another stage', annotations: { ...wr, idempotentHint: true },
    description: 'Move a prospect to another board stage. Leaving the first stage needs 10% (intent call date + Brief document); Won needs 100% (signed Contract document). Lost and parked stages are always allowed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { prospect: P_REF, stage: { type: 'string', description: 'Stage name, as on the board.' } }, required: ['prospect', 'stage'] },
    async run(me, a) {
      let from = '';
      const r = await commitProspect(me, (b) => {
        const p = findProspect(b, a.prospect);
        const stage = b.stages.find(s => lc(s) === lc(a.stage));
        if (!stage) fail('There is no stage called "' + a.stage + '". Stages: ' + b.stages.join(', ') + '.');
        if (p.stage === stage) return { error: 'same', p };
        if (!canEdit(p, me, b)) fail('Only the people assigned to ' + p.brand + ', its creator or Master can move it.');
        const c = R.canMoveStage(p, stage, b.stages);
        if (!c.ok) {
          const need = c.needs100 ? 'p100' : 'p10';
          const missing = R.canSetProbability(p, need).missing.map(m => m.label);
          fail(c.reasons.map(x => x.label).join('. ') + '. Still missing: ' + (missing.join('; ') || 'nothing') + '.');
        }
        from = p.stage;
        const rec = { ...p, stage, _u: Date.now(), lastUpdateLabel: 'Just now', updates: [{ author: 'System', date: stamp(), text: 'Moved from ' + p.stage + ' to ' + stage + '.', system: true }, ...toArr(p.updates)] };
        return { id: rec.id, record: rec };
      });
      if (r.error === 'same') return result('It is already in ' + r.p.stage + '.', {});
      if (r.error) fail(r.error);
      await afterSave(me, r.saved, { activity: 'Moved to ' + r.saved.stage + '.' });
      return result('Moved ' + r.saved.brand + ' from ' + from + ' to ' + r.saved.stage + '.', { prospect: summary(r.saved, me, r.board) });
    },
  },
  {
    name: 'post_update', title: 'Post an update', annotations: wr,
    description: 'Post an update on a prospect under your name (anyone on the team can, even on deals they are not assigned to). Tag teammates with @Name to notify them.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { prospect: P_REF, text: { type: 'string', description: 'The update, in plain words.' } }, required: ['prospect', 'text'] },
    async run(me, a) {
      const text = str(a.text);
      if (!text) fail('Write the update.');
      if (text.length > L.text) fail('Keep an update under ' + L.text + ' characters.');
      let tagged = [];
      const r = await commitProspect(me, (b) => {
        const p = findProspect(b, a.prospect);
        tagged = [];
        for (const m of text.matchAll(/@([A-Za-z0-9_.\-]+)/g)) {
          const h = lc(m[1]);
          const person = b.people.find(x => lc(x.name) === h || lc(x.name).split(' ')[0] === h);
          if (person && !tagged.some(t => lc(t) === lc(person.name))) tagged.push(person.name);
        }
        const rec = { ...p, _u: Date.now(), lastUpdateLabel: 'Just now', updates: [{ author: me.name, date: stamp(), text, system: false }, ...toArr(p.updates)] };
        return { id: rec.id, record: rec };
      });
      if (r.error) fail(r.error);
      await addPeople(tagged);
      await afterSave(me, r.saved, { mentions: tagged, mentionText: text });
      return result('Posted on ' + r.saved.brand + (tagged.length ? ' and notified ' + tagged.join(', ') : '') + '.', {});
    },
  },
  {
    name: 'add_document', title: 'Add a document', annotations: wr,
    description: 'Add a document to a prospect\'s Docs: a link (Drive, Dropbox, Figma…), the file itself (file_base64 + file_name, up to 4 MB), or written content saved as a text document (text). A Brief counts towards 10%, a Contract towards 100%. Give exactly one of url, file_base64 or text.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['prospect', 'type'],
      properties: {
        prospect: P_REF,
        type: { type: 'string', description: 'Document type: Brief, Deck, Proposal, Contract or Other (see board_overview for this board\'s list).' },
        name: { type: 'string', description: 'Name to show, e.g. "Intent call brief".' },
        url: { type: 'string', description: 'A link to the document.' },
        text: { type: 'string', description: 'Content to save as a text document (notes, a brief, a transcript summary). Up to 200,000 characters.' },
        file_base64: { type: 'string', description: 'The file\'s bytes, base64-encoded. Use only when you have the actual file.' },
        file_name: { type: 'string', description: 'File name with extension when sending file_base64, e.g. "brief.pdf".' },
      },
    },
    async run(me, a) {
      const sources = ['url', 'text', 'file_base64'].filter(k => str(a[k]));
      if (sources.length !== 1) fail('Give exactly one of url, text or file_base64.');
      let board = await readBoard();
      const p = findProspect(board, a.prospect);
      if (!canEdit(p, me, board)) fail('Only the people assigned to ' + p.brand + ', its creator or Master can add documents.');
      const type = board.docTypes.find(t => lc(t) === lc(a.type));
      if (!type) fail('type must be one of: ' + board.docTypes.join(', ') + '.');
      let doc;
      let stored = null;
      if (a.url) {
        let url = str(a.url);
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        let u; try { u = new URL(url); } catch (e) { fail('That does not look like a link.'); }
        if (!/^https?:$/.test(u.protocol) || !/\.[a-z]{2,}$/i.test(u.hostname) || url.length > 2000) fail('That does not look like a link.');
        const name = (str(a.name) || u.hostname.replace(/^www\./, '')).slice(0, 200);
        doc = { type, name, url: u.href, note: me.name + ' · ' + day() };
      } else {
        if (!filesConfigured()) fail('File storage is not set up on this board yet, so only links can be added. Master can turn it on in the storage setup.');
        let bytes, fileName;
        if (a.text) {
          const t = String(a.text);
          if (t.length > 200000) fail('That text is too long to save (max 200,000 characters).');
          bytes = Buffer.from(t, 'utf8');
          fileName = (str(a.name) || (type + ' notes')).replace(/\.(txt|md)$/i, '').slice(0, 150) + '.txt';
        } else {
          const b64 = String(a.file_base64).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
          if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64)) fail('file_base64 is not valid base64.');
          bytes = Buffer.from(b64, 'base64');
          if (bytes.length > MAX_FILE_BYTES) fail('Files sent through Claude can be up to 4 MB. Attach bigger files on the board, or add a link.');
          fileName = str(a.file_name) || str(a.name);
          if (!/\.[a-z0-9]{1,5}$/i.test(fileName)) fail('Give file_name with its extension, e.g. brief.pdf.');
        }
        const s = await storeFromServer({ prospectId: p.id, name: fileName, bytes, uploadedBy: me.name });
        if (s.error) fail(s.error);
        stored = s.file;
        doc = { type, name: (str(a.name) && !a.text ? str(a.name) : stored.name).slice(0, 200), url: stored.url, fileId: stored.id, size: stored.size, mime: stored.mime, note: me.name + ' · ' + day() };
      }
      let beforeProb = probText(p);
      const r = await commitProspect(me, (b) => {
        const cur = findProspect(b, p.id);
        beforeProb = probText(cur);
        const rec = { ...cur, _u: Date.now(), lastUpdateLabel: 'Just now', docs: [...toArr(cur.docs), doc] };
        return { id: rec.id, record: rec };
      });
      if (r.error) {
        if (stored) {
          await sql`update atom_files set deleted_at = now() where id = ${stored.id}`.catch(() => {});
          const f = (await sql`select object_key from atom_files where id = ${stored.id}`.catch(() => []))[0];
          if (f) await s3client().send(new DeleteObjectCommand({ Bucket: CFG.bucket, Key: f.object_key })).catch(() => {});
        }
        fail(r.error);
      }
      await afterSave(me, r.saved, { activity: type + (stored ? ' file' : ' link') + ' added: ' + doc.name + '.' });
      const after = probText(r.saved);
      return result('Saved "' + doc.name + '" as ' + type + ' on ' + r.saved.brand + '. Probability ' + (after === beforeProb ? 'stays ' + after : beforeProb + ' → ' + after) + '.', {
        document: { type, name: doc.name, stored_as: stored ? 'file on the board (' + Math.max(1, Math.round(stored.size / 1024)) + ' KB)' : 'link' },
        prospect: summary(r.saved, me, r.board),
      });
    },
  },
  {
    name: 'list_my_todos', title: 'My to-dos', annotations: ro,
    description: 'Your private to-do list from the board\'s Home page (only you can see it).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { include_done: { type: 'boolean', description: 'Also list ticked items.' } } },
    async run(me, a) {
      const all = await listTodos(me.userId);
      const list = a.include_done ? all : all.filter(t => !t.done);
      const today = todayISO();
      return result(list.length + ' to-do' + (list.length === 1 ? '' : 's') + '.', {
        today, todos: list.map(t => ({ id: t.id, text: t.text, due: t.due, done: t.done, overdue: !t.done && !!t.due && t.due < today })),
      });
    },
  },
  {
    name: 'add_todo', title: 'Add a to-do', annotations: wr,
    description: 'Add an item to your private to-do list, optionally with a due date.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, due: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['text'] },
    async run(me, a) {
      const r = await createTodo(me.userId, a.text, a.due || null);
      if (r.error) fail(r.error);
      return result('Added to your to-dos: ' + r.todo.text + (r.todo.due ? ' (due ' + r.todo.due + ')' : '') + '.', { todo: r.todo });
    },
  },
  {
    name: 'update_todo', title: 'Tick or change a to-do', annotations: { ...wr, idempotentHint: true },
    description: 'Tick off (done: true), untick, rename or re-date one of your to-dos. Get ids from list_my_todos.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, done: { type: 'boolean' }, text: { type: 'string' }, due: { type: 'string', description: 'YYYY-MM-DD, or empty to clear' } }, required: ['id'] },
    async run(me, a) {
      const r = await updateTodo(me.userId, a.id, { done: a.done, text: a.text, due: a.due === undefined ? undefined : (a.due || null) });
      if (r.error) fail(r.error);
      return result((r.todo.done ? 'Ticked: ' : 'Updated: ') + r.todo.text + '.', { todo: r.todo });
    },
  },
];
const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));
const toolList = () => TOOLS.map(({ run, ...t }) => t);

// ---------- JSON-RPC ----------
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
async function handle(msg, me) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'Invalid request');
  const isNotification = msg.id === undefined;
  if (isNotification) return null;
  const id = msg.id;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (msg.method) {
    case 'initialize': {
      const asked = String(params.protocolVersion || '');
      return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS } };
    }
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: toolList() } };
    case 'resources/list': return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'prompts/list': return { jsonrpc: '2.0', id, result: { prompts: [] } };
    case 'tools/call': {
      const tool = TOOL_MAP.get(String(params.name || ''));
      if (!tool) return rpcError(id, -32602, 'Unknown tool: ' + params.name);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const out = await tool.run(me, args);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false } };
      } catch (e) {
        if (!(e instanceof UserError)) console.error('[mcp]', tool.name, e);
        const message = e instanceof UserError ? e.message : 'Something went wrong on the board. Try again.';
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } };
      }
    }
    default: return rpcError(id, -32601, 'Method not found: ' + msg.method);
  }
}

const ALLOWED_ORIGINS = ['https://claude.ai', 'https://claude.com'];
export default async (req) => {
  const hdrs = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  try {
    const o = req.headers.get('origin');
    if (o && o !== origin(req) && !ALLOWED_ORIGINS.includes(o)) return new Response(JSON.stringify({ error: 'origin_not_allowed' }), { status: 403, headers: hdrs });
    if (req.method !== 'POST') return new Response(JSON.stringify(rpcError(null, -32000, 'Use POST. This server does not open event streams.')), { status: 405, headers: { ...hdrs, Allow: 'POST' } });
    const auth = await requireBearer(req);
    if (auth.response) return auth.response;
    if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return new Response(JSON.stringify(rpcError(null, -32600, 'Request too large')), { status: 413, headers: hdrs });
    let body;
    try { body = JSON.parse(await req.text()); } catch (e) { return new Response(JSON.stringify(rpcError(null, -32700, 'Parse error')), { status: 400, headers: hdrs }); }
    const batch = Array.isArray(body);
    const msgs = batch ? body.slice(0, 20) : [body];
    const out = [];
    for (const m of msgs) { const r = await handle(m, auth.user); if (r) out.push(r); }
    if (!out.length) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    return new Response(JSON.stringify(batch ? out : out[0]), { status: 200, headers: hdrs });
  } catch (e) {
    console.error('[mcp]', e);
    return new Response(JSON.stringify(rpcError(null, -32603, 'Internal error')), { status: 500, headers: hdrs });
  }
};
export const config = { path: ['/mcp', '/mcp/'] };
