/**
 * Just enough Gradle parsing to find applicationId, product flavors and build types
 * in build.gradle (Groovy) or build.gradle.kts files. Not a full parser: it reads blocks by braces.
 */

/** Removes // and /* *\/ comments, leaving string contents alone. */
export function stripComments(src: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const next = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') out += src[++i] ?? '';
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
    } else if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

/** Body of the first `name { ... }` block, or null. */
export function findBlock(src: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*\\{`).exec(src);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
  }
  return null;
}

/** Direct child blocks: `dev { }`, `create("dev") { }`, `getByName("release") { }`. */
export function childBlocks(body: string): { name: string; body: string }[] {
  const children: { name: string; body: string }[] = [];
  let depth = 0;
  let headerStart = 0;
  let open = -1;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '{') {
      if (depth === 0) open = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0 && open !== -1) {
        const header = body.slice(headerStart, open).trim().split(/[\n;]/).pop()!.trim();
        const name =
          header.match(/(?:create|register|maybeCreate|getByName|named)\s*\(\s*["']([^"']+)["']\s*\)/)?.[1] ??
          header.match(/^([A-Za-z_]\w*)$/)?.[1];
        if (name) children.push({ name, body: body.slice(open + 1, i) });
        headerStart = i + 1;
        open = -1;
      }
    }
  }
  return children;
}

/** Reads `key "value"` (Groovy) or `key = "value"` (Kotlin DSL). */
export function stringSetting(body: string, key: string): string | null {
  return body.match(new RegExp(`\\b${key}\\s*(?:=\\s*)?\\(?\\s*["']([^"']+)["']`))?.[1] ?? null;
}

export interface GradleFlavor {
  name: string;
  applicationIdSuffix: string | null;
  applicationId: string | null;
}

export interface GradleBuildType {
  name: string;
  applicationIdSuffix: string | null;
}

export interface GradleAppModule {
  applicationId: string | null;
  namespace: string | null;
  flavors: GradleFlavor[];
  buildTypes: GradleBuildType[];
  hasReleaseSigning: boolean;
}

export function parseAppBuildGradle(raw: string): GradleAppModule {
  const src = stripComments(raw);
  const android = findBlock(src, 'android') ?? src;
  const defaultConfig = findBlock(android, 'defaultConfig') ?? '';
  const flavorsBody = findBlock(android, 'productFlavors');
  const buildTypesBody = findBlock(android, 'buildTypes');
  const signing = findBlock(android, 'signingConfigs');

  const flavors = flavorsBody
    ? childBlocks(flavorsBody).map((f) => ({
        name: f.name,
        applicationIdSuffix: stringSetting(f.body, 'applicationIdSuffix'),
        applicationId: stringSetting(f.body, 'applicationId'),
      }))
    : [];
  const declaredTypes = buildTypesBody
    ? childBlocks(buildTypesBody).map((b) => ({ name: b.name, applicationIdSuffix: stringSetting(b.body, 'applicationIdSuffix') }))
    : [];
  // debug and release always exist even when not declared.
  const buildTypes = [...declaredTypes];
  for (const name of ['debug', 'release']) {
    if (!buildTypes.some((b) => b.name === name)) buildTypes.push({ name, applicationIdSuffix: null });
  }

  return {
    applicationId: stringSetting(defaultConfig, 'applicationId'),
    namespace: stringSetting(android, 'namespace'),
    flavors,
    buildTypes,
    hasReleaseSigning: !!signing && childBlocks(signing).some((c) => c.name === 'release'),
  };
}
