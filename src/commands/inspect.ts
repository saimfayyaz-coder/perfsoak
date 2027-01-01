import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectDevice, findAdb, type Adb } from '../lib/adb.ts';
import { runToFile, sleep } from '../lib/exec.ts';
import { heading, info, printJson, warn } from '../lib/out.ts';
import { store } from '../project/store.ts';

export interface UiNode {
  cls: string;
  id: string | null;
  text: string | null;
  desc: string | null;
  clickable: boolean;
  scrollable: boolean;
  editable: boolean;
  bounds: string;
  depth: number;
}

export interface ScreenSummary {
  focus: string | null;
  nodeCount: number;
  maxDepth: number;
  images: number;
  scrollables: UiNode[];
  inputs: UiNode[];
  actions: UiNode[];
  texts: string[];
  /** testIDs / resource ids on screen: the most stable selectors. */
  ids: string[];
}

/** Parses a uiautomator XML dump into the parts that matter for writing flows and judging weight. */
export function summarize(xml: string, pkg: string | null): ScreenSummary {
  const nodes: UiNode[] = [];
  let depth = 0;
  let maxDepth = 0;
  for (const m of xml.matchAll(/<(\/?)node\b([^>]*?)(\/?)>/g)) {
    if (m[1] === '/') {
      depth--;
      continue;
    }
    const attrs = Object.fromEntries([...m[2]!.matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    if (!pkg || attrs.package === pkg) {
      const rid = attrs['resource-id'] || null;
      nodes.push({
        cls: (attrs.class ?? '').split('.').pop() ?? '',
        id: rid ? rid.replace(/^[\w.]+:id\//, '') : null,
        text: attrs.text || null,
        desc: attrs['content-desc'] || null,
        clickable: attrs.clickable === 'true',
        scrollable: attrs.scrollable === 'true',
        editable: /EditText/.test(attrs.class ?? ''),
        bounds: attrs.bounds ?? '',
        depth,
      });
    }
    maxDepth = Math.max(maxDepth, depth);
    if (m[3] !== '/') depth++;
  }
  return {
    focus: null,
    nodeCount: nodes.length,
    maxDepth,
    images: nodes.filter((n) => /Image/.test(n.cls)).length,
    scrollables: nodes.filter((n) => n.scrollable),
    inputs: nodes.filter((n) => n.editable),
    actions: nodes.filter((n) => n.clickable),
    texts: [...new Set(nodes.map((n) => n.text).filter((t): t is string => !!t && t.trim().length > 0))].slice(0, 60),
    ids: [...new Set(nodes.map((n) => n.id).filter((i): i is string => !!i && !i.startsWith('android:')))],
  };
}

async function dumpHierarchy(adb: Adb): Promise<string> {
  // uiautomator refuses while the screen is animating; retry a few times.
  for (let i = 0; i < 4; i++) {
    const r = await adb.shell('uiautomator dump /sdcard/perfsoak-inspect.xml >/dev/null 2>&1; cat /sdcard/perfsoak-inspect.xml', 30_000);
    const at = r.stdout.indexOf('<?xml');
    if (at >= 0 && r.stdout.includes('<hierarchy')) return r.stdout.slice(at);
    await sleep(1_000);
  }
  throw new Error('Could not read the screen (uiautomator dump failed). Is something animating or a secure screen showing?');
}

export async function inspect(opts: { project?: string; serial?: string; pkg?: string; screenshot: boolean; all: boolean; json: boolean }): Promise<number> {
  const adbBin = await findAdb();
  if (!adbBin) throw new Error('adb not found.');
  const adb = await connectDevice(adbBin, opts.serial);
  const xml = await dumpHierarchy(adb);
  const focusOut = (await adb.shell('dumpsys window | grep -E "mCurrentFocus"')).stdout;
  const focus = focusOut.match(/mCurrentFocus=Window\{\S+ \S+ ([^}]+)\}/)?.[1] ?? null;
  const summary = { ...summarize(xml, opts.all ? null : (opts.pkg ?? null)), focus };

  const s = store(opts.project);
  const dir = s.inspect;
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const xmlFile = join(dir, `${stamp}.xml`);
  writeFileSync(xmlFile, xml);
  let png: string | null = null;
  if (opts.screenshot) {
    png = join(dir, `${stamp}.png`);
    if (!(await runToFile(adb.bin, ['-s', adb.serial, 'exec-out', 'screencap', '-p'], png))) png = null;
  }

  if (opts.json) {
    printJson({ ...summary, files: { hierarchy: xmlFile, screenshot: png } });
    return 0;
  }
  heading(`Screen: ${focus ?? 'unknown'}`);
  info(`${summary.nodeCount} views (depth ${summary.maxDepth}), ${summary.images} images, ${summary.scrollables.length} scrollable, ${summary.inputs.length} inputs`);
  if (summary.ids.length) info(`ids: ${summary.ids.join(', ')}`);
  heading('Tappable');
  for (const n of summary.actions.slice(0, 40)) info(`${n.id ?? '-'} | ${n.text ?? ''} | ${n.desc ?? ''} | ${n.bounds}`);
  if (summary.scrollables.length) {
    heading('Scrollable');
    for (const n of summary.scrollables) info(`${n.id ?? n.cls} ${n.bounds}`);
  }
  if (!summary.nodeCount) warn('No views from this app on screen. Is it in front? Try --all.');
  info(`\nSaved ${xmlFile}${png ? ` and ${png}` : ''}`);
  return 0;
}
