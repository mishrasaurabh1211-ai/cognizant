import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSchemeAdapter, extractEffectiveFailedRules } from '../runtime/scheme_adapter.js';
import { createAppController } from '../runtime/app_controller.js';

const manifest = JSON.parse(fs.readFileSync('data/schemes/source_audit_manifest.json', 'utf8'));
const fieldCatalog = JSON.parse(fs.readFileSync('data/field_labels.json', 'utf8'));
const schemes = manifest.schemes.map((entry) =>
  JSON.parse(fs.readFileSync(`data/schemes/${entry.file}`, 'utf8'))
);

function makeController(opts = {}) {
  const adapter = createSchemeAdapter({ schemes, fieldCatalog, manifest });
  const controller = createAppController({ schemeAdapter: adapter, ...opts });
  return { adapter, controller };
}

test('F01 & F08: loads all 10 production schemes and preserves unverified status honestly', () => {
  const { adapter, controller } = makeController();
  assert.equal(adapter.getSchemes().length, 10);

  const state = controller.getState();
  assert.equal(state.evaluationResults.length, 10);
  assert.equal(state.evaluationVersion, 0);
  for (const res of state.evaluationResults) {
    assert.equal(res.status, 'unknown');
    assert.equal(res.uiStatus, 'needs_more_info');
    assert.equal(res.isVerified, false);
    assert.equal(res.verification_status, 'unverified');
    assert.ok(res.primarySourceUrl);
  }
});

test('F02 & F04: localized search, locale switch preserves profile & translates names/labels', () => {
  const { controller } = makeController();
  controller.updateProfileField('age', 28);
  const vBefore = controller.getState().evaluationVersion;

  const locRes = controller.setLocale('bn');
  assert.equal(locRes.ok, true);
  assert.equal(controller.getState().uiLocale, 'bn');
  assert.equal(controller.getState().profile.age, 28);
  assert.equal(controller.getState().evaluationVersion, vBefore);

  const results = controller.evaluateEligibility({ query: 'লক্ষ্মীর' });
  assert.equal(results.length, 1);
  assert.equal(results[0].scheme_id, 'lakshmir_bhandar_v1');
  assert.equal(results[0].displayNameLocale, 'bn');
  assert.equal(results[0].isFallbackName, false);
});

test('F05: atomic batch patch evaluates once, preserves 0/false, and rejects invalid without wiping valid state', () => {
  const { controller } = makeController();
  let notifications = 0;
  const unsub = controller.subscribe(() => {
    notifications += 1;
  });

  const r1 = controller.patchProfile(
    { age: 0, already_enrolled_apy: false, gender: 'Female', fake_pii: 'blocked' },
    { source: 'manual' }
  );

  assert.equal(r1.ok, false);
  assert.equal(r1.partial, true);
  assert.deepEqual(r1.updatedFields, ['age', 'already_enrolled_apy', 'gender']);
  assert.equal(r1.rejectedFields.length, 1);
  assert.equal(r1.evaluationVersion, 1);
  assert.equal(notifications, 1);

  const state = controller.getState();
  assert.equal(state.profile.age, 0);
  assert.equal(state.profile.already_enrolled_apy, false);
  assert.equal(state.profile.gender, 'female');

  // Invalid overwrite must preserve existing valid age=0 and must not reevaluate
  const r2 = controller.updateProfileField('age', -5);
  assert.equal(r2.ok, false);
  assert.equal(controller.getState().profile.age, 0);
  assert.equal(controller.getState().evaluationVersion, 1);
  assert.equal(notifications, 1);

  // Identical value is a no-op (no reevaluation)
  const r3 = controller.patchProfile({ age: 0 }, { source: 'agent' });
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.unchangedFields, ['age']);
  assert.equal(controller.getState().profileMetadata.age.source, 'manual');
  assert.equal(controller.getState().evaluationVersion, 1);

  unsub();
});

