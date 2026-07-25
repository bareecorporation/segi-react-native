/**
 * On-device stack symbolication for Hermes bundles.
 *
 * Release bundles are Hermes bytecode, so JS frames carry a bytecode offset instead of a
 * source position:
 *
 *     at anonymous (address at /var/.../CodePush/<hash>/CodePush/main.jsbundle:1:6667710)
 *
 * Those offsets can only be resolved with the sourcemap of that exact bundle. Instead of
 * shipping the map (tens of MB) or symbolicating server-side, the build pipeline drops a
 * compact **symbol index** next to the bundle, and this module resolves frames in-process
 * right before the event is sent — so the ingest server needs no sourcemap support at all.
 *
 * The index path is derived from the crash's own frames: the bundle's absolute path is in
 * the frame text, and the index sits beside it. No bundle-manager API is involved, which
 * keeps this working for OTA (CodePush) and plain bundles alike.
 *
 * The SDK stays dependency-free: React Native core has no filesystem, so the host app
 * injects a reader (`expo-file-system`, `react-native-file-access`, …).
 *
 * Everything here is best-effort: any failure returns the original stack unchanged.
 */

export interface SegiSymbolicationOptions {
  /** Reads a file as UTF-8 text. Required — RN core has no filesystem. */
  readTextFile: (absolutePath: string) => Promise<string>;
  /** Index file name, as placed next to the JS bundle. Default `segi-symbols.json`. */
  indexFileName?: string;
  /** Budget for loading + parsing the index. Default 3000ms. */
  timeoutMs?: number;
  /**
   * How long the parsed index stays in memory after last use. Default 30000ms.
   * The index costs a few MB resident, so it is released when errors stop arriving.
   */
  retainMs?: number;
  /** Refuse indexes larger than this (bytes read as text). Default 32MB. */
  maxBytes?: number;
}

/** Shape written by the build pipeline. Parallel arrays; `off` is delta-encoded. */
interface SymbolIndexFile {
  v: number;
  sources: string[];
  names: string[];
  off: number[];
  src: number[];
  line: number[];
  name: number[];
}

interface LoadedIndex {
  offsets: Int32Array;
  src: Int32Array;
  line: Int32Array;
  name: Int32Array;
  sources: string[];
  names: string[];
}

const BUNDLE_NAMES = ['main.jsbundle', 'index.android.bundle'];
// `at fn (address at /abs/path/main.jsbundle:1:6667710)` — iOS paths contain spaces
// ("Library/Application Support"), so the path class must allow them.
const FRAME_RE = new RegExp(
  `^(\\s*at\\s+)(.+?)\\s*\\((?:address at )?(\\/[^\\n]*?(?:${BUNDLE_NAMES.map(escapeRe).join(
    '|',
  )})):(\\d+):(\\d+)\\)\\s*$`,
);

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let _options: SegiSymbolicationOptions | null = null;
let _cache: { path: string; index: LoadedIndex } | null = null;
let _inFlight: Promise<LoadedIndex | null> | null = null;
let _releaseTimer: ReturnType<typeof setTimeout> | null = null;
/** Paths already known to be unusable — never retried, so failures cost one attempt. */
const _failed = new Set<string>();

export function configureSegiSymbolication(
  options: SegiSymbolicationOptions | null,
): void {
  _options = options;
  _cache = null;
  _inFlight = null;
  _failed.clear();
}

/** True when an index is parsed and resident (used to keep the fatal path fast). */
export function isSegiSymbolicationReady(): boolean {
  return _cache != null;
}

/** Test seam. */
export function resetSegiSymbolication(): void {
  configureSegiSymbolication(null);
  if (_releaseTimer) {
    clearTimeout(_releaseTimer);
    _releaseTimer = null;
  }
}

function scheduleRelease(retainMs: number): void {
  if (_releaseTimer) {
    clearTimeout(_releaseTimer);
  }
  if (retainMs <= 0 || typeof setTimeout !== 'function') {
    return;
  }
  _releaseTimer = setTimeout(() => {
    _cache = null;
    _releaseTimer = null;
  }, retainMs);
  // Never hold the event loop / keep the app awake for this.
  (_releaseTimer as unknown as { unref?: () => void })?.unref?.();
}

function dirnameOf(filePath: string): string {
  const slash = filePath.lastIndexOf('/');
  return slash <= 0 ? '' : filePath.slice(0, slash);
}

