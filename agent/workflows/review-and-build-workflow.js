// Review an existing design doc, apply feedback, implement, and code-review.
// Run: ask the model — "run the workflow review-and-build-workflow on ./docs/FIBONACCI-DESIGN.md".
//
// args: {
//   designDoc: string,                  // required
//   designReviewDoc?: string,           // default: <designDoc>-review.md
//   codeReviewDoc?: string,             // default: <designDoc>-code-review.md
//   startFrom?: 'design-review' | 'implement' | 'code-review',  // default: 'design-review'
// }
//
// `startFrom` skips the leading stages. Phases declared in `meta` cannot be
// removed at runtime (meta is a pure literal), so a skipped stage shows as a
// not-started placeholder row in the progress view.

export const meta = {
  name: 'ab-review-and-build',
  description: 'Review an existing design doc, apply feedback, implement, and code-review',
  whenToUse: 'Design doc on disk that needs review, implementation and code review. Pass startFrom: "implement" when the design is already approved.',
  phases: [
    { title: 'Design Review', detail: 'Reviewer critiques the design doc' },
    { title: 'Apply Design Review', detail: 'Builder updates the design doc' },
    { title: 'Implement', detail: 'Builder implements the design with tests' },
    { title: 'Code Review', detail: 'Reviewer reviews the implementation' },
    { title: 'Apply Code Review', detail: 'Builder fixes feedback and re-runs tests' },
  ],
}

function extractResultText(res) {
  if (typeof res === 'string') return res.trim()
  if (!res || typeof res !== 'object') return ''
  if (typeof res.error === 'string' && res.error.trim()) {
    throw new Error(`Agent reported error: ${res.error.trim()}`)
  }
  for (const key of ['output', 'text', 'result', 'content', 'message']) {
    const val = res[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
    if (Array.isArray(val)) {
      const joined = val
        .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
        .join('')
        .trim()
      if (joined) return joined
    }
  }
  return ''
}

function assertNonEmptyResult(res, stageLabel, artifactHint) {
  const text = extractResultText(res)
  if (!text) {
    throw new Error(
      `Aborting at "${stageLabel}": agent returned an empty result (possible child crash/timeout)${artifactHint ? `; expected "${artifactHint}"` : ''
      }.`
    )
  }
  return text
}

// Each entry owns itself and every later stage; startFrom picks the entry point.
const STAGES = ['design-review', 'implement', 'code-review']

function resolveStartStage(raw) {
  const stage = raw ?? STAGES[0]
  if (!STAGES.includes(stage)) {
    throw new Error(
      `Unknown startFrom "${stage}". Expected one of: ${STAGES.join(', ')}.`
    )
  }
  return stage
}

const designDoc = args?.designDoc
if (!designDoc) {
  throw new Error('Missing required arg: designDoc (path to the design doc to review and build)')
}

const startFrom = resolveStartStage(args?.startFrom)
const stageRuns = (stage) => STAGES.indexOf(stage) >= STAGES.indexOf(startFrom)
const skippedStages = STAGES.filter((stage) => !stageRuns(stage))
if (skippedStages.length) {
  log(`Skipping ${skippedStages.join(', ')} (startFrom: ${startFrom})`)
}

const baseName = designDoc.replace(/\.md$/i, '')
const designReviewDoc = args?.designReviewDoc ?? `${baseName}-review.md`
const codeReviewDoc = args?.codeReviewDoc ?? `${baseName}-code-review.md`

log(`Design doc: ${designDoc}`)

if (stageRuns('design-review')) {
  phase('Design Review')
  const designReviewOut = await agent(
    `Read ${designDoc} and write a thorough design review to ${designReviewDoc}. Check for edge cases, missing requirements, and architectural clarity.`,
    { agentType: 'reviewer', label: '1-design-review', phase: 'Design Review' }
  )
  assertNonEmptyResult(designReviewOut, 'Design Review', designReviewDoc)

  phase('Apply Design Review')
  const applyDesignOut = await agent(
    `Read ${designDoc} and ${designReviewDoc}. Update ${designDoc} to address every review item.`,
    { agentType: 'builder', label: '2-apply-design-review', phase: 'Apply Design Review' }
  )
  assertNonEmptyResult(applyDesignOut, 'Apply Design Review', designDoc)
}

if (stageRuns('implement')) {
  phase('Implement')
  const implOut = await agent(
    `Read ${designDoc} and implement the feature with tests`,
    { agentType: 'builder', label: '3-implement', phase: 'Implement' }
  )
  assertNonEmptyResult(implOut, 'Implement')
}

if (stageRuns('code-review')) {
  phase('Code Review')
  const codeReviewOut = await agent(
    `Read ${designDoc} and the implementation and test files. Write a code review to ${codeReviewDoc}.`,
    { agentType: 'reviewer', label: '4-code-review', phase: 'Code Review' }
  )
  assertNonEmptyResult(codeReviewOut, 'Code Review', codeReviewDoc)

  phase('Apply Code Review')
  const applyCodeOut = await agent(
    `Read ${codeReviewDoc}, update the implementation and test files to resolve all feedback, and re-run tests. Do NOT git commit.`,
    { agentType: 'builder', label: '5-apply-code-review', phase: 'Apply Code Review' }
  )
  assertNonEmptyResult(applyCodeOut, 'Apply Code Review')
}

return { designDoc, designReviewDoc, codeReviewDoc, startFrom, skippedStages }