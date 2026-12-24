/**
 * The visual regression channel's wiring guard.
 *
 * `tests/visual/` is the darwin-only component-layer screenshot lane
 * (PLAN-V0.7 §4.6, §4.7): Playwright drives the built client bundle inside a
 * test-only host fixture and compares four shell screenshots against baselines
 * that live only on the machine. The baselines are deliberately not in git
 * (decision D4), so what a repository check can prove is the wiring: the gate
 * joins `pr`, `heavy`, `nightly`, and `record`, the config keeps the darwin path template and the
 * 0.2% tolerance, the baseline directory is ignored, and no baseline file is
 * tracked.
 *
 * `visualLaneSelfTestCases` feeds the same function malformed copies. The
 * pixel-offset cases are synthetic RGBA frames, not screenshots:
 * `npm run check:rules-self-test` runs on hosted Linux with no browser and no local
 * baselines, so they prove the channel's tolerance rule (changed pixels
 * divided by total pixels against `maxDiffPixelRatio`), which is the rule
 * Playwright's screenshot matcher applies after pixelmatch marks a pixel
 * changed. The lane's colour distance stays Playwright's; this module never
 * reimplements it.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GATES } from '../../tools/gates/graph.mjs'
import { MODES } from '../../tools/gates/modes.mjs'

/** Where the lane keeps its local, untracked baselines (PLAN-V0.7 §4.7). */
export const BASELINE_DIR = 'tests/visual/__screenshots__'

/** The one template D4 fixes for every visual spec. */
export const SNAPSHOT_TEMPLATE = '{testDir}/__screenshots__/{testFileName}/{arg}-{platform}{ext}'

/** The reviewed tolerance; lowering the threshold needs the usual ratchet. */
export const MAX_DIFF_PIXEL_RATIO = 0.002

/** The gate id this guard owns. */
export const VISUAL_GATE_ID = 'test-visual'

/** The aggregates the plan puts the lane in. */
export const VISUAL_AGGREGATES = Object.freeze(['pr', 'heavy', 'nightly', 'record'])

/** The aggregates the lane must stay out of. */
const FORBIDDEN_AGGREGATES = Object.freeze(['quick', 'static', 'unit'])

/** The two npm scripts the lane exposes. */
const VISUAL_SCRIPTS = Object.freeze(['test:visual', 'dev:visual-update'])

/** The workflow surface whose changes need a visual run. */
const CLIENT_SURFACE_PATTERN = 'src/client/**/*.tsx'

/** The marker the client surface must carry. */
const CLIENT_SURFACE_MARKER = `gates:heavy/${VISUAL_GATE_ID}`

/** The literal darwin skip the shell spec declares. */
const DARWIN_SKIP = "process.platform !== 'darwin'"

/** Read the lane's live inputs; every field is plain data so tests can clone it. */
export function visualLaneInputs(root) {
  const read = (rel) => readFileSync(join(root, rel), 'utf8')
  const readJson = (rel) => JSON.parse(read(rel))
  return {
    gates: GATES,
    modes: MODES,
    packageJson: readJson('package.json'),
    workflow: readJson('tools/workflow.json'),
    gitignore: read('.gitignore'),
    configText: read('tests/visual/playwright.config.ts'),
    specText: read('tests/visual/shell.spec.ts'),
    docsTesting: read('docs/testing.md'),
    trackedBaselines: trackedBaselinePaths(root),
  }
}

