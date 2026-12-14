/**
 * 主题目录的测试替身（Claude 写，规则用例与场景测试共用）。分数由用例直接给定，不模拟打分规则。
 */

export class FakeTopicDirectory {
           topics = new Map ()
           runtimes = new Map ()
  /** taskId → 分数表。 */
           scores = new Map ()
           scored = []
  failCreate = false
  #next = 1

  // fallow-ignore-next-line unused-class-member -- the fixture implements TopicDirectory and tests call it through the interface; fallow cannot see the cross-.mjs dispatch
  async list() {
    return [...this.topics.values()]
  }
  // fallow-ignore-next-line unused-class-member -- the fixture implements TopicDirectory and tests call it through the interface; fallow cannot see the cross-.mjs dispatch
  async runtime() {
    return [...this.runtimes.values()]
  }
  // fallow-ignore-next-line unused-class-member -- the fixture implements TopicDirectory and tests call it through the interface; fallow cannot see the cross-.mjs dispatch
  async score(task, _feature) {
    this.scored.push(task.taskId)
    return this.scores.get(task.taskId) ?? []
  }
  // fallow-ignore-next-line unused-class-member -- the fixture implements TopicDirectory and tests call it through the interface; fallow cannot see the cross-.mjs dispatch
  async create(profile) {
    if (this.failCreate) throw new Error('建主题失败')
    const topicId = `topic-${this.#next++}`
    this.topics.set(topicId, { topicId, title: profile.title, scope: profile.scope, ownedPaths: [...profile.ownedPaths], aliases: [], sessionId: null, archived: false })
    return topicId
  }
  // fallow-ignore-next-line unused-class-member -- the fixture implements TopicDirectory and tests call it through the interface; fallow cannot see the cross-.mjs dispatch
  async bindSession(topicId        , sessionId          )                {
    const topic = this.topics.get(topicId)
    if (topic === undefined) throw new Error(`未知主题：${topicId}`)
    this.topics.set(topicId, { ...topic, sessionId })
  }
}