test('Section 4 conflict matrix: manual survives agent conflict, confirmation promotes to manual, stale confirmation rejected', () => {
  const { controller } = makeController();
  controller.updateProfileField('age', 30);

  // Conflicting agent patch must NOT overwrite manual age=30
  const agentPatch = controller.patchProfile({ age: 40 }, { source: 'agent' });
  assert.equal(agentPatch.ok, false);
  assert.equal(agentPatch.conflicts.length, 1);
  assert.equal(agentPatch.conflicts[0].reason, 'manual_vs_agent');
  assert.equal(controller.getState().profile.age, 30);

  // Confirming conflict applies new value with manual provenance
  const confId = agentPatch.conflicts[0].conflictId;
  const resolved = controller.resolveProfileConflict(confId, 'accept');
  assert.equal(resolved.ok, true);
  assert.equal(controller.getState().profile.age, 40);
  assert.equal(controller.getState().profileMetadata.age.source, 'manual');

  // Agent vs agent conflict also requests clarification
  controller.patchProfile({ gender: 'female' }, { source: 'agent' });
  const c2 = controller.patchProfile({ gender: 'male' }, { source: 'agent' });
  assert.equal(c2.conflicts.length, 1);
  assert.equal(c2.conflicts[0].reason, 'agent_vs_agent');

  // Manual edit supersedes pending conflict -> old conflictId must fail as stale
  controller.updateProfileField('gender', 'other');
  const stale = controller.resolveProfileConflict(c2.conflicts[0].conflictId, 'accept');
  assert.equal(stale.ok, false);
  assert.equal(controller.getState().profile.gender, 'other');
});

test('F07: failed branch inside a passing OR (any) group is excluded from effectiveFailedRules', () => {
  const clause = {
    id: 'root',
    combinator: 'all',
    outcome: 'true',
    children: [
      { id: 'age_check', field: 'age', op: 'gte', expected: 18, observed: 25, outcome: 'true' },
      {
        id: 'or_group',
        combinator: 'any',
        outcome: 'true',
        children: [
          { id: 'branch_a', field: 'is_sc_st', op: 'eq', expected: true, observed: false, outcome: 'false' },
          { id: 'branch_b', field: 'is_general', op: 'eq', expected: true, observed: true, outcome: 'true' },
        ],
      },
    ],
  };

  assert.deepEqual(extractEffectiveFailedRules(clause), []);
});

test('F10, F11 & A06: resetConversation preserves profile, resetSession clears it, stale patches are rejected', () => {
  const cancellations = [];
  const { controller } = makeController();
  controller.onCancel((evt) => cancellations.push(evt.reason));

  controller.setLocale('hi');
  controller.updateProfileField('age', 35);
  const oldSession = controller.getState().sessionId;
  const oldGen = controller.getConversationGeneration();

  // Reset conversation preserves profile & locale, bumps generation, cancels pending
  controller.resetConversation();
  assert.equal(controller.getState().profile.age, 35);
  assert.equal(controller.getState().uiLocale, 'hi');
  assert.equal(controller.getState().sessionId, oldSession);
  assert.equal(controller.getConversationGeneration(), oldGen + 1);

  // Stale agent patch from previous generation must be rejected
  const stalePatch = controller.patchProfile(
    { gender: 'female' },
    { source: 'agent', expectedSessionId: oldSession, expectedConversationGeneration: oldGen }
  );
  assert.equal(stalePatch.stale, true);
  assert.equal(controller.getState().profile.gender, undefined);

  // Reset session clears profile & starts new session while preserving locale
  controller.resetSession();
  const after = controller.getState();
  assert.notEqual(after.sessionId, oldSession);
  assert.deepEqual(after.profile, {});
  assert.equal(after.evaluationVersion, 0);
  assert.equal(after.uiLocale, 'hi');
  assert.equal(after.evaluationResults.length, 10);
  assert.deepEqual(cancellations, ['reset_conversation', 'reset_session']);
});