/** Repo-relative paths git tracks under the baseline directory; empty when git is absent. */
function trackedBaselinePaths(root) {
  try {
    return execFileSync('git', ['ls-files', '--', BASELINE_DIR], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
  } catch {
    return []
  }
}

/** Whether `.gitignore` ignores one repo-relative directory. */
function ignoresDirectory(gitignore, dir) {
  return gitignore
    .split('\n')
    .map((line) => line.trim())
    .some((line) => line === `${dir}/` || line === dir)
}

/** Whether one workflow surface carries the lane marker. */
function clientSurfaceHasMarker(workflow) {
  const surfaces = Array.isArray(workflow?.surfaces) ? workflow.surfaces : []
  const surface = surfaces.find((entry) => Array.isArray(entry?.patterns) && entry.patterns.includes(CLIENT_SURFACE_PATTERN))
  return surface !== undefined && Array.isArray(surface.evidence) && surface.evidence.includes(CLIENT_SURFACE_MARKER)
}

/** The configured `maxDiffPixelRatio`, or null when the config does not declare one. */
function configuredRatio(configText) {
  const match = /maxDiffPixelRatio:\s*([0-9.]+)/u.exec(configText)
  return match === null ? null : Number(match[1])
}

/** Collect the messages whose paired condition failed. */
function failedChecks(checks) {
  return checks.filter(([failed]) => failed).map(([, message]) => message)
}

/** Gate declaration problems. */
function gateProblems(gate) {
  if (gate === undefined) return [`no "${VISUAL_GATE_ID}" gate is declared`]
  return failedChecks([
    [gate.testGate !== true, `${VISUAL_GATE_ID} must be a test gate`],
    [gate.retries !== 0, `${VISUAL_GATE_ID} must not retry a screenshot comparison`],
    [gate.allowFailure !== false, `${VISUAL_GATE_ID} must block`],
  ])
}

/** Aggregates the plan puts the lane in but the graph does not. */
function missingAggregateProblems(modes) {
  return VISUAL_AGGREGATES
    .filter((aggregate) => !(modes?.[aggregate] ?? []).includes(VISUAL_GATE_ID))
    .map((aggregate) => `${aggregate} does not schedule ${VISUAL_GATE_ID}`)
}

/** Aggregates the lane must stay out of but the graph schedules it in. */
function forbiddenAggregateProblems(modes) {
  return FORBIDDEN_AGGREGATES
    .filter((aggregate) => (modes?.[aggregate] ?? []).includes(VISUAL_GATE_ID))
    .map((aggregate) => `${aggregate} must not schedule ${VISUAL_GATE_ID}`)
}

/** Playwright config and spec problems. */
function configProblems(configText, specText) {
  return failedChecks([
    [configuredRatio(configText) !== MAX_DIFF_PIXEL_RATIO, `playwright.config.ts must keep maxDiffPixelRatio: ${MAX_DIFF_PIXEL_RATIO}`],
    [!configText.includes(`snapshotPathTemplate: '${SNAPSHOT_TEMPLATE}'`), 'playwright.config.ts must keep the darwin snapshot template'],
    [/updateSnapshots:\s*'none'/u.test(configText) === false, "playwright.config.ts must set updateSnapshots: 'none'"],
    [/testDir:\s*'\.'/u.test(configText) === false, "playwright.config.ts must set testDir: '.' (it lives inside tests/visual)"],
    [specText.includes(DARWIN_SKIP) === false, 'the visual specs must skip on platforms other than darwin'],
  ])
}

/** Baseline sync-source problems in the testing document. */
function docsProblems(docsTesting) {
  const text = docsTesting ?? ''
  return failedChecks([
    [!text.includes('tests/visual/__screenshots__'), 'docs/testing.md must name tests/visual/__screenshots__ as the sync source'],
    [!text.includes('main checkout'), 'docs/testing.md must say to copy baselines from the main checkout'],
  ])
}

/** Baseline ignore and tracking problems. */
function baselineProblems(input) {
  const problems = []
  if (!ignoresDirectory(input.gitignore, BASELINE_DIR)) problems.push(`${BASELINE_DIR}/ must be ignored`)
  if ((input.trackedBaselines ?? []).length > 0) {
    problems.push(`baselines must stay untracked: ${input.trackedBaselines.join(', ')}`)
  }
  return problems
}

/** Missing npm scripts. */
function scriptProblems(packageJson) {
  const scripts = packageJson?.scripts ?? {}
  return VISUAL_SCRIPTS
    .filter((script) => typeof scripts[script] !== 'string' || scripts[script].trim() === '')
    .map((script) => `package.json is missing the ${script} script`)
}

/** Playwright version parity between the library and the test runner. */
function versionProblems(packageJson) {
  const devDependencies = packageJson?.devDependencies ?? {}
  return devDependencies['@playwright/test'] === devDependencies.playwright
    ? []
    : ['@playwright/test must pin the same version as playwright']
}

/** Whether the client surface asks for the visual lane. */
function workflowProblems(workflow) {
  return clientSurfaceHasMarker(workflow)
    ? []
    : [`the ${CLIENT_SURFACE_PATTERN} surface must carry ${CLIENT_SURFACE_MARKER}`]
}

/**
 * Problems with the visual lane's wiring, or an empty list.
 *
 * @param {ReturnType<typeof visualLaneInputs>} input Live or synthetic inputs.
 * @returns {string[]} One message per broken promise.
 */
export function visualLaneProblems(input) {
  return [
    ...gateProblems((input.gates ?? []).find((entry) => entry.id === VISUAL_GATE_ID)),
    ...missingAggregateProblems(input.modes),
    ...forbiddenAggregateProblems(input.modes),
    ...configProblems(input.configText, input.specText),
    ...docsProblems(input.docsTesting),
    ...baselineProblems(input),
    ...scriptProblems(input.packageJson),
    ...versionProblems(input.packageJson),
    ...workflowProblems(input.workflow),
  ]
}

/**
 * Changed pixels divided by total pixels, the quantity `maxDiffPixelRatio`
 * bounds. Both frames are RGBA byte arrays of the same length.
 *
 * @param {Uint8Array} base Expected frame.
 * @param {Uint8Array} actual Actual frame.
 * @param {number} width Frame width in pixels.
 * @returns {number} Diff ratio in [0, 1].
 */
export function pixelDiffRatio(base, actual, width) {
  if (base.length !== actual.length) throw new Error('frames differ in size')
  if (width <= 0 || base.length % (width * 4) !== 0) throw new Error('frame size does not match the width')
  const pixels = base.length / 4
  let changed = 0
  for (let offset = 0; offset < base.length; offset += 4) {
    if (
      base[offset] !== actual[offset]
      || base[offset + 1] !== actual[offset + 1]
      || base[offset + 2] !== actual[offset + 2]
      || base[offset + 3] !== actual[offset + 3]
    ) {
      changed += 1
    }
  }
  return changed / pixels
}

/**
 * A deterministic white frame with a black block shifted right by `offsetX`.
 *
 * @param {number} width Frame width.
 * @param {number} height Frame height.
 * @param {number} [offsetX] Horizontal shift of the block in pixels.
 * @returns {Uint8Array} RGBA bytes.
 */
export function syntheticFrame(width, height, offsetX = 0) {
  const frame = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = x >= 16 + offsetX && x < 48 + offsetX && y >= 12 && y < 44
      const value = inside ? 0 : 255
      const offset = (y * width + x) * 4
      frame[offset] = value
      frame[offset + 1] = value
      frame[offset + 2] = value
      frame[offset + 3] = 255
    }
  }
  return frame
}

