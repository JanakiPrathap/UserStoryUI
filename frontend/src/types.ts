export interface GenerateRequest {
  storyTitle: string
  summary?: string
  acceptanceCriteria: string
  description?: string
  additionalInfo?: string
}

export interface TestCase {
  id: string
  title: string
  steps: string[]
  testData?: string
  expectedResult: string
  category: string
}

export interface GenerateResponse {
  cases: TestCase[]
  model?: string
  promptTokens: number
  completionTokens: number
}
export interface JiraStory {
  storyId: string
  storyTitle: string
  description: string
  acceptanceCriteria: string
  additionalInfo: string
}