function prepare(file: SymbolIndexFile): LoadedIndex | null {
  if (!file || file.v !== 1 || !Array.isArray(file.off)) {
    return null;
  }
  const count = file.off.length;
  if (count === 0 || file.src.length !== count) {
    return null;
  }

  const offsets = new Int32Array(count);
  let running = 0;
  for (let i = 0; i < count; i++) {
    running += file.off[i] ?? 0;
    offsets[i] = running;
  }

  return {
    offsets,
    src: Int32Array.from(file.src),
    line: Int32Array.from(file.line),
    name: Int32Array.from(file.name),
    sources: file.sources ?? [],
    names: file.names ?? [],
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  if (!(timeoutMs > 0)) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function loadIndex(indexPath: string): Promise<LoadedIndex | null> {
  const options = _options;
  if (!options) {
    return null;
  }
  if (_cache?.path === indexPath) {
    scheduleRelease(options.retainMs ?? 30000);
    return _cache.index;
  }
  if (_failed.has(indexPath)) {
    return null;
  }
  if (_inFlight) {
    return _inFlight;
  }

  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  _inFlight = (async () => {
    try {
      const text = await options.readTextFile(indexPath);
      if (typeof text !== 'string' || text.length === 0 || text.length > maxBytes) {
        _failed.add(indexPath);
        return null;
      }
      const index = prepare(JSON.parse(text) as SymbolIndexFile);
      if (!index) {
        _failed.add(indexPath);
        return null;
      }
      _cache = { path: indexPath, index };
      scheduleRelease(options.retainMs ?? 30000);
      return index;
    } catch {
      // Missing index (bundle built before this feature, or a store build) is normal.
      _failed.add(indexPath);
      return null;
    } finally {
      _inFlight = null;
    }
  })();

  return withTimeout(_inFlight, options.timeoutMs ?? 3000);
}

/** Greatest indexed offset <= `offset`. */
function lookup(index: LoadedIndex, offset: number) {
  const {offsets} = index;
  let lo = 0;
  let hi = offsets.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((offsets[mid] ?? Number.POSITIVE_INFINITY) <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) {
    return null;
  }
  const sourceIdx = index.src[found] ?? -1;
  const source = sourceIdx >= 0 ? index.sources[sourceIdx] : undefined;
  if (!source) {
    return null;
  }
  const line = index.line[found] ?? -1;
  const nameIdx = index.name[found] ?? -1;
  return {
    source,
    line: line >= 0 ? line : undefined,
    name: nameIdx >= 0 ? index.names[nameIdx] : undefined,
  };
}

/**
 * Resolves the app-bundle frames of `stack`. Non-bundle frames (`InternalBytecode.js`
 * from Hermes' async/Promise polyfills, `[native code]`, native crash frames) are left
 * untouched — running their offsets through our index would invent plausible-looking but
 * wrong locations.
 *
 * Returns the original stack when symbolication is unavailable or nothing matched.
 */
export async function symbolicateSegiStack(
  stack: string | undefined,
): Promise<string | undefined> {
  if (!stack || !_options) {
    return stack;
  }

  const lines = stack.split('\n');
  const matches: Array<{ i: number; parts: RegExpMatchArray }> = [];
  let bundlePath: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i]?.match(FRAME_RE);
    if (parts) {
      matches.push({ i, parts });
      bundlePath = bundlePath ?? parts[3];
    }
  }
  if (!bundlePath || matches.length === 0) {
    return stack;
  }

  const indexPath = `${dirnameOf(bundlePath)}/${
    _options.indexFileName ?? 'segi-symbols.json'
  }`;
  let index: LoadedIndex | null;
  try {
    index = await loadIndex(indexPath);
  } catch {
    return stack;
  }
  if (!index) {
    return stack;
  }

  let resolved = 0;
  for (const { i, parts } of matches) {
    const [, indent = '', fnName = '', , , column] = parts;
    const position = column == null ? null : lookup(index, Number(column));
    if (!position) {
      continue;
    }
    resolved++;
    const name = position.name ?? fnName;
    const where =
      position.line != null ? `${position.source}:${position.line}` : position.source;
    lines[i] = `${indent}${name} (${where})`;
  }

  return resolved > 0 ? lines.join('\n') : stack;
}
