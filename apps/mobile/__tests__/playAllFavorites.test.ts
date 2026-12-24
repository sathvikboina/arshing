// Follow-up pass: Play All places unlocked favorites first, lightly shuffles
// each group with smartShuffle, excludes locked items, and leaves Sleep Queue
// ordering untouched.
import {
  favoritesFirstShuffle,
  smartShuffle,
  type ShuffleCandidate,
} from '../src/utils/smartShuffle';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Item extends ShuffleCandidate {
  id: string;
}

function item(id: string, is_favorite: 0 | 1, is_clip_locked: 0 | 1 = 0): Item {
  return { id, is_favorite, is_clip_locked, played_count: 0, last_played_at: null };
}

describe('Favorites-first Play All ordering', () => {
  const favorites = [item('f1', 1), item('f2', 1), item('f3', 1)];
  const others = [item('o1', 0), item('o2', 0), item('o3', 0)];
  const lockedFav = item('lf', 1, 1);
  const lockedOther = item('lo', 0, 1);
  // Interleave input order so partitioning (not just preserving input order) is required.
  const input = [others[0], favorites[0], lockedFav, others[1], favorites[1], lockedOther, others[2], favorites[2]];

  test('all favorited unlocked items come before non-favorites and locked are excluded', () => {
    const ordered = favoritesFirstShuffle(input, { now: 0, rng: () => 0.99 });
    const ids = ordered.map((i) => i.id);
    expect(ids).toHaveLength(6);
    expect(ids).not.toContain('lf');
    expect(ids).not.toContain('lo');
    expect(ids.slice(0, 3).sort()).toEqual(['f1', 'f2', 'f3']);
    expect(ids.slice(3).sort()).toEqual(['o1', 'o2', 'o3']);
  });

  test('shuffling is preserved within each group using smartShuffle', () => {
    const rng = () => 0.99; // smartShuffle picks the last remaining item.
    const ordered = favoritesFirstShuffle(input, { now: 0, rng });
    expect(ordered.map((i) => i.id)).toEqual(['f3', 'f2', 'f1', 'o3', 'o2', 'o1']);
    // Same deterministic seed produces the same group orders as smartShuffle itself.
    expect(ordered.slice(0, 3).map((i) => i.id)).toEqual(
      smartShuffle(favorites, { now: 0, rng }).map((i) => i.id)
    );
    expect(ordered.slice(3).map((i) => i.id)).toEqual(
      smartShuffle(others, { now: 0, rng }).map((i) => i.id)
    );
  });

  test('supports camelCase favorite/lock flags and one-item groups', () => {
    expect(
      favoritesFirstShuffle(
        [
          { id: 'a', isFavorite: false, isClipLocked: false },
          { id: 'b', isFavorite: true, isClipLocked: false },
          { id: 'c', isFavorite: true, isClipLocked: true },
        ],
        { now: 0, rng: () => 0 }
      ).map((i) => i.id)
    ).toEqual(['b', 'a']);
  });

  test('Home and Vault Play All use favoritesFirstShuffle; Sleep Queue stays separate', () => {
    const root = path.resolve(__dirname, '..');
    const home = fs.readFileSync(path.join(root, 'src/screens/HomeScreen.tsx'), 'utf8');
    const vault = fs.readFileSync(path.join(root, 'src/screens/VaultScreen.tsx'), 'utf8');
    for (const source of [home, vault]) {
      expect(source).toContain('favoritesFirstShuffle');
      expect(source).not.toContain('smartShuffle(playable');
      expect(source).not.toContain('playableInTab);');
    }
    expect(home).toContain('isPlayable(clip) && clip.is_clip_locked !== 1');
    expect(vault).toContain('isPlayable(clip) && clip.is_clip_locked !== 1');
    // Sleep Audio Queue still builds from all playable clips.
    expect(vault).not.toContain('clipsRef.current.filter(isPlayable &&');
    expect(vault).toContain('const queue = clipsRef.current.filter(isPlayable).map(toPlayable);');
    // Copy no longer exposes the old delete distinction.
    const strings = fs.readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8');
    expect(strings).toContain("deleteKissTitle: 'Delete this kiss?'");
    expect(strings).toContain("deleteMomentTitle: 'Delete this moment?'");
    expect(strings).toContain('This deletes it for both of you');
    expect(strings).not.toContain('Remove from my vault');
  });
});
