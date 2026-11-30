import { describe, it, expect } from 'vitest';
import {
  MEMBER_SCOPES, MEMBER_GROUPS, EXTRA_GROUPS, EXTRA_SCOPE_SETS, EXTRA_KEYS,
  scopesFor, groupsRequested, groupsForUi,
} from './scopes.js';
import { SCOPE, SCOPE_GROUPS, SCOPE_GROUP_IDS } from './utils/esiScopes.js';

// The fork's tiers (member set + admin-assigned extras) expressed in upstream's
// scope groups. If upstream regroups its scopes these fail, which is the point:
// the web's "Needs X. Enable" prompts follow the groups.

const scopesOf = (groups: readonly (typeof SCOPE_GROUP_IDS)[number][]) =>
  [...new Set(groups.flatMap((g) => SCOPE_GROUPS[g]))].sort();

describe('scope tiers vs upstream scope groups', () => {
  it('the member groups are exactly the member scopes', () => {
    expect(scopesOf(MEMBER_GROUPS)).toEqual([...MEMBER_SCOPES].sort());
  });

  it("each extra's groups are exactly its scopes (windows is upstream's ungrouped scope)", () => {
    for (const k of EXTRA_KEYS) {
      const want = [...EXTRA_SCOPE_SETS[k]].sort();
      if (k === 'windows') {
        expect(EXTRA_GROUPS[k]).toEqual([]);
        expect(want).toEqual([SCOPE.openWindow]);
      } else {
        expect(scopesOf(EXTRA_GROUPS[k])).toEqual(want);
      }
    }
  });

  it('every upstream group belongs to the member set, an extra, or clones', () => {
    const covered = new Set<string>([...MEMBER_GROUPS, 'clones', ...EXTRA_KEYS.flatMap((k) => EXTRA_GROUPS[k])]);
    expect(SCOPE_GROUP_IDS.filter((g) => !covered.has(g))).toEqual([]);
  });
});

describe('groupsRequested', () => {
  it('a member login asks for the member groups only', () => {
    expect(groupsRequested([], false)).toEqual(['location', 'ship', 'waypoints', 'citadels']);
  });

  it('adds clones when the deployment enabled it, and the groups behind assigned extras', () => {
    expect(groupsRequested([], true)).toContain('clones');
    expect(groupsRequested(['standings', 'windows'], false))
      .toEqual(['location', 'ship', 'waypoints', 'standings', 'orgStandings', 'citadels']);
    expect(groupsRequested(['structures', 'fleet', 'nonsense'], false))
      .toEqual(['location', 'ship', 'waypoints', 'citadels', 'fleet', 'director']);
  });
});

describe('groupsForUi', () => {
  const member = scopesFor([], false);

  it('a member with no extras is told nothing is missing', () => {
    // clones is not behind an extra: it is reported as the token has it.
    expect(groupsForUi(member, [])).toEqual(SCOPE_GROUP_IDS.filter((g) => g !== 'clones'));
  });

  it('an assigned extra the token lacks is reported missing, so the app can prompt', () => {
    const held = groupsForUi(member, ['standings']);
    expect(held).not.toContain('standings');
    expect(held).not.toContain('orgStandings');
    expect(held).toContain('fleet');     // not assigned: nothing to enable
    expect(held).toContain('director');
  });

  it('an assigned extra the token carries is held', () => {
    const held = groupsForUi(scopesFor(['standings', 'fleet'], false), ['standings', 'fleet']);
    expect(held).toEqual(expect.arrayContaining(['standings', 'orgStandings', 'fleet']));
  });

  it('scopes not recorded yet count as held, as upstream treats them', () => {
    expect(groupsForUi(null, ['standings', 'structures', 'fleet'])).toEqual([...SCOPE_GROUP_IDS]);
  });
});