/** A deep clone of the synthetic lane inputs the counterexamples mutate. */
function syntheticLaneInputs() {
  return {
    gates: [
      ...GATES,
      {
        id: VISUAL_GATE_ID,
        label: 'synthetic visual lane',
        testGate: true,
        retries: 0,
        allowFailure: false,
      },
    ],
    modes: { ...MODES },
    packageJson: {
      scripts: {
        'test:visual': 'node tests/visual/harness/run.mjs',
        'dev:visual-update': 'node tests/visual/harness/run.mjs --update',
      },
      devDependencies: { playwright: '1.65.1', '@playwright/test': '1.65.1' },
    },
    workflow: {
      surfaces: [{ name: 'browser', patterns: [CLIENT_SURFACE_PATTERN], evidence: [CLIENT_SURFACE_MARKER] }],
    },
    gitignore: `${BASELINE_DIR}/\n`,
    configText: [
      "testDir: '.',",
      `maxDiffPixelRatio: ${MAX_DIFF_PIXEL_RATIO},`,
      `snapshotPathTemplate: '${SNAPSHOT_TEMPLATE}',`,
      "updateSnapshots: 'none',",
    ].join('\n'),
    specText: `${'test'}.${'skip'}(${DARWIN_SKIP}, 'visual baselines are darwin only')`,
    docsTesting: 'copy tests/visual/__screenshots__ from the main checkout',
    trackedBaselines: [],
  }
}

