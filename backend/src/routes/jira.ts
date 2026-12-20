import express from 'express'
import fetch from 'node-fetch'

export const jiraRouter = express.Router()

// Jira issue keys look like ABC-123
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/

interface JiraIssueResponse {
  key: string
  fields: Record<string, unknown>
  names?: Record<string, string>
}

/**
 * Converts a Jira field value to plain text.
 * Jira Cloud (API v3) returns rich text as Atlassian Document Format (ADF) JSON;
 * Jira Server / Data Center (API v2) returns plain / wiki-markup strings.
 */
function toPlainText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value === 'object' && (value as { type?: string }).type === 'doc') {
    return adfToText(value as AdfNode).replace(/\n{3,}/g, '\n\n').trim()
  }
  if (Array.isArray(value)) return value.map(toPlainText).filter(Boolean).join('\n')
  if (typeof value === 'object' && 'value' in (value as object)) {
    return toPlainText((value as { value: unknown }).value)
  }
  return ''
}

interface AdfNode {
  type: string
  text?: string
  content?: AdfNode[]
  attrs?: Record<string, unknown>
}

function adfToText(node: AdfNode, listPrefix = ''): string {
  const children = (sep = '') => (node.content || []).map(child => adfToText(child)).join(sep)

  switch (node.type) {
    case 'text':
      return node.text || ''
    case 'hardBreak':
      return '\n'
    case 'paragraph':
    case 'heading':
    case 'blockquote':
      return `${listPrefix}${children()}\n`
    case 'bulletList':
      return (node.content || []).map(item => adfToText(item, '- ')).join('')
    case 'orderedList':
      return (node.content || []).map((item, i) => adfToText(item, `${i + 1}. `)).join('')
    case 'listItem': {
      const [first, ...rest] = node.content || []
      const head = first ? adfToText(first, listPrefix) : ''
      const tail = rest.map(child => adfToText(child).replace(/^(.+)$/gm, '   $1')).join('')
      return head + tail
    }
    case 'codeBlock':
      return `${children()}\n`
    case 'mention':
    case 'emoji':
      return String(node.attrs?.text ?? '')
    case 'inlineCard':
      return String(node.attrs?.url ?? '')
    case 'table':
      return children()
    case 'tableRow':
      return (node.content || []).map(cell => adfToText(cell).replace(/\n+/g, ' ').trim()).join(' | ') + '\n'
    default:
      return children()
  }
}

/**
 * If no dedicated Acceptance Criteria field exists, many teams put it in the
 * description under an "Acceptance Criteria" heading. Split it out.
 */
function splitAcceptanceCriteria(description: string): { description: string; acceptanceCriteria: string } {
  const match = description.match(/^\s*(?:h\d\.\s*|#+\s*|\*)?\s*acceptance\s+criteria\s*\*?\s*:?\s*$/im)
  if (!match || match.index === undefined) {
    return { description, acceptanceCriteria: '' }
  }
  return {
    description: description.slice(0, match.index).trim(),
    acceptanceCriteria: description.slice(match.index + match[0].length).trim()
  }
}

function getJiraConfig() {
  const baseUrl = (process.env.JIRA_BASE_URL || '').replace(/\/+$/, '')
  const email = process.env.JIRA_EMAIL || ''
  const apiToken = process.env.JIRA_API_TOKEN || ''
  const apiVersion = process.env.JIRA_API_VERSION || (email ? '3' : '2')
  const acFieldOverride = process.env.JIRA_ACCEPTANCE_CRITERIA_FIELD || ''
  return { baseUrl, email, apiToken, apiVersion, acFieldOverride }
}

jiraRouter.get('/story/:storyId', async (req: express.Request, res: express.Response): Promise<void> => {
  const storyId = String(req.params.storyId || '').trim().toUpperCase()

  if (!ISSUE_KEY_PATTERN.test(storyId)) {
    res.status(400).json({ error: `Invalid Story ID "${req.params.storyId}". Expected a Jira key like PROJ-123.` })
    return
  }

  const { baseUrl, email, apiToken, apiVersion, acFieldOverride } = getJiraConfig()
  if (!baseUrl || !apiToken) {
    res.status(500).json({
      error: 'Jira is not configured. Set JIRA_BASE_URL and JIRA_API_TOKEN (plus JIRA_EMAIL for Jira Cloud) in the root .env file.'
    })
    return
  }

  // Jira Cloud: Basic auth with email + API token. Server/Data Center: Bearer personal access token.
  const authHeader = email
    ? `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`
    : `Bearer ${apiToken}`

  const url = `${baseUrl}/rest/api/${apiVersion}/issue/${encodeURIComponent(storyId)}?expand=names`

  try {
    const response = await fetch(url, {
      headers: { Authorization: authHeader, Accept: 'application/json' }
    })

    if (!response.ok) {
      const status = response.status
      const message =
        status === 404 ? `Story ${storyId} was not found (or you do not have permission to view it).`
        : status === 401 ? 'Jira authentication failed. Check JIRA_EMAIL and JIRA_API_TOKEN.'
        : status === 403 ? `Access to ${storyId} is forbidden for the configured Jira user.`
        : `Jira request failed with status ${status}.`
      console.error(`Jira fetch for ${storyId} failed: ${status} ${response.statusText}`)
      res.status(status === 404 ? 404 : 502).json({ error: message })
      return
    }

    const issue = (await response.json()) as JiraIssueResponse
    const fields = issue.fields || {}
    const names = issue.names || {}

    // Locate the Acceptance Criteria field. The override may be a field id (customfield_10035)
    // or a display name ("Acceptance Criteria"); otherwise auto-detect by display name.
    const findByName = (pattern: RegExp) => Object.keys(names).find(id => pattern.test(names[id]))
    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const acFieldId =
      (acFieldOverride && (acFieldOverride in fields
        ? acFieldOverride
        : findByName(new RegExp(`^\\s*${escapeRegex(acFieldOverride)}\\s*$`, 'i')))) ||
      findByName(/acceptance\s*criteria/i)

    let description = toPlainText(fields.description)
    let acceptanceCriteria = acFieldId ? toPlainText(fields[acFieldId]) : ''

    if (!acceptanceCriteria) {
      const split = splitAcceptanceCriteria(description)
      description = split.description
      acceptanceCriteria = split.acceptanceCriteria
    }

    const labels = Array.isArray(fields.labels) ? (fields.labels as string[]) : []
    const field = (name: string) => toPlainText((fields[name] as { name?: string } | undefined)?.name)
    const additionalInfo = [
      field('issuetype') && `Type: ${field('issuetype')}`,
      field('priority') && `Priority: ${field('priority')}`,
      field('status') && `Status: ${field('status')}`,
      labels.length > 0 && `Labels: ${labels.join(', ')}`
    ].filter(Boolean).join('\n')

    res.json({
      storyId: issue.key,
      storyTitle: toPlainText(fields.summary),
      description,
      acceptanceCriteria,
      additionalInfo
    })
  } catch (error) {
    console.error('Error fetching story from Jira:', error)
    res.status(502).json({ error: 'Could not reach Jira. Check JIRA_BASE_URL and your network connection.' })
  }
})
