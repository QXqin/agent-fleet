// What the gate imports from pi, for the unit tests, which load the gate without pi (gate-pi.test.mjs runs
// it in a real pi, with pi's own). Each factory records the folder and options it was made with, and its
// tool records each call it runs.
export const made = []
export const ran = []
const factory = (name) => (cwd, options) => {
  made.push({ name, cwd, options })
  return {
    name,
    label: name,
    description: `pi's ${name}`,
    parameters: { type: 'object', properties: {} },
    async execute(id, params) {
      ran.push({ name, cwd, options, id, params })
      return { content: [{ type: 'text', text: `${name} ran` }], details: {} }
    },
  }
}
export const createBashToolDefinition = factory('bash')
export const createEditToolDefinition = factory('edit')
export const createWriteToolDefinition = factory('write')
export class SettingsManager {
  constructor(settings) {
    this.settings = settings
  }
  static inMemory(settings = {}) {
    return new SettingsManager(settings)
  }
  getShellPath() {
    return this.settings.shellPath
  }
  getShellCommandPrefix() {
    return this.settings.shellCommandPrefix
  }
}