/** The counterexamples `npm run check:rules-self-test` runs. */
export function visualLaneSelfTestCases() {
  return [
    {
      name: 'visual lane dropped from heavy is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.modes.heavy = input.modes.heavy.filter((id) => id !== VISUAL_GATE_ID)
        return visualLaneProblems(input).some((problem) => problem.includes(`heavy does not schedule ${VISUAL_GATE_ID}`))
      },
    },
    {
      name: 'visual lane dropped from nightly is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.modes.nightly = input.modes.nightly.filter((id) => id !== VISUAL_GATE_ID)
        return visualLaneProblems(input).some((problem) => problem.includes(`nightly does not schedule ${VISUAL_GATE_ID}`))
      },
    },
    {
      name: 'visual lane dropped from pr is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.modes.pr = input.modes.pr.filter((id) => id !== VISUAL_GATE_ID)
        return visualLaneProblems(input).some((problem) => problem.includes(`pr does not schedule ${VISUAL_GATE_ID}`))
      },
    },
    {
      name: 'visual lane added to quick is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.modes.quick = [...input.modes.quick, VISUAL_GATE_ID]
        return visualLaneProblems(input).some((problem) => problem.includes(`quick must not schedule ${VISUAL_GATE_ID}`))
      },
    },
    {
      name: 'a loosened pixel ratio is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.configText = input.configText.replace(`maxDiffPixelRatio: ${MAX_DIFF_PIXEL_RATIO}`, 'maxDiffPixelRatio: 0.02')
        return visualLaneProblems(input).some((problem) => problem.includes('maxDiffPixelRatio'))
      },
    },
    {
      name: 'an unignored baseline directory is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.gitignore = ''
        return visualLaneProblems(input).some((problem) => problem.includes(`${BASELINE_DIR}/ must be ignored`))
      },
    },
    {
      name: 'a tracked baseline is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.trackedBaselines = [`${BASELINE_DIR}/shell.spec.ts/shell-light-wide-darwin.png`]
        return visualLaneProblems(input).some((problem) => problem.includes('baselines must stay untracked'))
      },
    },
    {
      name: 'a config that writes missing snapshots is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.configText = input.configText.replace("updateSnapshots: 'none'", "updateSnapshots: 'missing'")
        return visualLaneProblems(input).some((problem) => problem.includes('updateSnapshots'))
      },
    },
    {
      name: 'a testing doc without the main checkout sync source is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.docsTesting = 'Visual baselines are local.'
        return visualLaneProblems(input).some((problem) => problem.includes('main checkout'))
      },
    },
    {
      name: 'a snapshot template without the platform is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.configText = input.configText.replace(SNAPSHOT_TEMPLATE, '{testDir}/__screenshots__/{arg}{ext}')
        return visualLaneProblems(input).some((problem) => problem.includes('snapshot template'))
      },
    },
    {
      name: 'a client surface without the heavy/visual marker is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.workflow.surfaces[0].evidence = ['gates:pr']
        return visualLaneProblems(input).some((problem) => problem.includes(CLIENT_SURFACE_MARKER))
      },
    },
    {
      name: 'a mismatched @playwright/test version is red',
      fail: () => {
        const input = syntheticLaneInputs()
        input.packageJson.devDependencies['@playwright/test'] = '1.64.0'
        return visualLaneProblems(input).some((problem) => problem.includes('same version as playwright'))
      },
    },
    {
      name: 'synthetic one-pixel offset is above the lane diff ratio',
      print: true,
      fail: () => {
        const base = syntheticFrame(160, 100)
        const shifted = syntheticFrame(160, 100, 1)
        return pixelDiffRatio(base, shifted, 160) > MAX_DIFF_PIXEL_RATIO
      },
    },
    {
      name: 'identical frames are below the lane diff ratio',
      print: true,
      fail: () => {
        const base = syntheticFrame(160, 100)
        const copy = syntheticFrame(160, 100)
        return pixelDiffRatio(base, copy, 160) <= MAX_DIFF_PIXEL_RATIO
      },
    },
  ]
}
