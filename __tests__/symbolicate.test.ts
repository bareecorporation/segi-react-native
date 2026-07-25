import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureSegiSymbolication,
  isSegiSymbolicationReady,
  resetSegiSymbolication,
  symbolicateSegiStack,
} from '../src/symbolicate';

/**
 * Index covering two frames of the same file. `off` is delta-encoded, so these are
 * absolute offsets 1000 (line 32, `fetchPlaces`) and 2000 (line 36, `toFixed`).
 */
const INDEX = {
  v: 1,
  sources: ['/src/screens/BikeMapScreen/hooks/usePlaceData.ts', '/node_modules/react-native/index.js'],
  names: ['fetchPlaces', 'toFixed'],
  off: [1000, 1000, 500],
  src: [0, 0, 1],
  line: [32, 36, 384],
  name: [0, 1, -1],
};

const IOS_BUNDLE =
  '/var/mobile/Containers/Data/Application/2EF02179/Library/Application Support/CodePush/30b2ff2d/CodePush/main.jsbundle';

function stackOf(...offsets: number[]): string {
  return [
    'TypeError: undefined is not a function',
    ...offsets.map(o => `    at anonymous (address at ${IOS_BUNDLE}:1:${o})`),
  ].join('\n');
}

afterEach(() => {
  resetSegiSymbolication();
});

describe('symbolicateSegiStack', () => {
  it('resolves app bundle frames to source positions', async () => {
    const readTextFile = vi.fn().mockResolvedValue(JSON.stringify(INDEX));
    configureSegiSymbolication({ readTextFile });

    const out = await symbolicateSegiStack(stackOf(2100, 1500));

    expect(out).toBe(
      [
        'TypeError: undefined is not a function',
        '    at toFixed (/src/screens/BikeMapScreen/hooks/usePlaceData.ts:36)',
        '    at fetchPlaces (/src/screens/BikeMapScreen/hooks/usePlaceData.ts:32)',
      ].join('\n'),
    );
    // The index is read from the bundle's own directory — no bundle-manager API involved.
    expect(readTextFile).toHaveBeenCalledWith(
      '/var/mobile/Containers/Data/Application/2EF02179/Library/Application Support/CodePush/30b2ff2d/CodePush/segi-symbols.json',
    );
  });

  it('leaves Hermes internal and native frames untouched', async () => {
    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue(JSON.stringify(INDEX)),
    });

    const stack = [
      'TypeError: undefined is not a function',
      `    at anonymous (address at ${IOS_BUNDLE}:1:2100)`,
      '    at next (native)',
      '    at anonymous (address at InternalBytecode.js:1:6832)',
      '    at tryCallTwo (address at InternalBytecode.js:1:1329)',
    ].join('\n');

    const out = (await symbolicateSegiStack(stack))!.split('\n');

    expect(out[1]).toContain('/src/screens/BikeMapScreen/hooks/usePlaceData.ts:36');
    // Feeding these through our index would invent plausible but wrong locations.
    expect(out[2]).toBe('    at next (native)');
    expect(out[3]).toBe('    at anonymous (address at InternalBytecode.js:1:6832)');
    expect(out[4]).toBe('    at tryCallTwo (address at InternalBytecode.js:1:1329)');
  });

  it('handles Android bundle paths', async () => {
    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue(JSON.stringify(INDEX)),
    });
    const android =
      '/data/user/0/kr.co.reitwagen.app/files/CodePush/abc123/CodePush/index.android.bundle';

    const out = await symbolicateSegiStack(
      `Error: boom\n    at foo (address at ${android}:1:2100)`,
    );

    expect(out).toContain('/src/screens/BikeMapScreen/hooks/usePlaceData.ts:36');
  });

  it('keeps the original stack when the index is missing', async () => {
    const readTextFile = vi.fn().mockRejectedValue(new Error('ENOENT'));
    configureSegiSymbolication({ readTextFile });

    const stack = stackOf(2100);
    expect(await symbolicateSegiStack(stack)).toBe(stack);

    // A missing index is permanent for that bundle — do not retry on every event.
    await symbolicateSegiStack(stack);
    expect(readTextFile).toHaveBeenCalledTimes(1);
  });

  it('keeps the original stack for malformed or oversized indexes', async () => {
    const stack = stackOf(2100);

    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue('not json'),
    });
    expect(await symbolicateSegiStack(stack)).toBe(stack);

    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue(JSON.stringify({ ...INDEX, v: 99 })),
    });
    expect(await symbolicateSegiStack(stack)).toBe(stack);

    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue(JSON.stringify(INDEX)),
      maxBytes: 10,
    });
    expect(await symbolicateSegiStack(stack)).toBe(stack);
  });

  it('is inert without configuration and for stacks without bundle frames', async () => {
    const stack = stackOf(2100);
    expect(await symbolicateSegiStack(stack)).toBe(stack);
    expect(await symbolicateSegiStack(undefined)).toBeUndefined();

    const readTextFile = vi.fn().mockResolvedValue(JSON.stringify(INDEX));
    configureSegiSymbolication({ readTextFile });
    const nativeOnly = 'Error: boom\n    at next (native)';
    expect(await symbolicateSegiStack(nativeOnly)).toBe(nativeOnly);
    expect(readTextFile).not.toHaveBeenCalled();
  });

  it('reports readiness so fatal events can skip a cold load', async () => {
    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue(JSON.stringify(INDEX)),
    });

    expect(isSegiSymbolicationReady()).toBe(false);
    await symbolicateSegiStack(stackOf(2100));
    expect(isSegiSymbolicationReady()).toBe(true);
  });

  it('leaves frames raw past a boundary marker instead of guessing', async () => {
    // The build pipeline emits `src: -1` rows at function starts it has no data for.
    // Without them an address inside such a function would bind to the previous entry
    // and be reported in the wrong file — silently.
    configureSegiSymbolication({
      readTextFile: vi.fn().mockResolvedValue(
        JSON.stringify({
          v: 1,
          sources: ['/src/a.ts'],
          names: ['known'],
          off: [1000, 1000],
          src: [0, -1],
          line: [10, -1],
          name: [0, -1],
        }),
      ),
    });

    const out = (await symbolicateSegiStack(stackOf(1500, 2500)))!.split('\n');

    expect(out[1]).toBe('    at known (/src/a.ts:10)');
    expect(out[2]).toContain('main.jsbundle:1:2500');
  });

  it('reads the index once for repeated errors', async () => {
    const readTextFile = vi.fn().mockResolvedValue(JSON.stringify(INDEX));
    configureSegiSymbolication({ readTextFile });

    await Promise.all([
      symbolicateSegiStack(stackOf(2100)),
      symbolicateSegiStack(stackOf(1500)),
    ]);
    await symbolicateSegiStack(stackOf(2100));

    expect(readTextFile).toHaveBeenCalledTimes(1);
  });
});
