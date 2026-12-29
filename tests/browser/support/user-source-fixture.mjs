/** Install a real source-chain contribution in the isolated browser test host. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PACKAGE_NAME = 'dsh-cowork-test-user-source'

export function createUserSourceFixture(laneRoot) {
  const directory = join(laneRoot, PACKAGE_NAME)
  mkdirSync(directory)
  const write = (name, content) => writeFileSync(join(directory, name), content)
  write('package.json', JSON.stringify({
    name: PACKAGE_NAME,
    version: '0.0.0',
    main: './index.cjs',
    exports: { '.': './index.cjs', './client': './client.cjs', './package.json': './package.json' },
    dsh: { client: { platform: 'web' }, bundle: { patch: './cordis.patch.yml' } },
  }))
  write('index.cjs', 'exports.apply = () => {}\n')
  write('client.cjs', `
window.__ModuleLoader__.load({
  id: ${JSON.stringify(PACKAGE_NAME)},
  factory: (require) => {
    const React = require('react')
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
          name: 'conversation.chat.user.before',
          select: (owner) => owner.kind === 'user' && owner.source?.kind === 'user' ? true : null,
        }, () => React.createElement('span', { 'data-testid': 'fixture-user-source' }, '消息来源夹具')))
      },
    }
  },
})
`)
  write('cordis.patch.yml', `- insert:\n    - id: ${PACKAGE_NAME}\n      name: ${PACKAGE_NAME}\n`)
  return directory
}
